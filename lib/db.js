// lib/db.js —— SQLite 单一事实源（v2）：惰性加载 node:sqlite、建表、进程存活感知排他锁、一致备份。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

let DatabaseSync = null;
try { ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite')); } catch { DatabaseSync = null; }

export const SCHEMA_VERSION = 2;
export const POLICY_VERSION = 'p1';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── 原文事件日志（默认永久保留，不截断 300 字）────────────────────────
CREATE TABLE IF NOT EXISTS archive_msg (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_key        TEXT    NOT NULL,
  ts              INTEGER NOT NULL,
  is_self         INTEGER NOT NULL DEFAULT 0,
  uid             TEXT,
  sender_name     TEXT,
  text            TEXT    NOT NULL,
  text_short      TEXT    NOT NULL,
  text_hash       TEXT    NOT NULL,
  truncated       INTEGER NOT NULL DEFAULT 0,
  salience        INTEGER NOT NULL DEFAULT 0,
  mood_tier       TEXT,
  protected       INTEGER NOT NULL DEFAULT 0,
  exclude_extract INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_chat_ts ON archive_msg(chat_key, ts DESC);
CREATE INDEX IF NOT EXISTS idx_msg_uid_ts  ON archive_msg(uid, ts DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  text_short, content='archive_msg', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS archive_ai AFTER INSERT ON archive_msg BEGIN
  INSERT INTO archive_fts(rowid, text_short) VALUES (new.id, new.text_short);
END;
CREATE TRIGGER IF NOT EXISTS archive_ad AFTER DELETE ON archive_msg BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, text_short) VALUES('delete', old.id, old.text_short);
END;
CREATE TRIGGER IF NOT EXISTS archive_au AFTER UPDATE OF text_short ON archive_msg BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, text_short) VALUES('delete', old.id, old.text_short);
  INSERT INTO archive_fts(rowid, text_short) VALUES (new.id, new.text_short);
END;

-- ── 语义记忆（统一池：private / group / self）──────────────────────────
CREATE TABLE IF NOT EXISTS memory_item (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN
                     ('fact','preference','boundary','commitment','impression','lesson','relationship','topic','thought')),
  domain           TEXT NOT NULL CHECK (domain IN ('private','group','self')),
  origin_key       TEXT NOT NULL,
  subject_key      TEXT NOT NULL,
  subject_id       TEXT,
  predicate        TEXT,
  value_norm       TEXT,
  content          TEXT NOT NULL,
  quote            TEXT,
  reflection       TEXT,
  meta             TEXT NOT NULL DEFAULT '{}',
  confidentiality  INTEGER NOT NULL DEFAULT 2 CHECK (confidentiality BETWEEN 0 AND 3),
  secret_tags      TEXT NOT NULL DEFAULT '[]',
  entrusted        INTEGER NOT NULL DEFAULT 0,
  importance       INTEGER NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 5),
  confidence       REAL    NOT NULL DEFAULT 0.5 CHECK (confidence BETWEEN 0 AND 1),
  salience         INTEGER NOT NULL DEFAULT 0 CHECK (salience BETWEEN 0 AND 10),
  anchor           INTEGER NOT NULL DEFAULT 0,
  pinned           INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'provisional'
                     CHECK (status IN ('provisional','active','disputed','superseded','expired','deleted')),
  legacy           INTEGER NOT NULL DEFAULT 0,
  evidence_missing INTEGER NOT NULL DEFAULT 0,
  supersedes_id    TEXT,
  dedupe_hash      TEXT NOT NULL,
  attr_key         TEXT,
  derived_from     TEXT NOT NULL DEFAULT '[]',
  valid_from       INTEGER,
  valid_to         INTEGER,
  superseded_at    INTEGER,
  last_used_at     INTEGER,
  use_count        INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_item_domain_status ON memory_item(domain, status);
CREATE INDEX IF NOT EXISTS idx_item_origin        ON memory_item(origin_key, status);
CREATE INDEX IF NOT EXISTS idx_item_subject       ON memory_item(subject_key, status);
CREATE INDEX IF NOT EXISTS idx_item_attr          ON memory_item(attr_key, status);
CREATE INDEX IF NOT EXISTS idx_item_anchor        ON memory_item(anchor, status);
CREATE INDEX IF NOT EXISTS idx_item_kind_status   ON memory_item(kind, status, origin_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_item_dedupe_active
  ON memory_item(domain, origin_key, dedupe_hash)
  WHERE status NOT IN ('deleted','superseded');

-- ── 证据与版本 ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory_evidence (
  memory_id  TEXT    NOT NULL REFERENCES memory_item(id) ON DELETE CASCADE,
  msg_id     INTEGER NOT NULL REFERENCES archive_msg(id) ON DELETE RESTRICT,
  quote      TEXT    NOT NULL,
  span_start INTEGER,
  span_end   INTEGER,
  chat_key   TEXT,
  ts         INTEGER,
  PRIMARY KEY (memory_id, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_msg ON memory_evidence(msg_id);

CREATE TABLE IF NOT EXISTS memory_revision (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT    NOT NULL,
  version   INTEGER NOT NULL,
  changed   TEXT    NOT NULL,
  actor     TEXT    NOT NULL,
  reason    TEXT,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rev_memory ON memory_revision(memory_id, at DESC);

-- ── 自我模型与叙事 ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS self_model (
  id           TEXT PRIMARY KEY,
  layer        TEXT NOT NULL CHECK (layer IN ('invariant','stable','evolving')),
  kind         TEXT NOT NULL CHECK (kind IN ('identity','value','boundary','trait','preference','growth','relationship')),
  statement    TEXT NOT NULL,
  reflection   TEXT,
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  status       TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','retired','rejected')),
  approved_by  TEXT,
  approved_at  INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS self_narrative (
  version         INTEGER PRIMARY KEY AUTOINCREMENT,
  private_text    TEXT NOT NULL,
  group_text      TEXT NOT NULL,
  expression_json TEXT NOT NULL DEFAULT '{}',
  built_from      TEXT NOT NULL DEFAULT '[]',
  model_id        TEXT,
  created_at      INTEGER NOT NULL
);

-- ── 日记 ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS diary (
  date       TEXT PRIMARY KEY,
  chat_key   TEXT NOT NULL DEFAULT '',
  topics     TEXT NOT NULL DEFAULT '',
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ── 实体与关系图 ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS entity (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('person','group','bot')),
  ref               TEXT NOT NULL UNIQUE,
  name              TEXT,
  aliases           TEXT NOT NULL DEFAULT '[]',
  is_owner          INTEGER NOT NULL DEFAULT 0,
  first_seen_at     INTEGER,
  last_seen_at      INTEGER,
  interaction_count INTEGER NOT NULL DEFAULT 0,
  meta              TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS memory_edge (
  src        TEXT    NOT NULL,
  dst        TEXT    NOT NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('co_occur','relates','belongs','alias','derived')),
  weight     REAL    NOT NULL DEFAULT 1.0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, kind)
);
CREATE INDEX IF NOT EXISTS idx_edge_src ON memory_edge(src, weight DESC);
CREATE INDEX IF NOT EXISTS idx_edge_dst ON memory_edge(dst, weight DESC);

-- ── 墓碑与审计 ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tombstone (
  id             TEXT PRIMARY KEY,
  domain         TEXT,
  origin_key     TEXT,
  content_hash   TEXT NOT NULL,
  dedupe_hash    TEXT,
  attr_key       TEXT,
  source_msg_ids TEXT NOT NULL DEFAULT '[]',
  deleted_at     INTEGER NOT NULL,
  deleted_by     TEXT NOT NULL,
  reason         TEXT
);
CREATE INDEX IF NOT EXISTS idx_tomb_dedupe ON tombstone(dedupe_hash);
CREATE INDEX IF NOT EXISTS idx_tomb_hash   ON tombstone(content_hash);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor       TEXT    NOT NULL,
  context     TEXT    NOT NULL,
  action      TEXT    NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  rule        TEXT,
  result      TEXT,
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts     ON audit_log(ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, ts DESC);
`;

export function hasSqlite() {
  return Boolean(DatabaseSync);
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 原子排他文件锁（wx），同时检查持锁 PID 存活与心跳超时，崩溃秒重启可立即接管。 */
export function acquireWriterLock(dataDir, { staleMs = 30_000 } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'instance.lock');
  const writeInfo = () => JSON.stringify({ pid: process.pid, startedAt: Date.now(), heartbeatAt: Date.now() });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try { fs.writeFileSync(fd, writeInfo(), 'utf8'); } finally { fs.closeSync(fd); }
  };

  try {
    tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const age = Date.now() - Number(raw?.heartbeatAt || raw?.startedAt || 0);
      stale = !isPidAlive(raw?.pid) || age > staleMs;
    } catch {
      stale = true;
    }
    if (!stale) {
      return { acquired: false, lockPath, release() {}, renew() {} };
    }
    try { fs.unlinkSync(lockPath); } catch { /* another process raced */ }
    try { tryCreate(); } catch { return { acquired: false, lockPath, release() {}, renew() {} }; }
  }

  let released = false;
  const renew = () => {
    if (released) return;
    const tmp = `${lockPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, writeInfo(), 'utf8');
      fs.renameSync(tmp, lockPath);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  };
  const release = () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (Number(cur?.pid) === process.pid) fs.unlinkSync(lockPath);
    } catch { /* ignore */ }
  };
  return { acquired: true, lockPath, release, renew };
}

export function openMemoryDb(dataDir, { readOnly = false } = {}) {
  if (!DatabaseSync) {
    throw new Error('当前 Node 不支持 node:sqlite（需 ≥22.5）');
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'memory.db');
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);

  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  if (!readOnly) {
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
    } catch { /* 拿不到独占锁时沿用原模式 */ }
    db.exec(SCHEMA_SQL);
    const verRow = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    if (!verRow) {
      const put = db.prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)');
      put.run('schema_version', String(SCHEMA_VERSION));
      put.run('min_reader_version', String(SCHEMA_VERSION));
      put.run('policy_version', POLICY_VERSION);
    } else if (Number(verRow.value) > SCHEMA_VERSION) {
      db.close();
      const err = new Error(`ERR_SCHEMA_NEWER: db schema ${verRow.value} > supported ${SCHEMA_VERSION}`);
      err.code = 'ERR_SCHEMA_NEWER';
      throw err;
    }
  } else {
    let ver = 0;
    try {
      const minRow = db.prepare("SELECT value FROM schema_meta WHERE key = 'min_reader_version'").get();
      const verRow = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
      ver = Number(minRow?.value || verRow?.value || 0);
    } catch { /* empty/legacy db without schema_meta */ }
    if (ver > SCHEMA_VERSION) {
      db.close();
      const err = new Error(`ERR_SCHEMA_NEWER: db schema ${ver} > supported ${SCHEMA_VERSION}`);
      err.code = 'ERR_SCHEMA_NEWER';
      throw err;
    }
  }
  return { db, dbPath, readOnly };
}

export function setOwnerQq(db, qq) {
  const clean = String(qq || '').trim();
  if (!clean) return;
  try {
    db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('owner_qq', ?)").run(clean);
  } catch { /* readOnly db ignores */ }
}

export function getOwnerQq(db) {
  try {
    return db.prepare("SELECT value FROM schema_meta WHERE key = 'owner_qq'").get()?.value || '';
  } catch {
    return '';
  }
}

const txDepth = new WeakMap();

/** 在同一事务内执行同步回调，支持嵌套 SAVEPOINT，异常自动回滚。 */
export function inTx(db, fn, mode = 'IMMEDIATE') {
  const depth = txDepth.get(db) || 0;
  if (depth === 0) {
    db.exec(`BEGIN ${mode}`);
    txDepth.set(db, 1);
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      txDepth.delete(db);
    }
  }
  const sp = `sp_${depth}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepth.set(db, depth + 1);
  try {
    const out = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return out;
  } catch (err) {
    try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); db.exec(`RELEASE SAVEPOINT ${sp}`); } catch { /* ignore */ }
    throw err;
  } finally {
    txDepth.set(db, depth);
  }
}

/** 使用 SQLite VACUUM INTO 生成一致性快照备份。 */
export function backupDb(db, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
  const escaped = destPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return destPath;
}

/** 按天数轮转备份目录。 */
export function rotateBackups(backupDir, keepDays = 7, now = Date.now()) {
  if (!fs.existsSync(backupDir)) return 0;
  const cutoff = now - keepDays * 86_400_000;
  let removed = 0;
  for (const name of fs.readdirSync(backupDir)) {
    if (!name.endsWith('.db')) continue;
    const fp = path.join(backupDir, name);
    try {
      const st = fs.statSync(fp);
      if (st.mtimeMs < cutoff) { fs.unlinkSync(fp); removed += 1; }
    } catch { /* ignore */ }
  }
  return removed;
}

/** 从另一个只读 SQLite 路径安全打开旧 archive.db。 */
export function openExternalSqliteReadOnly(filePath) {
  if (!DatabaseSync) throw new Error('当前 Node 不支持 node:sqlite（需 ≥22.5）');
  return new DatabaseSync(filePath, { readOnly: true });
}
