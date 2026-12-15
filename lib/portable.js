// lib/portable.js —— v0.6 只读迁移器 + 完整逻辑包（含原文/证据/实体/边/日记/墓碑）导出与幂等导入。

import fs from 'node:fs';
import path from 'node:path';
import { inTx, openExternalSqliteReadOnly, getOwnerQq, setOwnerQq, SCHEMA_VERSION, POLICY_VERSION } from './db.js';
import { sha256 } from './archive.js';
import { upsertMemory, computeDedupeHash, normalizeText } from './repo.js';
import { writeAudit, parseTags } from './privacy.js';

function normEdgeNode(node) {
  return String(node || '').replace(/^qq:/, 'person:');
}

function detectLegacyOwnerQq(raw) {
  for (const [key, im] of Object.entries(raw?.impressions || {})) {
    if (im?.isOwner) {
      const uid = String(im.uid || key.replace(/^qq:/, '') || '').trim();
      if (uid) return uid;
    }
  }
  for (const d of Object.values(raw?.diary || {})) {
    const m = String(d?.key || '').match(/^private:(\d+)$/);
    if (m) return m[1];
  }
  return '';
}

/**
 * 从 whale-memory v0.6（whale-memory.json + archive.db）只读迁移到 LTM v2 memory.db。
 * 绝不修改源目录里的任何文件。
 */
export function migrateFromV06(db, srcDir, { ownerQq = '', now = Date.now() } = {}) {
  const report = {
    archiveMsgs: 0,
    edges: 0,
    impressions: 0,
    lessons: 0,
    diaries: 0,
    topics: 0,
    thoughts: 0,
    skipped: 0,
    sourceDirExists: fs.existsSync(srcDir),
  };
  if (!report.sourceDirExists) return report;

  const jsonPath = path.join(srcDir, 'whale-memory.json');
  const raw = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : null;

  let resolvedOwner = String(ownerQq || getOwnerQq(db) || (raw ? detectLegacyOwnerQq(raw) : '') || '').trim();
  if (resolvedOwner) setOwnerQq(db, resolvedOwner);
  const ownerPrivKey = resolvedOwner ? `private:${resolvedOwner}` : 'private:owner';

  // 1) archive.db（只读打开；兼容 90 天压缩后仅剩 keywords 的历史记录；不强写旧 id 防撞主键）
  const oldDbPath = path.join(srcDir, 'archive.db');
  if (fs.existsSync(oldDbPath)) {
    const oldDb = openExternalSqliteReadOnly(oldDbPath);
    try {
      const cols = new Set(oldDb.prepare('PRAGMA table_info(msg)').all().map((c) => c.name));
      const kwExpr = cols.has('keywords') ? 'keywords' : 'NULL AS keywords';
      const compExpr = cols.has('compacted') ? 'compacted' : '0 AS compacted';
      const msgs = oldDb.prepare(
        `SELECT key, t, self, sender, text, ${kwExpr}, ${compExpr}, salience, pinned, mood_tier, uid FROM msg ORDER BY id ASC`,
      ).all();
      const existingCount = Number(db.prepare('SELECT COUNT(*) AS c FROM archive_msg').get()?.c || 0);
      const findDup = db.prepare('SELECT id FROM archive_msg WHERE chat_key = ? AND ts = ? AND text_hash = ? LIMIT 1');
      const insMsg = db.prepare(`
        INSERT INTO archive_msg(
          chat_key, ts, is_self, uid, sender_name, text, text_short, text_hash,
          truncated, salience, mood_tier, protected, exclude_extract, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `);
      inTx(db, () => {
        for (const m of msgs) {
          const rawText = String(m.text || '').trim();
          const rawKw = String(m.keywords || '').trim();
          const text = rawText || (rawKw ? `[历史关键词] ${rawKw}` : '');
          if (!text) { report.skipped += 1; continue; }
          const truncated = (!rawText && rawKw) || Number(m.compacted) === 1 ? 1 : 0;
          const chatKey = String(m.key || 'unknown');
          const ts = Number(m.t) || now;
          const hash = sha256(text);
          if (existingCount > 0 && findDup.get(chatKey, ts, hash)) continue;
          const r = insMsg.run(
            chatKey,
            ts,
            m.self ? 1 : 0,
            m.uid ? String(m.uid) : null,
            String(m.sender || ''),
            text,
            text.replace(/\s+/g, ' ').slice(0, 500),
            hash,
            truncated,
            Math.max(0, Math.min(10, Number(m.salience) || 0)),
            m.mood_tier ? String(m.mood_tier) : null,
            m.pinned ? 1 : 0,
            now,
          );
          report.archiveMsgs += r.changes;
        }
      });

      const hasEdge = oldDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mem_edge'").get();
      if (hasEdge) {
        const edges = oldDb.prepare('SELECT src, dst, kind, weight, updated_at FROM mem_edge').all();
        const insEdge = db.prepare(`
          INSERT INTO memory_edge(src, dst, kind, weight, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(src, dst, kind) DO UPDATE SET
            weight = MAX(weight, excluded.weight),
            updated_at = MAX(updated_at, excluded.updated_at)
        `);
        const validKinds = new Set(['co_occur', 'relates', 'belongs', 'alias', 'derived']);
        inTx(db, () => {
          for (const e of edges) {
            const src = normEdgeNode(e.src);
            const dst = normEdgeNode(e.dst);
            if (!src || !dst || src === dst) continue;
            const k = validKinds.has(e.kind) ? e.kind : 'relates';
            report.edges += insEdge.run(src, dst, k, Number(e.weight) || 1.0, Number(e.updated_at) || now).changes;
          }
        });
      }
    } finally {
      oldDb.close();
    }
  }

  // 2) whale-memory.json（只读）
  if (raw) {
    inTx(db, () => {
      const insEntity = db.prepare(`
        INSERT OR IGNORE INTO entity(id, kind, ref, name, aliases, is_owner, first_seen_at, last_seen_at, interaction_count, meta)
        VALUES (?, 'person', ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // impressions：source 为 'private' | 'both' | 'unknown' 或缺失时一律进主人私聊 L2，严禁降为群聊 L1 外泄
      for (const [key, im] of Object.entries(raw?.impressions || {})) {
        const uid = String(im?.uid || key.replace(/^qq:/, '') || '').trim();
        if (!uid) { report.skipped += 1; continue; }
        const subjectKey = `person:${uid}`;
        insEntity.run(
          subjectKey, uid, String(im?.name || ''),
          JSON.stringify(Array.isArray(im?.aliases) ? im.aliases : []),
          im?.isOwner ? 1 : 0,
          Number(im?.firstSeen || im?.lastSeenAt || now),
          Number(im?.lastSeen || im?.lastSeenAt || now),
          Number(im?.interactionCount || 0),
          JSON.stringify({ legacy: true, coreFlag: Boolean(im?.coreFlag) }),
        );

        const rawSrc = String(im?.source || '').trim();
        const isPriv = !rawSrc || rawSrc === 'private' || rawSrc === 'both' || rawSrc === 'unknown';
        const domain = isPriv ? 'private' : 'group';
        const originKey = isPriv ? ownerPrivKey : (rawSrc.startsWith('group:') ? rawSrc : 'group:shared');

        for (const trait of Array.isArray(im?.traits) ? im.traits : []) {
          const text = String(trait || '').trim();
          if (!text || text === '新面孔，待观察') continue;
          const res = upsertMemory(db, {
            kind: 'impression',
            domain,
            originKey,
            subjectKey,
            subjectId: uid,
            content: text,
            isMasterSender: isPriv,
            publicShared: !isPriv,
            legacy: 1,
            status: 'active',
            importance: im?.coreFlag ? 4 : 2,
            confidence: 0.8,
          }, { actor: 'migrate:v06', context: 'internal', ownerQq: resolvedOwner, now });
          if (res?.id && !res.merged) report.impressions += 1;
        }
      }

      // lessons：尊重 scope='public'（即使当时是在主人私聊教的，也在群聊通用生效）
      for (const l of Array.isArray(raw?.lessons) ? raw.lessons : []) {
        const text = String(l?.text || l || '').trim();
        if (!text) continue;
        const rawKey = String(l?.source || l?.key || '').trim();
        const isExplicitPublic = l?.scope === 'public';
        const isPriv = !isExplicitPublic && (l?.scope === 'private' || rawKey === 'private' || rawKey === 'both' || rawKey.startsWith('private:'));
        const domain = isPriv ? 'private' : 'group';
        const originKey = isPriv
          ? (rawKey.startsWith('private:') ? rawKey : ownerPrivKey)
          : (rawKey.startsWith('group:') ? rawKey : 'group:global');
        const res = upsertMemory(db, {
          kind: 'lesson',
          domain,
          originKey,
          subjectKey: 'bot',
          content: text,
          meta: l?.dueDate ? { dueDate: l.dueDate } : {},
          isMasterSender: isPriv && originKey === ownerPrivKey,
          publicShared: !isPriv,
          legacy: 1,
          status: 'active',
          importance: 3,
          confidence: 0.85,
        }, { actor: 'migrate:v06', context: 'internal', ownerQq: resolvedOwner, now });
        if (res?.id && !res.merged) report.lessons += 1;
      }

      // diary
      const insDiary = db.prepare(`
        INSERT OR IGNORE INTO diary(date, chat_key, topics, text, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const [date, d] of Object.entries(raw?.diary || {})) {
        const text = typeof d === 'string' ? d : String(d?.text || '');
        if (!text.trim()) continue;
        report.diaries += insDiary.run(date, String(d?.key || ownerPrivKey), String(d?.topics || ''), text, now, now).changes;
      }

      // topics / thoughts
      for (const [chatKey, arr] of Object.entries(raw?.topics || {})) {
        const isPriv = chatKey.startsWith('private:');
        const isOwnerChat = isPriv && (chatKey === ownerPrivKey || !resolvedOwner);
        for (const t of Array.isArray(arr) ? arr : []) {
          const text = String(t?.text || t?.topic || t || '').trim();
          if (!text) continue;
          const res = upsertMemory(db, {
            kind: 'topic',
            domain: isPriv ? 'private' : 'group',
            originKey: chatKey,
            subjectKey: 'shared',
            content: text,
            isMasterSender: isOwnerChat,
            legacy: 1,
            status: 'active',
            importance: 2,
            confidence: 0.7,
          }, { actor: 'migrate:v06', context: 'internal', ownerQq: resolvedOwner, now });
          if (res?.id && !res.merged) report.topics += 1;
        }
      }
      for (const [chatKey, arr] of Object.entries(raw?.thoughts || {})) {
        const isPriv = chatKey.startsWith('private:');
        const isOwnerChat = isPriv && (chatKey === ownerPrivKey || !resolvedOwner);
        for (const t of Array.isArray(arr) ? arr : []) {
          const text = String(t?.text || t || '').trim();
          if (!text) continue;
          const res = upsertMemory(db, {
            kind: 'thought',
            domain: isPriv ? 'private' : 'group',
            originKey: chatKey,
            subjectKey: 'bot',
            content: text,
            validTo: t?.expiresAt ? Number(t.expiresAt) : null,
            isMasterSender: isOwnerChat,
            legacy: 1,
            status: 'active',
            importance: 2,
            confidence: 0.7,
          }, { actor: 'migrate:v06', context: 'internal', ownerQq: resolvedOwner, now });
          if (res?.id && !res.merged) report.thoughts += 1;
        }
      }
    });
  }

  writeAudit(db, {
    actor: 'migrate:v06', context: 'admin', action: 'migrate', rule: 'V06_TO_V2',
    result: 'ok', detail: report, ts: now,
  });
  return report;
}

/** 导出完整规范化包目录（无绝对路径，包含原文、证据、记忆、实体、边、自我模型、日记与墓碑）。 */
export function exportBundle(db, outDir, { redacted = false, now = Date.now() } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const lines = [];

  const tombstones = db.prepare('SELECT * FROM tombstone ORDER BY id ASC').all();
  for (const t of tombstones) {
    lines.push(JSON.stringify(redacted
      ? {
          _t: 'tombstone',
          id: t.id,
          domain: t.domain,
          origin_key: null,
          content_hash: t.content_hash,
          dedupe_hash: t.dedupe_hash,
          attr_key: t.attr_key,
          source_msg_ids: '[]',
          deleted_at: t.deleted_at,
          deleted_by: 'redacted',
          reason: null,
        }
      : { _t: 'tombstone', ...t }));
  }

  const msgs = redacted ? [] : db.prepare('SELECT * FROM archive_msg ORDER BY id ASC').all();
  for (const m of msgs) lines.push(JSON.stringify({ _t: 'archive_msg', ...m }));

  const entities = redacted ? [] : db.prepare('SELECT * FROM entity ORDER BY id ASC').all();
  for (const e of entities) lines.push(JSON.stringify({ _t: 'entity', ...e }));

  const edges = redacted ? [] : db.prepare('SELECT * FROM memory_edge ORDER BY src ASC, dst ASC, kind ASC').all();
  for (const e of edges) lines.push(JSON.stringify({ _t: 'memory_edge', ...e }));

  const selfRows = redacted
    ? db.prepare("SELECT * FROM self_model WHERE layer = 'invariant' ORDER BY id ASC").all()
    : db.prepare('SELECT * FROM self_model ORDER BY id ASC').all();
  for (const s of selfRows) lines.push(JSON.stringify({ _t: 'self_model', ...s }));

  const diaries = redacted ? [] : db.prepare('SELECT * FROM diary ORDER BY date ASC').all();
  for (const d of diaries) lines.push(JSON.stringify({ _t: 'diary', ...d }));

  const items = db.prepare('SELECT * FROM memory_item ORDER BY id ASC').all();
  let exportedItems = 0;
  for (const it of items) {
    if (redacted && Number(it.confidentiality) >= 1) continue;
    lines.push(JSON.stringify({ _t: 'memory_item', ...it }));
    exportedItems += 1;
  }

  const evidences = redacted ? [] : db.prepare('SELECT * FROM memory_evidence ORDER BY memory_id ASC, msg_id ASC').all();
  for (const ev of evidences) lines.push(JSON.stringify({ _t: 'memory_evidence', ...ev }));

  const ndjson = lines.join('\n') + (lines.length ? '\n' : '');
  fs.writeFileSync(path.join(outDir, 'canonical.ndjson'), ndjson, 'utf8');

  const manifest = {
    format: 'dsmem-dir',
    format_version: 1,
    schema_version: SCHEMA_VERSION,
    policy_version: POLICY_VERSION,
    created_at: new Date(now).toISOString(),
    redacted: Boolean(redacted),
    canonical_sha256: sha256(ndjson),
    counts: {
      archive_msg: msgs.length,
      memory_item: exportedItems,
      memory_evidence: evidences.length,
      entity: entities.length,
      memory_edge: edges.length,
      tombstone: tombstones.length,
      self_model: selfRows.length,
      diary: diaries.length,
    },
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

/** 幂等合并导入（支持完整包恢复、证据 msg_id 重映射、tombstone 优先、不降级隐私与 dryRun）。 */
export function importBundle(db, bundleDir, { dryRun = true, now = Date.now() } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
  if (Number(manifest.schema_version) > SCHEMA_VERSION) {
    const err = new Error(`ERR_SCHEMA_NEWER: bundle schema ${manifest.schema_version} > ${SCHEMA_VERSION}`);
    err.code = 'ERR_SCHEMA_NEWER';
    throw err;
  }
  const ndjson = fs.readFileSync(path.join(bundleDir, 'canonical.ndjson'), 'utf8');
  if (sha256(ndjson) !== manifest.canonical_sha256) {
    const err = new Error('ERR_PACKAGE_TAMPERED: canonical_sha256 mismatch');
    err.code = 'ERR_PACKAGE_TAMPERED';
    throw err;
  }

  const records = ndjson.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const report = {
    dryRun,
    added: 0,
    updated: 0,
    skipped: 0,
    skippedTombstone: 0,
    archiveMsgs: 0,
    evidences: 0,
    diaries: 0,
    selfModels: 0,
    edges: 0,
  };

  const apply = () => {
    const findTombById = db.prepare('SELECT id FROM tombstone WHERE id = ?');
    const insTomb = db.prepare(`
      INSERT OR IGNORE INTO tombstone(id, domain, origin_key, content_hash, dedupe_hash, attr_key, source_msg_ids, deleted_at, deleted_by, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tombItemIds = new Set();
    const tombContentHashes = new Set();
    const tombDedupeHashes = new Set();

    // 1) tombstone 优先
    for (const r of records) {
      if (r._t !== 'tombstone') continue;
      if (r.id) tombItemIds.add(r.id);
      if (r.content_hash) tombContentHashes.add(r.content_hash);
      if (r.dedupe_hash) tombDedupeHashes.add(r.dedupe_hash);
      if (findTombById.get(r.id)) continue;
      if (!dryRun) {
        insTomb.run(r.id, r.domain ?? null, r.origin_key ?? null, r.content_hash, r.dedupe_hash ?? null,
          r.attr_key ?? null, r.source_msg_ids || '[]', Number(r.deleted_at) || now, r.deleted_by || 'import', r.reason || 'import');
      }
    }

    // 2) archive_msg（建立旧 msg_id -> 本地 msg_id 映射）
    const msgIdMap = new Map();
    const bundleMsgIds = new Set();
    const findMsg = db.prepare('SELECT id FROM archive_msg WHERE chat_key = ? AND ts = ? AND text_hash = ? LIMIT 1');
    const insMsg = db.prepare(`
      INSERT INTO archive_msg(
        chat_key, ts, is_self, uid, sender_name, text, text_short, text_hash,
        truncated, salience, mood_tier, protected, exclude_extract, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of records) {
      if (r._t !== 'archive_msg') continue;
      const origId = Number(r.id);
      bundleMsgIds.add(origId);
      const hash = r.text_hash || sha256(r.text || '');
      const existing = findMsg.get(r.chat_key, Number(r.ts), hash);
      if (existing) {
        msgIdMap.set(origId, Number(existing.id));
        continue;
      }
      if (!dryRun) {
        const ins = insMsg.run(
          r.chat_key, Number(r.ts) || now, r.is_self ? 1 : 0, r.uid ?? null, r.sender_name || '',
          r.text || '', r.text_short || String(r.text || '').slice(0, 500), hash,
          r.truncated ? 1 : 0, Number(r.salience || 0), r.mood_tier ?? null,
          r.protected ? 1 : 0, r.exclude_extract ? 1 : 0, Number(r.created_at) || now,
        );
        msgIdMap.set(origId, Number(ins.lastInsertRowid));
      }
      report.archiveMsgs += 1;
    }

    // 3) entity / memory_edge / self_model / diary
    const insEntity = db.prepare(`
      INSERT OR IGNORE INTO entity(id, kind, ref, name, aliases, is_owner, first_seen_at, last_seen_at, interaction_count, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insEdge = db.prepare(`
      INSERT OR IGNORE INTO memory_edge(src, dst, kind, weight, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const hasEdge = db.prepare('SELECT 1 FROM memory_edge WHERE src = ? AND dst = ? AND kind = ?');
    const hasSelf = db.prepare('SELECT 1 FROM self_model WHERE id = ?');
    const insSelf = db.prepare(`
      INSERT INTO self_model(id, layer, kind, statement, reflection, evidence_ids, status, approved_by, approved_at, created_at, updated_at, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const hasDiary = db.prepare('SELECT 1 FROM diary WHERE date = ?');
    const insDiary = db.prepare(`
      INSERT INTO diary(date, chat_key, topics, text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const r of records) {
      if (r._t === 'entity') {
        if (!dryRun) {
          insEntity.run(r.id, r.kind || 'person', r.ref || r.id, r.name ?? null, r.aliases || '[]',
            r.is_owner ? 1 : 0, r.first_seen_at ?? now, r.last_seen_at ?? now, Number(r.interaction_count || 0), r.meta || '{}');
        }
      } else if (r._t === 'memory_edge') {
        const src = normEdgeNode(r.src);
        const dst = normEdgeNode(r.dst);
        if (!src || !dst || src === dst) continue;
        if (!dryRun) {
          report.edges += insEdge.run(src, dst, r.kind || 'relates', Number(r.weight || 1), Number(r.updated_at) || now).changes;
        } else if (!hasEdge.get(src, dst, r.kind || 'relates')) {
          report.edges += 1;
        }
      } else if (r._t === 'self_model') {
        if (!hasSelf.get(r.id)) {
          if (!dryRun) {
            insSelf.run(r.id, r.layer, r.kind, r.statement, r.reflection ?? null, r.evidence_ids || '[]',
              r.status || 'proposed', r.approved_by ?? null, r.approved_at ?? null,
              Number(r.created_at) || now, Number(r.updated_at) || now, Number(r.version) || 1);
          }
          report.selfModels += 1;
        }
      } else if (r._t === 'diary') {
        if (!hasDiary.get(r.date)) {
          if (!dryRun) {
            insDiary.run(r.date, r.chat_key || '', r.topics || '', r.text || '', Number(r.created_at) || now, Number(r.updated_at) || now);
          }
          report.diaries += 1;
        }
      }
    }

    // 4) memory_item
    const importedItemIds = new Set();
    const seenDedupeInBundle = new Set();
    const findTomb = db.prepare(`
      SELECT id FROM tombstone
      WHERE id = ? OR (content_hash = ? AND (domain IS NULL OR domain = ?) AND (origin_key IS NULL OR origin_key = ?))
         OR (dedupe_hash = ? AND (domain IS NULL OR domain = ?) AND (origin_key IS NULL OR origin_key = ?))
      LIMIT 1
    `);
    const findItem = db.prepare('SELECT id, version, confidentiality, secret_tags, entrusted FROM memory_item WHERE id = ?');
    const findActiveDedupe = db.prepare("SELECT id FROM memory_item WHERE domain = ? AND origin_key = ? AND dedupe_hash = ? AND status NOT IN ('deleted','superseded') LIMIT 1");
    const insItem = db.prepare(`
      INSERT OR IGNORE INTO memory_item(
        id, kind, domain, origin_key, subject_key, subject_id, predicate, value_norm,
        content, quote, reflection, meta, confidentiality, secret_tags, entrusted,
        importance, confidence, salience, anchor, pinned, status, legacy, evidence_missing,
        supersedes_id, dedupe_hash, attr_key, derived_from, valid_from, valid_to,
        superseded_at, last_used_at, use_count, created_at, updated_at, version
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);
    const updItem = db.prepare(`
      UPDATE memory_item
      SET content = ?, quote = ?, reflection = ?, meta = ?, confidentiality = ?, secret_tags = ?,
          entrusted = ?, importance = ?, confidence = ?, salience = ?, anchor = ?, pinned = ?,
          status = ?, valid_from = ?, valid_to = ?, superseded_at = ?, dedupe_hash = ?,
          updated_at = ?, version = ?
      WHERE id = ?
    `);

    for (const r of records) {
      if (r._t !== 'memory_item') continue;
      const contentHash = sha256(normalizeText(r.content));
      const dedupeHash = computeDedupeHash({
        kind: r.kind, subjectKey: r.subject_key, predicate: r.predicate, content: r.content, anchor: r.anchor,
      });
      const inBundleTomb = tombItemIds.has(r.id) || tombContentHashes.has(contentHash) || tombDedupeHashes.has(dedupeHash);
      const tomb = inBundleTomb || findTomb.get(r.id, contentHash, r.domain || null, r.origin_key || null, dedupeHash, r.domain || null, r.origin_key || null);
      if (tomb) {
        report.skippedTombstone += 1;
        continue;
      }
      const local = findItem.get(r.id);
      if (!local) {
        const dedupeKey = `${r.domain}|${r.origin_key}|${dedupeHash}`;
        if (dryRun) {
          if (seenDedupeInBundle.has(dedupeKey) || findActiveDedupe.get(r.domain, r.origin_key, dedupeHash)) {
            report.skipped += 1;
            continue;
          }
          seenDedupeInBundle.add(dedupeKey);
          importedItemIds.add(r.id);
          report.added += 1;
        } else {
          const res = insItem.run(
            r.id, r.kind, r.domain, r.origin_key, r.subject_key, r.subject_id ?? null, r.predicate ?? null, r.value_norm ?? null,
            r.content, r.quote ?? null, r.reflection ?? null, r.meta || '{}',
            Number(r.confidentiality ?? 2), r.secret_tags || '[]', r.entrusted ? 1 : 0,
            Number(r.importance ?? 2), Number(r.confidence ?? 0.5), Number(r.salience ?? 0),
            r.anchor ? 1 : 0, r.pinned ? 1 : 0, r.status || 'provisional', r.legacy ? 1 : 0, r.evidence_missing ? 1 : 0,
            r.supersedes_id ?? null, dedupeHash, r.attr_key ?? null, r.derived_from || '[]', r.valid_from ?? null, r.valid_to ?? null,
            r.superseded_at ?? null, r.last_used_at ?? null, Number(r.use_count ?? 0),
            Number(r.created_at) || now, Number(r.updated_at) || now, Number(r.version) || 1,
          );
          if (res.changes > 0) {
            importedItemIds.add(r.id);
            report.added += 1;
          } else {
            report.skipped += 1;
          }
        }
      } else if (Number(r.version) > Number(local.version)) {
        const nextConf = Math.max(Number(local.confidentiality), Number(r.confidentiality ?? 2));
        const nextEnt = Math.max(Number(local.entrusted), r.entrusted ? 1 : 0);
        const mergedTags = JSON.stringify([...new Set([...parseTags(local.secret_tags), ...parseTags(r.secret_tags)])]);
        if (!dryRun) {
          updItem.run(
            r.content, r.quote ?? null, r.reflection ?? null, r.meta || '{}', nextConf, mergedTags,
            nextEnt, Number(r.importance ?? 2), Number(r.confidence ?? 0.5), Number(r.salience ?? 0),
            r.anchor ? 1 : 0, r.pinned ? 1 : 0, r.status || 'active',
            r.valid_from ?? null, r.valid_to ?? null, r.superseded_at ?? null, dedupeHash,
            Number(r.updated_at) || now, Number(r.version), r.id,
          );
        }
        importedItemIds.add(r.id);
        report.updated += 1;
      } else {
        report.skipped += 1;
      }
    }

    // 5) memory_evidence（按重映射后的本地 msg_id 关联）
    const hasItem = db.prepare('SELECT 1 FROM memory_item WHERE id = ?');
    const hasEv = db.prepare('SELECT 1 FROM memory_evidence WHERE memory_id = ? AND msg_id = ?');
    const insEv = db.prepare(`
      INSERT OR IGNORE INTO memory_evidence(memory_id, msg_id, quote, span_start, span_end, chat_key, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of records) {
      if (r._t !== 'memory_evidence') continue;
      if (!importedItemIds.has(r.memory_id) && !hasItem.get(r.memory_id)) continue;
      const origMsgId = Number(r.msg_id);
      const localMsgId = msgIdMap.get(origMsgId);
      if (!dryRun) {
        if (!localMsgId) continue;
        report.evidences += insEv.run(
          r.memory_id, localMsgId, r.quote || '', r.span_start ?? null, r.span_end ?? null, r.chat_key ?? null, r.ts ?? null,
        ).changes;
      } else {
        if (localMsgId) {
          if (!hasEv.get(r.memory_id, localMsgId)) report.evidences += 1;
        } else if (bundleMsgIds.has(origMsgId)) {
          report.evidences += 1;
        }
      }
    }
  };

  if (dryRun) apply();
  else inTx(db, () => {
    apply();
    writeAudit(db, {
      actor: 'import', context: 'admin', action: 'import', rule: 'BUNDLE_MERGE',
      result: 'ok', detail: report, ts: now,
    });
  });

  return report;
}
