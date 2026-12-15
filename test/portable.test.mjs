import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { openMemoryDb } from '../lib/db.js';
import { appendArchiveMsg } from '../lib/archive.js';
import { migrateFromV06, exportBundle, importBundle } from '../lib/portable.js';
import { forgetMemory, upsertMemory } from '../lib/repo.js';
import { buildAccessContext } from '../lib/privacy.js';
import { queryMemories } from '../lib/recall.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ltm-port-'));
let db = null;
let db2 = null;

try {
  // 构造模拟 v0.6 旧目录（含普通消息、90天压缩仅剩 keywords 消息、qq: 前缀边、source='private' 印象与 scope='public' 教训）
  const v06Dir = path.join(root, 'v06');
  fs.mkdirSync(v06Dir, { recursive: true });
  const oldDb = new DatabaseSync(path.join(v06Dir, 'archive.db'));
  oldDb.exec(`
    CREATE TABLE msg (id INTEGER PRIMARY KEY, key TEXT, t INTEGER, self INTEGER, sender TEXT, text TEXT, keywords TEXT, compacted INTEGER, salience INTEGER, pinned INTEGER, mood_tier TEXT, uid TEXT);
    INSERT INTO msg VALUES (1, 'group:123', 1700000000000, 0, '阿杰', '晚上吃火锅', NULL, 0, 2, 1, NULL, '22222');
    INSERT INTO msg VALUES (2, 'private:10001', 1700000005000, 0, '主人', '今天聊了心事', NULL, 0, 3, 0, NULL, '10001');
    INSERT INTO msg VALUES (3, 'group:123', 1690000000000, 0, '阿杰', '', '露营 烧烤', 1, 1, 0, NULL, '22222');
    CREATE TABLE mem_edge (src TEXT, dst TEXT, kind TEXT, weight REAL, updated_at INTEGER);
    INSERT INTO mem_edge VALUES ('qq:22222', 'qq:33333', 'co_occur', 3.0, 1700000000000);
  `);
  oldDb.close();
  fs.writeFileSync(path.join(v06Dir, 'whale-memory.json'), JSON.stringify({
    impressions: {
      'qq:22222': { uid: '22222', name: '阿杰', traits: ['爱吃火锅，性格非常开朗直爽很讲义气'], source: 'group', coreFlag: true },
      'qq:33333': { uid: '33333', name: '小李', traits: ['最近失恋了'], source: 'private' },
    },
    lessons: [{ text: '群里吵架不站队', key: 'private:10001', scope: 'public' }],
    diary: { '2026-12-14': { key: 'private:10001', text: '今天很开心' } },
  }), 'utf8');

  ({ db } = openMemoryDb(path.join(root, 'v2a')));
  // 先写入一条新消息占据 id=1，验证迁移不会因主键冲突吞掉旧消息
  appendArchiveMsg(db, { chatKey: 'group:999', uid: '888', text: '新库预先存在的消息' });

  const rep = migrateFromV06(db, v06Dir, { ownerQq: '10001' });
  assert.equal(rep.archiveMsgs, 3);
  assert.equal(rep.edges, 1);
  assert.equal(rep.impressions, 2);
  assert.equal(rep.lessons, 1);
  assert.equal(rep.diaries, 1);

  // 验证边前缀已从 qq: 规范化为 person:
  const edge = db.prepare('SELECT src, dst FROM memory_edge LIMIT 1').get();
  assert.equal(edge.src, 'person:22222');
  assert.equal(edge.dst, 'person:33333');

  // 验证 source='private' 的旧印象不会在群聊泄漏；而 source='group' 的长印象与 scope='public' 的教训在任意群可见
  const grpCtx = buildAccessContext({ chatKey: 'group:456', sender: { qq: '22222', isMaster: false } });
  const ownerCtx = buildAccessContext({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } });
  assert.equal(queryMemories(db, grpCtx, { q: '最近失恋' }).items.length, 0);
  assert.equal(queryMemories(db, ownerCtx, { q: '最近失恋' }).items.length, 1);
  assert.equal(queryMemories(db, grpCtx, { q: '爱吃火锅' }).items[0].form, 'allow');
  assert.equal(queryMemories(db, grpCtx, { q: '吵架不站队' }).items[0].form, 'allow');

  // 完整导出并导入到全新库（含原文、日记、边、记忆）
  const bundleDir = path.join(root, 'bundle');
  const manifest = exportBundle(db, bundleDir);
  assert.ok(manifest.canonical_sha256);
  assert.equal(manifest.counts.archive_msg, 4);
  assert.equal(manifest.counts.diary, 1);

  ({ db: db2 } = openMemoryDb(path.join(root, 'v2b')));
  const dry = importBundle(db2, bundleDir, { dryRun: true });
  assert.equal(dry.added, 3);
  assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM memory_item').get().c, 0);

  const imp1 = importBundle(db2, bundleDir, { dryRun: false });
  assert.equal(imp1.added, 3);
  assert.equal(imp1.archiveMsgs, 4);
  assert.equal(imp1.diaries, 1);

  // 幂等二次导入
  const imp2 = importBundle(db2, bundleDir, { dryRun: false });
  assert.equal(imp2.added, 0);
  assert.equal(imp2.skipped, 3);

  // 本地删除后重导旧包 -> 墓碑拦截不复活
  const oneId = db2.prepare('SELECT id FROM memory_item LIMIT 1').get().id;
  forgetMemory(db2, oneId);
  const imp3 = importBundle(db2, bundleDir, { dryRun: false });
  assert.equal(imp3.skippedTombstone, 1);

  // redacted 导出脱敏（不含 evolving 日记模型、不漏 tombstone origin_key）与版本升级合并
  db.prepare("INSERT INTO self_model(id, layer, kind, statement, status, created_at, updated_at, version) VALUES ('s-evo', 'evolving', 'growth', '私密日记摘要', 'active', 1, 1, 1)").run();
  const redDir = path.join(root, 'redacted');
  exportBundle(db, redDir, { redacted: true });
  const redNdjson = fs.readFileSync(path.join(redDir, 'canonical.ndjson'), 'utf8');
  assert.ok(!redNdjson.includes('私密日记摘要'));
  assert.ok(!redNdjson.includes('group:123'));

  // 同内容删除不影响其他会话创建（作用域墓碑）
  const privCtx = buildAccessContext({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } });
  const gItem = db2.prepare("SELECT id, content FROM memory_item WHERE status = 'active' AND domain = 'group' LIMIT 1").get();
  assert.ok(gItem);
  forgetMemory(db2, gItem.id);
  const sameInPriv = upsertMemory(db2, {
    kind: 'fact', domain: 'private', originKey: 'private:10001', content: gItem.content,
    isMasterSender: true, status: 'active',
  }, { allowWithoutEvidence: true });
  assert.equal(sameInPriv.suppressed, undefined);
  assert.ok(privCtx);

  console.log('  ✓ v0.6 collision-free migration, private impression isolation, edge normalization & full export/import passed');
} finally {
  try { db?.close(); } catch {}
  try { db2?.close(); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
