// lib/repo.js —— MemoryRepository：唯一写入入口、事务化不变量（I1–I11）、证据校验、墓碑与彻底清除。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inTx, getOwnerQq, setOwnerQq } from './db.js';
import { locateQuoteSpan, protectMsg, sha256 } from './archive.js';
import { classifyWriteDefaults, canMutateMemory, parseTags, writeAudit } from './privacy.js';

export class InvariantError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function newUlid() {
  const ts = Date.now().toString(36).toUpperCase().padStart(9, '0');
  const rand = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `${ts}${rand}`;
}

export function normalizeText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

export function computeDedupeHash({ kind, subjectKey, predicate = '', content, anchor = 0 }) {
  const key = `${kind}|${subjectKey}|${predicate || ''}|${anchor ? 'anchor' : 'normal'}|${normalizeText(content)}`;
  return sha256(key);
}

function isSuppressed(db, { dedupeHash, contentHash, domain, originKey, msgIds = [] }) {
  if (dedupeHash) {
    const t = db.prepare(`
      SELECT id FROM tombstone
      WHERE dedupe_hash = ? AND (domain IS NULL OR domain = ?) AND (origin_key IS NULL OR origin_key = ?)
      LIMIT 1
    `).get(dedupeHash, domain || null, originKey || null);
    if (t) return true;
  }
  if (contentHash) {
    const t = db.prepare(`
      SELECT id FROM tombstone
      WHERE content_hash = ? AND (domain IS NULL OR domain = ?) AND (origin_key IS NULL OR origin_key = ?)
      LIMIT 1
    `).get(contentHash, domain || null, originKey || null);
    if (t) return true;
  }
  for (const id of msgIds) {
    const m = db.prepare('SELECT exclude_extract FROM archive_msg WHERE id = ?').get(Number(id));
    if (m && Number(m.exclude_extract) === 1) return true;
  }
  return false;
}

/**
 * 写入记忆条目（幂等 upsert；严格强制证据链与不变量）。
 */
export function upsertMemory(db, input, {
  actor = 'system',
  context = 'internal',
  allowWithoutEvidence = false,
  reclaimTombstone = false,
  ownerQq = '',
  now = Date.now(),
} = {}) {
  const {
    id = newUlid(),
    kind,
    domain,
    originKey,
    subjectKey = 'owner',
    subjectId = null,
    predicate = null,
    valueNorm = null,
    content,
    quote = null,
    reflection = null,
    meta = {},
    evidence = [],
    isMasterSender = false,
    publicShared = false,
    modelConf = 0,
    modelTags = [],
    importance = 2,
    confidence = 0.7,
    salience = 0,
    anchor = 0,
    pinned = 0,
    status = 'provisional',
    legacy = 0,
    validFrom = now,
    validTo = null,
    supersedesId = null,
    derivedFrom = [],
  } = input;

  const cleanContent = String(content || '').trim();
  if (!cleanContent) throw new InvariantError('I9_EMPTY_CONTENT', '记忆内容不能为空');
  if (!['fact', 'preference', 'boundary', 'commitment', 'impression', 'lesson', 'relationship', 'topic', 'thought'].includes(kind)) {
    throw new InvariantError('I9_INVALID_KIND', `非法 kind: ${kind}`);
  }
  if (!['private', 'group', 'self'].includes(domain)) {
    throw new InvariantError('I9_INVALID_DOMAIN', `非法 domain: ${domain}`);
  }

  const isAnchor = anchor ? 1 : 0;
  const dedupeHash = computeDedupeHash({ kind, subjectKey, predicate, content: cleanContent, anchor: isAnchor });
  const contentHash = sha256(normalizeText(cleanContent));

  return inTx(db, () => {
    let resolvedOwnerQq = String(ownerQq || getOwnerQq(db) || '').trim();
    if (!resolvedOwnerQq && isMasterSender && String(originKey || '').startsWith('private:')) {
      const candidate = String(originKey).slice('private:'.length).trim();
      if (candidate && candidate !== 'owner') {
        setOwnerQq(db, candidate);
        resolvedOwnerQq = candidate;
      }
    }

    // 1) 硬禁：涉及未成年人隐私直接拒绝落库
    const classified = classifyWriteDefaults({
      domain,
      originKey,
      isMasterSender,
      ownerQq: resolvedOwnerQq,
      publicShared,
      text: `${cleanContent}\n${quote || ''}`,
      modelConf,
      modelTags,
    });
    if (classified.secretTags.includes('minor')) {
      writeAudit(db, { actor, context, action: 'extract_reject', rule: 'MINOR_BLOCK', result: 'deny', ts: now });
      return { rejected: true, reason: 'MINOR_BLOCK' };
    }

    // 2) 墓碑拦截（只有主人显式 reclaim 才能重建）
    const evMsgIds = evidence.map((e) => Number(e.msgId)).filter(Boolean);
    if (!reclaimTombstone && isSuppressed(db, { dedupeHash, contentHash, domain, originKey, msgIds: evMsgIds })) {
      writeAudit(db, { actor, context, action: 'suppress_tombstone', rule: 'I5_TOMBSTONE', result: 'skip', ts: now });
      return { suppressed: true, reason: 'TOMBSTONE' };
    }

    // 3) 证据核对（I1）：非 legacy、非 self 域必须至少 1 条逐字子串证据
    const verifiedEvidence = [];
    for (const ev of evidence) {
      const span = locateQuoteSpan(db, ev.msgId, ev.quote);
      if (!span) {
        throw new InvariantError('I1_BAD_EVIDENCE', `证据 msgId=${ev.msgId} 找不到逐字 quote`);
      }
      if (span.excludeExtract && !reclaimTombstone) {
        throw new InvariantError('I5_EXCLUDED_MSG', `证据 msgId=${ev.msgId} 已被排除抽取`);
      }
      verifiedEvidence.push(span);
    }
    const mustHaveEvidence = !legacy && domain !== 'self' && !allowWithoutEvidence;
    if (mustHaveEvidence && verifiedEvidence.length === 0) {
      throw new InvariantError('I1_MISSING_EVIDENCE', '非 legacy/self 记忆必须关联至少一条原文证据');
    }

    // 4) 幂等检查：同 (domain, origin_key, dedupe_hash) 的未删/未替代条目合并证据；若已 expired 则重新激活
    const existing = db.prepare(`
      SELECT id, status, version, confidence, importance, anchor, pinned, confidentiality, secret_tags, entrusted, valid_to, evidence_missing
      FROM memory_item
      WHERE domain = ? AND origin_key = ? AND dedupe_hash = ? AND status NOT IN ('deleted','superseded')
      LIMIT 1
    `).get(domain, originKey, dedupeHash);

    if (existing) {
      const nextConf = Math.min(0.98, Math.max(Number(existing.confidence), Number(confidence)));
      const nextImp = Math.max(Number(existing.importance), isAnchor ? 5 : Number(importance));
      const nextLevel = Math.max(Number(existing.confidentiality), classified.confidentiality);
      const nextTags = [...new Set([...parseTags(existing.secret_tags), ...classified.secretTags])];
      const nextStatus = existing.status === 'expired'
        ? (status === 'deleted' ? 'active' : status)
        : (existing.status === 'provisional' && status === 'active' ? 'active' : existing.status);
      const nextValidTo = validTo !== null
        ? validTo
        : (existing.valid_to != null && Number(existing.valid_to) <= now ? null : existing.valid_to);
      const nextEvMissing = verifiedEvidence.length > 0 ? 0 : Number(existing.evidence_missing || 0);
      const nextVersion = Number(existing.version) + 1;

      const insEv = db.prepare(`
        INSERT OR IGNORE INTO memory_evidence(memory_id, msg_id, quote, span_start, span_end, chat_key, ts)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of verifiedEvidence) {
        insEv.run(existing.id, s.msgId, s.quote, s.spanStart, s.spanEnd, s.chatKey, s.ts);
        if (isAnchor) protectMsg(db, s.msgId);
      }

      db.prepare(`
        UPDATE memory_item
        SET status = ?, confidence = ?, importance = ?, anchor = MAX(anchor, ?), pinned = MAX(pinned, ?),
            confidentiality = ?, secret_tags = ?, entrusted = MAX(entrusted, ?),
            valid_to = ?, evidence_missing = ?, updated_at = ?, version = ?
        WHERE id = ?
      `).run(
        nextStatus, nextConf, nextImp, isAnchor, pinned || isAnchor ? 1 : 0, nextLevel,
        JSON.stringify(nextTags), classified.entrusted,
        nextValidTo, nextEvMissing,
        now, nextVersion, existing.id,
      );

      db.prepare(`
        INSERT INTO memory_revision(memory_id, version, changed, actor, reason, at)
        VALUES (?, ?, ?, ?, 'dedupe_merge', ?)
      `).run(
        existing.id,
        nextVersion,
        JSON.stringify({
          confidence: { old: existing.confidence, new: nextConf },
          ...(nextStatus !== existing.status ? { status: { old: existing.status, new: nextStatus } } : {}),
        }),
        actor,
        now,
      );

      return { id: existing.id, merged: true, version: nextVersion, status: nextStatus };
    }

    // 5) 新建条目
    const finalImp = isAnchor ? 5 : Math.max(1, Math.min(5, Number(importance) || 2));
    const finalPin = isAnchor || pinned ? 1 : 0;
    const finalQuote = verifiedEvidence[0]?.quote ?? (quote ? String(quote) : null);
    const attrKey = predicate ? `${subjectKey}|${predicate}` : null;

    db.prepare(`
      INSERT INTO memory_item(
        id, kind, domain, origin_key, subject_key, subject_id, predicate, value_norm,
        content, quote, reflection, meta, confidentiality, secret_tags, entrusted,
        importance, confidence, salience, anchor, pinned, status, legacy, evidence_missing,
        supersedes_id, dedupe_hash, attr_key, derived_from,
        valid_from, valid_to, created_at, updated_at, version
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, 1
      )
    `).run(
      id, kind, domain, originKey, subjectKey, subjectId, predicate, valueNorm,
      cleanContent, finalQuote, reflection, JSON.stringify(meta || {}),
      classified.confidentiality, JSON.stringify(classified.secretTags), classified.entrusted,
      finalImp, Math.max(0, Math.min(1, Number(confidence) || 0.5)), Math.max(0, Math.min(10, Number(salience) || 0)),
      isAnchor, finalPin, status, legacy ? 1 : 0, verifiedEvidence.length === 0 ? 1 : 0,
      supersedesId, dedupeHash, attrKey, JSON.stringify(derivedFrom || []),
      validFrom, validTo, now, now,
    );

    const insEv = db.prepare(`
      INSERT OR IGNORE INTO memory_evidence(memory_id, msg_id, quote, span_start, span_end, chat_key, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of verifiedEvidence) {
      insEv.run(id, s.msgId, s.quote, s.spanStart, s.spanEnd, s.chatKey, s.ts);
      if (isAnchor || kind === 'boundary') protectMsg(db, s.msgId);
    }

    writeAudit(db, {
      actor, context, action: 'write', targetType: 'memory_item', targetId: id,
      rule: isAnchor ? 'ANCHOR_CREATE' : 'ITEM_CREATE', result: 'ok',
      detail: { kind, domain, conf: classified.confidentiality, anchor: isAnchor }, ts: now,
    });
    return { id, merged: false, version: 1, status, confidentiality: classified.confidentiality };
  });
}

/** 纠正/替代旧条目：校验写权限、保留原条目归属（不误标信托），旧条置 superseded。 */
export function correctMemory(db, oldId, newInput, { actor = 'owner', context = 'owner_private', ctx = null, now = Date.now() } = {}) {
  return inTx(db, () => {
    const oldRow = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(String(oldId));
    if (!oldRow) {
      const err = new Error(`ERR_NOT_FOUND: ${oldId}`);
      err.code = 'ERR_NOT_FOUND';
      throw err;
    }
    if (oldRow.status === 'deleted' || oldRow.status === 'superseded') {
      throw new InvariantError('I9_INVALID_STATE', `记忆 ${oldId} 状态为 ${oldRow.status}，不可纠正`);
    }
    if (ctx) {
      const perm = canMutateMemory(ctx, oldRow, { now });
      if (!perm.ok) {
        writeAudit(db, {
          actor, context, action: 'policy_deny', targetType: 'memory_item', targetId: oldRow.id,
          rule: perm.rule, result: 'deny', ts: now,
        });
        const err = new Error('无权修改该记忆');
        err.code = 'ERR_PRIVACY_DENY';
        throw err;
      }
    }

    const nextVer = Number(oldRow.version) + 1;
    db.prepare(`
      UPDATE memory_item
      SET status = 'superseded', superseded_at = ?, updated_at = ?, version = ?
      WHERE id = ?
    `).run(now, now, nextVer, oldRow.id);

    db.prepare(`
      INSERT INTO memory_revision(memory_id, version, changed, actor, reason, at)
      VALUES (?, ?, ?, ?, 'superseded', ?)
    `).run(oldRow.id, nextVer, JSON.stringify({ status: { old: oldRow.status, new: 'superseded' } }), actor, now);

    let oldMeta = {};
    try { oldMeta = JSON.parse(oldRow.meta || '{}') || {}; } catch { oldMeta = {}; }
    const preserveOwnerPrivate = oldRow.domain === 'private' && Number(oldRow.entrusted) === 0;
    const preservePublicShared = oldRow.domain === 'group' && Number(oldRow.confidentiality) === 0;
    const created = upsertMemory(db, {
      ...newInput,
      kind: newInput.kind || oldRow.kind,
      domain: newInput.domain || oldRow.domain,
      originKey: newInput.originKey || oldRow.origin_key,
      subjectKey: newInput.subjectKey || oldRow.subject_key,
      subjectId: newInput.subjectId ?? oldRow.subject_id,
      predicate: newInput.predicate ?? oldRow.predicate,
      meta: newInput.meta ?? oldMeta,
      importance: newInput.importance ?? oldRow.importance,
      salience: newInput.salience ?? oldRow.salience,
      isMasterSender: newInput.isMasterSender ?? preserveOwnerPrivate,
      publicShared: newInput.publicShared ?? preservePublicShared,
      modelConf: Math.max(Number(oldRow.confidentiality), Number(newInput.modelConf || 0)),
      modelTags: [...new Set([...parseTags(oldRow.secret_tags), ...(newInput.modelTags || [])])],
      status: 'active',
      supersedesId: oldRow.id,
      anchor: newInput.anchor ?? oldRow.anchor,
      pinned: newInput.pinned ?? oldRow.pinned,
    }, { actor, context, allowWithoutEvidence: !newInput.evidence?.length, reclaimTombstone: true, now });

    if (created?.rejected || created?.suppressed || !created?.id) {
      throw new InvariantError(created?.reason || 'ERR_CORRECT_REJECTED', '纠正后的记忆被策略拦截，已回滚');
    }

    writeAudit(db, {
      actor, context, action: 'supersede', targetType: 'memory_item', targetId: oldRow.id,
      rule: 'CORRECTION', result: 'ok', detail: { newId: created.id }, ts: now,
    });
    return { oldId: oldRow.id, newId: created.id, status: 'corrected' };
  });
}

/** 软删除（forget）：校验写权限、标 deleted + 写 tombstone + 源消息 exclude_extract=1。 */
export function forgetMemory(db, id, { actor = 'owner', context = 'admin', ctx = null, reason = 'forget', now = Date.now() } = {}) {
  return inTx(db, () => {
    const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(String(id));
    if (!row) return { deleted: false };
    if (ctx) {
      const perm = canMutateMemory(ctx, row, { now });
      if (!perm.ok) {
        writeAudit(db, {
          actor, context, action: 'policy_deny', targetType: 'memory_item', targetId: row.id,
          rule: perm.rule, result: 'deny', ts: now,
        });
        return { deleted: false, error: { code: 'ERR_PRIVACY_DENY', message: '无权删除该记忆' } };
      }
    }

    const evRows = db.prepare('SELECT msg_id FROM memory_evidence WHERE memory_id = ?').all(row.id);
    const msgIds = evRows.map((e) => Number(e.msg_id));

    db.prepare(`
      UPDATE memory_item
      SET status = 'deleted', updated_at = ?, version = version + 1
      WHERE id = ?
    `).run(now, row.id);

    for (const mid of msgIds) {
      db.prepare('UPDATE archive_msg SET exclude_extract = 1 WHERE id = ?').run(mid);
    }

    db.prepare(`
      INSERT OR REPLACE INTO tombstone(id, domain, origin_key, content_hash, dedupe_hash, attr_key, source_msg_ids, deleted_at, deleted_by, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.domain, row.origin_key, sha256(normalizeText(row.content)),
      row.dedupe_hash, row.attr_key, JSON.stringify(msgIds), now, actor, reason,
    );

    db.prepare(`
      INSERT INTO memory_revision(memory_id, version, changed, actor, reason, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(row.id, Number(row.version) + 1, JSON.stringify({ status: { old: row.status, new: 'deleted' } }), actor, reason, now);

    writeAudit(db, {
      actor, context, action: 'delete', targetType: 'memory_item', targetId: row.id,
      rule: 'FORGET', result: 'ok', ts: now,
    });
    return { deleted: true, tombstone: row.id };
  });
}

/**
 * 彻底删除（purge）：按正确外键顺序（先 memory_evidence，再 archive_msg + overflow 文件）在同一事务内清理。
 */
export function purgeMemory(db, id, { includeRaw = false, overflowDir = null, actor = 'owner', context = 'admin', now = Date.now() } = {}) {
  const deletedOverflowIds = [];
  const res = inTx(db, () => {
    const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(String(id));
    if (!row) return { purged: false, rawDeleted: 0 };
    const evRows = db.prepare('SELECT msg_id FROM memory_evidence WHERE memory_id = ?').all(row.id);
    const msgIds = evRows.map((e) => Number(e.msg_id));

    db.prepare(`
      INSERT OR REPLACE INTO tombstone(id, domain, origin_key, content_hash, dedupe_hash, attr_key, source_msg_ids, deleted_at, deleted_by, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'purge')
    `).run(row.id, row.domain, row.origin_key, sha256(normalizeText(row.content)),
      row.dedupe_hash, row.attr_key, JSON.stringify(msgIds), now, actor);

    db.prepare('DELETE FROM memory_evidence WHERE memory_id = ?').run(row.id);
    db.prepare('DELETE FROM memory_revision WHERE memory_id = ?').run(row.id);
    db.prepare('DELETE FROM memory_edge WHERE src = ? OR dst = ?').run(`mem:${row.id}`, `mem:${row.id}`);
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(row.id);

    let rawDeleted = 0;
    if (includeRaw) {
      for (const mid of msgIds) {
        const ref = db.prepare('SELECT COUNT(*) AS c FROM memory_evidence WHERE msg_id = ?').get(mid);
        if (Number(ref?.c || 0) === 0) {
          const changes = db.prepare('DELETE FROM archive_msg WHERE id = ?').run(mid).changes;
          if (changes > 0) {
            rawDeleted += changes;
            deletedOverflowIds.push(mid);
          }
        }
      }
    }

    writeAudit(db, {
      actor, context, action: 'purge', targetType: 'memory_item', targetId: row.id,
      rule: includeRaw ? 'PURGE_WITH_RAW' : 'PURGE', result: 'ok', detail: { rawDeleted }, ts: now,
    });
    return { purged: true, rawDeleted };
  });

  if (overflowDir && deletedOverflowIds.length > 0) {
    for (const mid of deletedOverflowIds) {
      try { fs.rmSync(path.join(overflowDir, 'overflow', `${mid}.txt`), { force: true }); } catch { /* ignore */ }
    }
  }
  return res;
}

/** 写入或更新自我模型（invariant 只允许主人显式调用）。 */
export function upsertSelfModel(db, { id = newUlid(), layer, kind, statement, reflection = null, evidenceIds = [], isOwnerCmd = false, actor = 'system', now = Date.now() }) {
  if (layer === 'invariant' && !isOwnerCmd) {
    writeAudit(db, { actor, context: 'internal', action: 'drift_reject', rule: 'INVARIANT_OWNER_ONLY', result: 'deny', ts: now });
    return { rejected: true, reason: 'INVARIANT_OWNER_ONLY' };
  }
  const status = layer === 'invariant' ? 'active' : (layer === 'evolving' ? 'active' : 'proposed');
  db.prepare(`
    INSERT INTO self_model(id, layer, kind, statement, reflection, evidence_ids, status, approved_by, approved_at, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET
      statement = excluded.statement,
      reflection = excluded.reflection,
      status = excluded.status,
      updated_at = excluded.updated_at,
      version = version + 1
  `).run(id, layer, kind, String(statement || '').trim(), reflection, JSON.stringify(evidenceIds),
    status, isOwnerCmd ? actor : null, isOwnerCmd ? now : null, now, now);
  return { id, status, layer };
}

/** 构建当前版本的私聊/群聊自我叙事（群聊版绝不含任何 L2/L3 条目）。 */
export function rebuildSelfNarrative(db, { modelId = 'deterministic', now = Date.now() } = {}) {
  const rows = db.prepare("SELECT id, layer, kind, statement FROM self_model WHERE status = 'active' ORDER BY layer, created_at").all();
  const invariants = rows.filter((r) => r.layer === 'invariant').map((r) => r.statement);
  const stable = rows.filter((r) => r.layer === 'stable').map((r) => r.statement);
  const allEvolving = rows.filter((r) => r.layer === 'evolving');
  const weeklyEvolving = allEvolving.filter((r) => String(r.id || '').startsWith('self-weekly-')).slice(-2);
  const dailyEvolving = allEvolving.filter((r) => !String(r.id || '').startsWith('self-weekly-')).slice(-(5 - weeklyEvolving.length));
  const evolving = [...weeklyEvolving, ...dailyEvolving].map((r) => r.statement);
  const friendCount = Number(db.prepare("SELECT COUNT(*) AS c FROM entity WHERE kind = 'person' AND is_owner = 0").get()?.c || 0);

  const privateParts = [...invariants, ...stable, ...evolving].filter(Boolean);
  const privateText = privateParts.join('；').slice(0, 400) || '我是小鲸鱼，珍惜和主人每一次真实的相处。';
  const groupText = ([...invariants.slice(0, 2), friendCount > 0 ? `认识 ${friendCount} 位朋友` : ''].filter(Boolean).join('；')).slice(0, 120)
    || '我是小鲸鱼。';

  const r = db.prepare(`
    INSERT INTO self_narrative(private_text, group_text, expression_json, built_from, model_id, created_at)
    VALUES (?, ?, '{}', ?, ?, ?)
  `).run(privateText, groupText, JSON.stringify(rows.map((x) => x.id)), modelId, now);
  return { version: Number(r.lastInsertRowid), privateText, groupText };
}

/** 获取最新自我叙事。 */
export function getLatestNarrative(db) {
  return db.prepare('SELECT * FROM self_narrative ORDER BY version DESC LIMIT 1').get() || null;
}

/** 容量淘汰（严格豁免锚点与置顶项）。 */
export function enforceKindCap(db, kind, cap, { originKey = null, now = Date.now() } = {}) {
  const expParams = [now, kind, now];
  let expSql = "UPDATE memory_item SET status = 'expired', updated_at = ? WHERE kind = ? AND status = 'active' AND valid_to IS NOT NULL AND valid_to <= ?";
  if (originKey) {
    expSql += ' AND origin_key = ?';
    expParams.push(String(originKey));
  }
  db.prepare(expSql).run(...expParams);

  let sql = `
    SELECT id, importance, use_count, last_used_at, created_at
    FROM memory_item
    WHERE kind = ? AND status = 'active' AND anchor = 0 AND pinned = 0 AND (valid_to IS NULL OR valid_to > ?)
  `;
  const params = [kind, now];
  if (originKey) {
    sql += ' AND origin_key = ?';
    params.push(String(originKey));
  }
  const rows = db.prepare(sql).all(...params);
  if (rows.length <= cap) return 0;
  const scored = rows.map((r) => {
    const last = Number(r.last_used_at || r.created_at || now);
    const ageDays = Math.max(0, (now - last) / 86_400_000);
    const value = Number(r.importance || 1) * (1 + Math.log1p(Number(r.use_count || 0))) * Math.exp(-ageDays / 30);
    return { id: r.id, value };
  }).sort((a, b) => a.value - b.value);

  const toExpire = scored.slice(0, rows.length - cap);
  const stmt = db.prepare("UPDATE memory_item SET status = 'expired', updated_at = ? WHERE id = ?");
  inTx(db, () => {
    for (const item of toExpire) stmt.run(now, item.id);
  });
  return toExpire.length;
}
