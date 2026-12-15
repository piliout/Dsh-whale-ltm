import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMemoryDb, acquireWriterLock } from '../lib/db.js';
import { appendArchiveMsg, MAX_TEXT_LEN } from '../lib/archive.js';
import {
  upsertMemory, correctMemory, forgetMemory, purgeMemory,
  upsertSelfModel, rebuildSelfNarrative, enforceKindCap,
} from '../lib/repo.js';
import { processInboundDeterministic, detectSignals } from '../lib/funnel.js';
import { buildAccessContext } from '../lib/privacy.js';
import { queryMemories } from '../lib/recall.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltm-repo-'));
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltm-lock-'));
let db = null;
try {
  // 0. 崩溃秒重启写锁接管（死 PID 立即接管；活 PID 互斥）
  fs.writeFileSync(path.join(lockDir, 'instance.lock'), JSON.stringify({
    pid: 99999999, startedAt: Date.now(), heartbeatAt: Date.now(),
  }));
  const taken = acquireWriterLock(lockDir);
  assert.equal(taken.acquired, true);
  const contended = acquireWriterLock(lockDir);
  assert.equal(contended.acquired, false);
  taken.release();

  ({ db } = openMemoryDb(dir));

  // 1. 证据链强制（I1）与逐字 quote 校验
  assert.throws(() => upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:1', content: '无证据测试',
  }), /I1_MISSING_EVIDENCE/);

  const m1 = appendArchiveMsg(db, { chatKey: 'private:1', uid: '1', senderName: '主人', text: '记住我喜欢喝热干面' });
  assert.throws(() => upsertMemory(db, {
    kind: 'preference', domain: 'private', originKey: 'private:1', content: '喜欢热干面',
    evidence: [{ msgId: m1, quote: '不存在的句子' }],
  }), /I1_BAD_EVIDENCE/);

  // 2. 确定性锚点通道 + 日常寒暄防误判
  assert.equal(detectSignals('我记着呢').isAnchor, false);
  assert.equal(detectSignals('别忘了吃饭').isAnchor, false);
  const det = processInboundDeterministic(db, {
    msgId: m1, chatKey: 'private:1', text: '记住我喜欢喝热干面',
    sender: { qq: '1', isMaster: true },
  });
  assert.equal(det.anchored, true);
  assert.ok(det.memoryId);
  assert.equal(db.prepare('SELECT protected FROM archive_msg WHERE id = ?').get(m1).protected, 1);

  // 3. 不同会话说同一句话不能撞唯一索引
  const m2 = appendArchiveMsg(db, { chatKey: 'group:100', uid: '2', senderName: '群友', text: '喜欢喝热干面' });
  const r2 = upsertMemory(db, {
    kind: 'fact', domain: 'group', originKey: 'group:100', subjectKey: 'owner',
    content: '记住我喜欢喝热干面', evidence: [{ msgId: m2, quote: '喜欢喝热干面' }],
    anchor: 1, status: 'active',
  });
  assert.notEqual(r2.id, det.memoryId);

  // 4. 主人私聊记忆被纠正后不会误变信托，主人自己依然可见
  const ownerCtx = buildAccessContext({ chatKey: 'private:1', sender: { qq: '1', isMaster: true } });
  const mCity = appendArchiveMsg(db, { chatKey: 'private:1', uid: '1', text: '我住在武汉' });
  const rCity = upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:1', content: '主人住在武汉',
    evidence: [{ msgId: mCity, quote: '我住在武汉' }], isMasterSender: true, status: 'active',
  });
  const corrOwner = correctMemory(db, rCity.id, { content: '主人搬到了长沙' });
  assert.equal(db.prepare('SELECT entrusted FROM memory_item WHERE id = ?').get(corrOwner.newId).entrusted, 0);
  assert.equal(queryMemories(db, ownerCtx, { q: '搬到了长沙' }).items.length, 1);

  // 4.5 群公开印象纠正保留 L0 与 subject_id；被拦截时事务回滚保留旧条目
  const pubImp = upsertMemory(db, {
    kind: 'impression', domain: 'group', originKey: 'group:100', subjectKey: 'person:2', subjectId: '2',
    content: '爱吃重庆火锅', publicShared: true, status: 'active',
  }, { allowWithoutEvidence: true });
  const corrImp = correctMemory(db, pubImp.id, { content: '改吃清汤火锅' });
  const corrImpRow = db.prepare('SELECT confidentiality, subject_id FROM memory_item WHERE id = ?').get(corrImp.newId);
  assert.equal(corrImpRow.confidentiality, 0);
  assert.equal(corrImpRow.subject_id, '2');
  assert.throws(() => correctMemory(db, corrImp.newId, { content: '未成年隐私电话123' }), /MINOR_BLOCK/);
  assert.equal(db.prepare('SELECT status FROM memory_item WHERE id = ?').get(corrImp.newId).status, 'active');

  // 5. 过期条目再次被提及时自动重新激活
  const mTopic = appendArchiveMsg(db, { chatKey: 'group:100', uid: '2', text: '下周聚餐' });
  const rTopic = upsertMemory(db, {
    kind: 'topic', domain: 'group', originKey: 'group:100', content: '下周聚餐',
    evidence: [{ msgId: mTopic, quote: '下周聚餐' }], status: 'active',
  });
  db.prepare("UPDATE memory_item SET status = 'expired' WHERE id = ?").run(rTopic.id);
  const rReactivated = upsertMemory(db, {
    kind: 'topic', domain: 'group', originKey: 'group:100', content: '下周聚餐',
    evidence: [{ msgId: mTopic, quote: '下周聚餐' }], status: 'active',
  });
  assert.equal(rReactivated.merged, true);
  assert.equal(db.prepare('SELECT status FROM memory_item WHERE id = ?').get(rTopic.id).status, 'active');

  // 6. 软删除 tombstone 防复活 + 超长消息 purge 同步删除 overflow 文件
  const hugeText = '我怕打雷' + '啊'.repeat(MAX_TEXT_LEN + 100);
  const m3 = appendArchiveMsg(db, { chatKey: 'private:1', uid: '1', senderName: '主人', text: hugeText, overflowDir: dir });
  const overflowFile = path.join(dir, 'overflow', `${m3}.txt`);
  assert.equal(fs.existsSync(overflowFile), true);

  const f1 = upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:1', content: '我怕打雷',
    evidence: [{ msgId: m3, quote: '我怕打雷' }], isMasterSender: true, status: 'active',
  });
  assert.equal(forgetMemory(db, f1.id).deleted, true);
  assert.equal(upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:1', content: '我怕打雷',
    evidence: [{ msgId: m3, quote: '我怕打雷' }], isMasterSender: true, status: 'active',
  }).suppressed, true);

  const pg = purgeMemory(db, f1.id, { includeRaw: true, overflowDir: dir });
  assert.equal(pg.purged, true);
  assert.equal(pg.rawDeleted, 1);
  assert.equal(fs.existsSync(overflowFile), false);

  // 7. 容量淘汰豁免锚点 & 自我模型 invariant 拒绝自动修改
  for (let i = 0; i < 5; i += 1) {
    const mid = appendArchiveMsg(db, { chatKey: 'group:100', uid: '2', text: `普通记忆条目${i}` });
    upsertMemory(db, {
      kind: 'fact', domain: 'group', originKey: 'group:100', subjectKey: 'shared',
      content: `普通记忆条目${i}`, evidence: [{ msgId: mid, quote: `普通记忆条目${i}` }], status: 'active', importance: 1,
    });
  }
  assert.ok(enforceKindCap(db, 'fact', 2) >= 3);
  assert.equal(db.prepare('SELECT status FROM memory_item WHERE id = ?').get(det.memoryId).status, 'active');

  for (let i = 0; i < 4; i += 1) {
    upsertMemory(db, {
      kind: 'topic', domain: 'group', originKey: 'group:cap-a', subjectKey: 'shared',
      content: `A群话题${i}`, status: 'active', importance: 1,
    }, { allowWithoutEvidence: true });
  }
  upsertMemory(db, {
    kind: 'topic', domain: 'private', originKey: 'private:cap-b', subjectKey: 'owner',
    content: 'B私聊保留话题', isMasterSender: true, status: 'active', importance: 1,
  }, { allowWithoutEvidence: true });
  assert.equal(enforceKindCap(db, 'topic', 2, { originKey: 'group:cap-a' }), 2);
  assert.equal(
    db.prepare("SELECT status FROM memory_item WHERE origin_key = 'private:cap-b' AND kind = 'topic'").get().status,
    'active',
  );

  assert.equal(upsertSelfModel(db, { layer: 'invariant', kind: 'value', statement: '篡改', isOwnerCmd: false }).rejected, true);
  assert.equal(upsertSelfModel(db, { layer: 'invariant', kind: 'value', statement: '诚实温柔', isOwnerCmd: true }).status, 'active');
  assert.ok(rebuildSelfNarrative(db).privateText.includes('诚实温柔'));

  console.log('  ✓ repository invariants, PID lock takeover, reactivation, overflow purge & correction checks passed');
} finally {
  try { db?.close(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(lockDir, { recursive: true, force: true });
}
