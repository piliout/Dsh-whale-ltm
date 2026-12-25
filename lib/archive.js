// lib/archive.js —— 事件归档（默认永久完整保留）、中文滑窗 FTS5 trigram + 2-gram 检索、关系边与两跳扩散。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { inTx } from './db.js';

export const MAX_TEXT_LEN = 16_000;
export const SHORT_TEXT_LEN = 500;

const CUE_TERM_RE = /^(你还|还记|记得|得我|你的|我的|什么|怎么|在哪|哪个|多少|是不是|有没有|能不能|上次|之前|以前|请问|知道|告诉|一下|了吗|呢吗|好吗|可以|你还记|还记得|记得我)$/;

export function termWeight(term) {
  return CUE_TERM_RE.test(term) ? 0.15 : 1.0;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function appendArchiveMsg(db, {
  chatKey, ts = Date.now(), isSelf = 0, uid = null, senderName = '', text = '',
  salience = 0, moodTier = null, protectedFlag = 0, overflowDir = null, createdAt = Date.now(),
}) {
  const full = String(text ?? '').trim();
  if (!full) return null;
  const truncated = full.length > MAX_TEXT_LEN ? 1 : 0;
  const stored = truncated ? full.slice(0, MAX_TEXT_LEN) : full;
  const textShort = stored.replace(/\s+/g, ' ').slice(0, SHORT_TEXT_LEN);
  const hash = sha256(full);

  const r = db.prepare(`
    INSERT INTO archive_msg(
      chat_key, ts, is_self, uid, sender_name, text, text_short, text_hash,
      truncated, salience, mood_tier, protected, exclude_extract, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    String(chatKey),
    Number(ts) || createdAt,
    isSelf ? 1 : 0,
    uid ? String(uid) : null,
    String(senderName || '').slice(0, 64),
    stored,
    textShort,
    hash,
    truncated,
    Math.max(0, Math.min(10, Number(salience) || 0)),
    moodTier ? String(moodTier) : null,
    protectedFlag ? 1 : 0,
    createdAt,
  );
  const id = Number(r.lastInsertRowid);
  if (truncated && overflowDir) {
    try {
      const dir = path.join(overflowDir, 'overflow');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.txt`), full, 'utf8');
    } catch { /* overflow 失败不阻断主消息归档 */ }
  }
  return id;
}

/** 标记原文受保护（锚点/边界/纠正证据）。 */
export function protectMsg(db, msgId) {
  return db.prepare('UPDATE archive_msg SET protected = 1 WHERE id = ?').run(Number(msgId)).changes > 0;
}

/** 定位 quote 在 archive_msg.text 中的逐字字符区间 [start, end)。 */
export function locateQuoteSpan(db, msgId, quote) {
  const q = String(quote || '');
  if (!q) return null;
  const row = db.prepare('SELECT id, chat_key, ts, text, uid, exclude_extract FROM archive_msg WHERE id = ?').get(Number(msgId));
  if (!row) return null;
  const idx = row.text.indexOf(q);
  if (idx === -1) return null;
  return {
    msgId: Number(row.id),
    chatKey: row.chat_key,
    ts: Number(row.ts),
    uid: row.uid,
    excludeExtract: Number(row.exclude_extract) === 1,
    spanStart: idx,
    spanEnd: idx + q.length,
    quote: q,
  };
}

function toGrams(str, n) {
  const out = [];
  for (let i = 0; i + n <= str.length; i += 1) out.push(str.slice(i, i + n));
  return out;
}

function escapeLike(t) {
  return String(t).replace(/[\\%_]/g, '\\$&');
}

/**
 * 中文友好的检索词切分：
 *   - 连续汉字段拆成重叠 3-gram（走 FTS5 trigram）+ 重叠 2-gram（走 LIKE 与词法打分）；
 *   - 英文/数字整词 ≥3 进 FTS，=2 进 LIKE；
 *   - 实义词排在回忆虚词前面，防止长句截断丢掉关键实词。
 */
export function extractSearchTerms(query) {
  const raw = String(query || '').trim();
  if (!raw) return { ftsTerms: [], likeTerms: [] };

  const fts = [];
  const likes = [];

  for (const m of raw.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0];
    if (run.length >= 3) {
      fts.push(...toGrams(run, 3));
      likes.push(...toGrams(run, 2));
    } else if (run.length === 2) {
      likes.push(run);
    }
  }

  for (const m of raw.matchAll(/[a-zA-Z0-9_]{2,}/g)) {
    const word = m[0].toLowerCase();
    if (word.length >= 3) fts.push(word);
    else likes.push(word);
  }

  const byWeight = (a, b) => termWeight(b) - termWeight(a);
  const ftsTerms = [...new Set(fts)].sort(byWeight).slice(0, 16);
  const likeTerms = [...new Set(likes)].sort(byWeight).slice(0, 24);
  if (ftsTerms.length === 0 && likeTerms.length === 0) {
    const chars = [...new Set((raw.match(/[\p{Script=Han}a-zA-Z0-9]/gu) || []).map((c) => c.toLowerCase()))];
    likeTerms.push(...chars.slice(0, 8));
  }
  return { ftsTerms, likeTerms };
}

function buildChatSqlScope({ scope = null, chatKeys = null }, col = 'chat_key') {
  if (scope?.kind === 'owner_private' && scope.chatKey) {
    // 主人私聊：只允许搜本人私聊与群聊，严禁检索其他成员私聊（信托隔离）。
    return { sql: `(${col} = ? OR ${col} LIKE 'group:%')`, params: [String(scope.chatKey)] };
  }
  if (scope?.chatKey) {
    return { sql: `${col} = ?`, params: [String(scope.chatKey)] };
  }
  if (Array.isArray(chatKeys)) {
    if (chatKeys.length === 0) return { sql: '0 = 1', params: [] };
    return { sql: `${col} IN (${chatKeys.map(() => '?').join(',')})`, params: chatKeys.map(String) };
  }
  return { sql: '1 = 1', params: [] };
}

function runArchiveSearchPass(db, {
  sqlScope, ftsTerms, likeTerms, hasStandaloneTwoChar, cap, excludeId = null, boost = 1.0, hits,
}) {
  const strongFtsIds = new Set();

  if (ftsTerms.length > 0) {
    const ftsStmt = db.prepare(`
      SELECT m.id, m.chat_key, m.ts, m.is_self, m.uid, m.sender_name, m.text_short, m.salience, m.protected,
             bm25(archive_fts) AS rank
      FROM archive_fts
      JOIN archive_msg m ON m.id = archive_fts.rowid
      WHERE archive_fts MATCH ? AND ${sqlScope.ftsSql}
      ORDER BY rank ASC, m.ts DESC
      LIMIT ?
    `);
    for (const term of ftsTerms) {
      const safe = `"${term.replace(/"/g, '""')}"`;
      const w = termWeight(term);
      try {
        const rows = ftsStmt.all(safe, ...sqlScope.params, cap * 3);
        for (const r of rows) {
          if (excludeId && Number(r.id) === Number(excludeId)) continue;
          const bm = Math.max(0, -Number(r.rank || 0));
          const termScore = w * (1 + bm / (1 + bm)) * boost;
          if (w >= 1) strongFtsIds.add(r.id);
          const prev = hits.get(r.id);
          if (prev) prev.score += termScore;
          else hits.set(r.id, { ...r, score: termScore });
        }
      } catch { /* trigram 语法异常则交由下方 LIKE 兜底 */ }
    }
  }

  if (likeTerms.length > 0 && (strongFtsIds.size < cap || hasStandaloneTwoChar)) {
    const contentLikes = likeTerms.filter((t) => termWeight(t) >= 1);
    const activeLikes = contentLikes.length > 0 ? contentLikes : likeTerms;
    const scoreParts = activeLikes.map(() => "(CASE WHEN text LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)");
    const orParts = activeLikes.map(() => "text LIKE ? ESCAPE '\\'");
    const likeParams = activeLikes.map((t) => `%${escapeLike(t)}%`);

    const rows = db.prepare(`
      SELECT id, chat_key, ts, is_self, uid, sender_name, text_short, salience, protected,
             (${scoreParts.join(' + ')}) AS hit_count
      FROM archive_msg
      WHERE ${sqlScope.likeSql} AND (${orParts.join(' OR ')})
      ORDER BY hit_count DESC, ts DESC
      LIMIT ?
    `).all(...likeParams, ...sqlScope.params, ...likeParams, cap * 3);

    for (const r of rows) {
      if (excludeId && Number(r.id) === Number(excludeId)) continue;
      const add = Number(r.hit_count || 1) * 0.75 * boost;
      const prev = hits.get(r.id);
      if (prev) prev.score += add;
      else hits.set(r.id, { ...r, score: add });
    }
  }
}

/** 按权限作用域在 SQL 层先过滤再检索归档原文（主人私聊默认私聊优先，防群聊噪声淹没）。 */
export function searchArchiveMsgs(db, { query, scope = null, chatKeys = null, limit = 20, excludeId = null } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const { ftsTerms, likeTerms } = extractSearchTerms(q);
  if (!ftsTerms.length && !likeTerms.length) return [];

  const hits = new Map();
  const hasStandaloneTwoChar = /(?:^|[^\p{Script=Han}])\p{Script=Han}{2}(?:$|[^\p{Script=Han}])|(?:^|[^a-zA-Z0-9_])[a-zA-Z0-9_]{1,2}(?:$|[^a-zA-Z0-9_])/u.test(q);

  if (scope?.kind === 'owner_private' && scope.chatKey && !Array.isArray(chatKeys)) {
    const ownerKey = String(scope.chatKey);
    // 私聊独立配额 + 1.8x 权重，确保 18 万条群聊原话不会挤掉主人私聊原话
    runArchiveSearchPass(db, {
      sqlScope: { ftsSql: 'm.chat_key = ?', likeSql: 'chat_key = ?', params: [ownerKey] },
      ftsTerms, likeTerms, hasStandaloneTwoChar, cap, excludeId, boost: 1.8, hits,
    });
    runArchiveSearchPass(db, {
      sqlScope: { ftsSql: "m.chat_key LIKE 'group:%'", likeSql: "chat_key LIKE 'group:%'", params: [] },
      ftsTerms, likeTerms, hasStandaloneTwoChar, cap, excludeId, boost: 1.0, hits,
    });
  } else {
    const ftsScope = buildChatSqlScope({ scope, chatKeys }, 'm.chat_key');
    const likeScope = buildChatSqlScope({ scope, chatKeys }, 'chat_key');
    runArchiveSearchPass(db, {
      sqlScope: { ftsSql: ftsScope.sql, likeSql: likeScope.sql, params: ftsScope.params },
      ftsTerms, likeTerms, hasStandaloneTwoChar, cap, excludeId, boost: 1.0, hits,
    });
  }

  return [...hits.values()]
    .sort((a, b) => b.score - a.score || b.ts - a.ts)
    .slice(0, cap);
}

/**
 * 群聊原话冷热归档：仅处理超过 retainDays 天的普通群聊原话（排除受保护锚点与已被证据引用的消息），
 * 私聊全文永久不动。删除热库前先原子写入 gzip JSONL 冷归档，确保零数据丢失。
 */
export function pruneGroupArchive(db, {
  retainDays = 90,
  archiveDir = '',
  dryRun = false,
  now = Date.now(),
  batchLimit = 20_000,
} = {}) {
  const days = Math.floor(Number(retainDays));
  if (!Number.isFinite(days) || days <= 0) {
    return { ok: true, dryRun: Boolean(dryRun), retainDays: 0, matched: 0, archived: 0, deleted: 0, file: null, skipped: 'disabled' };
  }
  const cutoffTs = now - days * 86_400_000;
  const cap = Math.max(1, Math.min(50_000, Number(batchLimit) || 20_000));
  const rows = db.prepare(`
    SELECT id, chat_key, ts, is_self, uid, sender_name, text, truncated, salience, mood_tier, created_at
    FROM archive_msg
    WHERE chat_key LIKE 'group:%'
      AND ts < ?
      AND protected = 0
      AND NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.msg_id = archive_msg.id)
    ORDER BY ts ASC
    LIMIT ?
  `).all(cutoffTs, cap);

  if (dryRun || rows.length === 0) {
    return { ok: true, dryRun: Boolean(dryRun), retainDays: days, cutoffTs, matched: rows.length, archived: 0, deleted: 0, file: null };
  }
  const outBase = String(archiveDir || '').trim();
  if (!outBase) {
    throw new Error('pruneGroupArchive requires archiveDir when dryRun is false');
  }

  fs.mkdirSync(outBase, { recursive: true });
  const dayStr = new Date(now).toISOString().slice(0, 10);
  const outFile = path.join(outBase, `group-archive-${dayStr}-${now}.jsonl.gz`);
  const tmpFile = `${outFile}.tmp`;
  const payload = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  fs.writeFileSync(tmpFile, zlib.gzipSync(Buffer.from(payload, 'utf8')));
  fs.renameSync(tmpFile, outFile);

  let deleted = 0;
  inTx(db, () => {
    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const ids = rows.slice(i, i + chunkSize).map((r) => Number(r.id));
      const placeholders = ids.map(() => '?').join(',');
      const res = db.prepare(`DELETE FROM archive_msg WHERE id IN (${placeholders})`).run(...ids);
      deleted += Number(res.changes || 0);
    }
  });

  return { ok: true, dryRun: false, retainDays: days, cutoffTs, matched: rows.length, archived: rows.length, deleted, file: outFile };
}

/** 维护实体触点与计数（零模型）。 */
export function touchEntity(db, { id, kind = 'person', ref, name = '', isOwner = 0, now = Date.now() }) {
  const existing = db.prepare('SELECT id, name, aliases, interaction_count FROM entity WHERE id = ?').get(id);
  if (!existing) {
    db.prepare(`
      INSERT INTO entity(id, kind, ref, name, aliases, is_owner, first_seen_at, last_seen_at, interaction_count, meta)
      VALUES (?, ?, ?, ?, '[]', ?, ?, ?, 1, '{}')
    `).run(id, kind, String(ref || id), String(name || ''), isOwner ? 1 : 0, now, now);
    return;
  }
  let parsed = [];
  try {
    const rawAliases = JSON.parse(existing.aliases || '[]');
    if (Array.isArray(rawAliases)) parsed = rawAliases.map(String).filter(Boolean);
  } catch { parsed = []; }
  const aliases = new Set(parsed);
  const cleanName = String(name || '').trim();
  if (cleanName && existing.name && cleanName !== existing.name) {
    aliases.add(existing.name);
  }
  if (cleanName) aliases.delete(cleanName);
  db.prepare(`
    UPDATE entity
    SET name = COALESCE(NULLIF(?, ''), name),
        aliases = ?,
        is_owner = CASE WHEN ? = 1 THEN 1 ELSE is_owner END,
        last_seen_at = ?,
        interaction_count = interaction_count + 1
    WHERE id = ?
  `).run(cleanName, JSON.stringify([...aliases].slice(-10)), isOwner ? 1 : 0, now, id);
}

/** 增加/创建关系边。 */
export function bumpEdge(db, src, dst, kind = 'co_occur', delta = 1.0, now = Date.now()) {
  if (!src || !dst || src === dst) return;
  db.prepare(`
    INSERT INTO memory_edge(src, dst, kind, weight, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(src, dst, kind) DO UPDATE SET
      weight = MIN(100.0, weight + excluded.weight),
      updated_at = excluded.updated_at
  `).run(String(src), String(dst), kind, Number(delta) || 1.0, now);
}

/** 从种子节点沿 memory_edge 做 2 跳扩散。 */
export function spreadEdges(db, seeds = [], { limit = 20 } = {}) {
  const seedSet = new Set((seeds || []).filter(Boolean));
  const scores = new Map();
  const hop1 = new Set();
  const q = db.prepare('SELECT dst, weight FROM memory_edge WHERE src = ? ORDER BY weight DESC LIMIT 12');
  const qRev = db.prepare('SELECT src AS dst, weight FROM memory_edge WHERE dst = ? ORDER BY weight DESC LIMIT 12');

  for (const s of seedSet) {
    for (const row of [...q.all(s), ...qRev.all(s)]) {
      if (seedSet.has(row.dst)) continue;
      scores.set(row.dst, (scores.get(row.dst) || 0) + Number(row.weight || 1));
      hop1.add(row.dst);
    }
  }
  for (const n of hop1) {
    for (const row of [...q.all(n), ...qRev.all(n)]) {
      if (seedSet.has(row.dst)) continue;
      scores.set(row.dst, (scores.get(row.dst) || 0) + Number(row.weight || 1) * 0.45);
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, score]) => ({ id, score }));
}
