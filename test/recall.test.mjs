import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMemoryDb } from '../lib/db.js';
import { appendArchiveMsg, searchArchiveMsgs, bumpEdge, touchEntity } from '../lib/archive.js';
import { upsertMemory } from '../lib/repo.js';
import { buildAccessContext } from '../lib/privacy.js';
import { queryMemories, expandMemory, assembleRecallContext } from '../lib/recall.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltm-recall-'));
let db = null;
let db2 = null;
try {
  ({ db } = openMemoryDb(dir));

  const mPriv = appendArchiveMsg(db, { chatKey: 'private:1', uid: '1', text: '我的私密生日是三月二日' });
  const mGrp = appendArchiveMsg(db, { chatKey: 'group:10', uid: '2', text: '大家周末去爬狼山', ts: 100 });
  const mEnt = appendArchiveMsg(db, { chatKey: 'private:2', uid: '2', text: '其实我最近在找新工作这是秘密' });

  const ownerMem = upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:1', content: '主人私密生日是三月二日',
    evidence: [{ msgId: mPriv, quote: '我的私密生日是三月二日' }], isMasterSender: true, anchor: 1, status: 'active',
  });
  upsertMemory(db, {
    kind: 'fact', domain: 'group', originKey: 'group:10', content: '大家周末去爬狼山',
    evidence: [{ msgId: mGrp, quote: '大家周末去爬狼山' }], status: 'active',
  });
  upsertMemory(db, {
    kind: 'fact', domain: 'private', originKey: 'private:2', content: '成员二在找新工作',
    evidence: [{ msgId: mEnt, quote: '其实我最近在找新工作这是秘密' }], isMasterSender: false, status: 'active',
  });
  // 已过期的 thought 不得再被召回
  upsertMemory(db, {
    kind: 'thought', domain: 'private', originKey: 'private:1', content: '早就过期的旧念头生日提醒',
    isMasterSender: true, validTo: Date.now() - 5000, status: 'active',
  }, { allowWithoutEvidence: true });

  const ownerCtx = buildAccessContext({ chatKey: 'private:1', sender: { qq: '1', isMaster: true } });
  const grpCtx = buildAccessContext({ chatKey: 'group:10', sender: { qq: '1', isMaster: true } });

  // 1. 中文无空格整句提问可准确召回记忆与原文
  const natMem = queryMemories(db, ownerCtx, { q: '你还记得我生日吗' });
  assert.ok(natMem.items.some((x) => x.text.includes('三月二日')));
  assert.ok(!natMem.items.some((x) => x.text.includes('早就过期的旧念头')));
  const natArch = searchArchiveMsgs(db, { query: '你还记得我生日吗', scope: ownerCtx });
  assert.ok(natArch.some((x) => x.text_short.includes('三月二日')));

  // 2. 主人私聊搜原文绝不返回其他成员私聊（信托隔离）
  const leakCheck = searchArchiveMsgs(db, { query: '找新工作这是秘密', scope: ownerCtx });
  assert.equal(leakCheck.length, 0);

  // 3. 别的群刷屏同词条绝不能把本群命中挤出 LIMIT
  for (let i = 0; i < 50; i += 1) {
    appendArchiveMsg(db, { chatKey: 'group:999', uid: '9', text: '大家周末去爬狼山', ts: 10_000 + i });
  }
  const scopedHits = searchArchiveMsgs(db, { query: '周末去爬狼山', scope: grpCtx, limit: 5 });
  assert.equal(scopedHits.length, 1);
  assert.equal(scopedHits[0].chat_key, 'group:10');

  // 4. 群聊绝对不能召回或展开主人私密 L2 或成员信托
  const grpRes = queryMemories(db, grpCtx, { q: '生日 工作 狼山', limit: 10 });
  assert.ok(grpRes.items.some((x) => x.text.includes('狼山')));
  assert.ok(!grpRes.items.some((x) => x.text.includes('三月二日')));
  assert.ok(!grpRes.items.some((x) => x.text.includes('新工作')));

  const expDeny = expandMemory(db, grpCtx, ownerMem.id);
  assert.equal(expDeny.ok, false);
  assert.equal(expDeny.error.code, 'ERR_PRIVACY_DENY');

  // 5. 批量审计汇总：跨群存在大量被拒条目时，单次唤醒最多只写 1~2 行审计日志
  for (let i = 0; i < 30; i += 1) {
    const txt = `另一个群里的一条超过十六个字的普通长句子记录编号第${i}号`;
    const mid = appendArchiveMsg(db, { chatKey: 'group:999', uid: '9', text: txt });
    upsertMemory(db, {
      kind: 'fact', domain: 'group', originKey: 'group:999', content: txt,
      evidence: [{ msgId: mid, quote: txt }], status: 'active',
    });
  }
  const beforeAudit = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
  queryMemories(db, grpCtx, { q: '' });
  const afterAudit = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
  assert.ok(afterAudit - beforeAudit <= 2);

  // 6. 冷启动等价
  const ownerRes = queryMemories(db, ownerCtx, { q: '生日 狼山', limit: 10 });
  db.close();
  db = null;
  ({ db: db2 } = openMemoryDb(dir));
  const ownerRes2 = queryMemories(db2, ownerCtx, { q: '生日 狼山', limit: 10 });
  assert.deepEqual(ownerRes2.items.map((x) => x.id), ownerRes.items.map((x) => x.id));

  const ctxBlock = assembleRecallContext(db2, ownerCtx, { query: '你还记得我生日吗', budgetChars: 4000 });
  assert.ok(ctxBlock.text.includes('系统给你的记忆') && ctxBlock.text.includes('三月二日'));

  // 7. R1 零命中不再通过 requester 图兜底返回无关印象
  bumpEdge(db2, 'person:1', 'person:9', 'co_occur', 5);
  touchEntity(db2, { id: 'person:9', kind: 'person', ref: '9', name: '老张', now: Date.now() });
  db2.prepare('UPDATE entity SET aliases = ? WHERE id = ?').run(JSON.stringify(['张哥']), 'person:9');
  upsertMemory(db2, {
    kind: 'impression', domain: 'group', originKey: 'group:10', subjectKey: 'person:9', subjectId: '9',
    content: '爱喝龙井茶', publicShared: true, status: 'active',
  }, { allowWithoutEvidence: true });
  const zeroHit = queryMemories(db2, ownerCtx, { q: '小洄', limit: 10 });
  assert.equal(zeroHit.items.length, 0);

  // 8. 实体别名匹配（搜外号可命中印象）
  const aliasHit = queryMemories(db2, ownerCtx, { q: '张哥', limit: 10 });
  assert.ok(aliasHit.items.some((x) => x.text.includes('爱喝龙井茶')));

  // 9. originKey 下推过滤不被其他群话题挤占 LIMIT 300
  for (let i = 0; i < 15; i += 1) {
    upsertMemory(db2, {
      kind: 'topic', domain: 'group', originKey: 'group:999', content: `测试其他群话题编号${i}`, status: 'active',
    }, { allowWithoutEvidence: true });
  }
  upsertMemory(db2, {
    kind: 'topic', domain: 'group', originKey: 'group:10', content: '十号群专属话题', status: 'active',
  }, { allowWithoutEvidence: true });
  const scopedTopics = queryMemories(db2, ownerCtx, { category: 'topic', originKey: 'group:10', limit: 5 });
  assert.equal(scopedTopics.items.length, 1);
  assert.ok(scopedTopics.items[0].text.includes('十号群专属话题'));

  // 10. 2-gram 全文搜索覆盖 500 字之后的文本
  const longText = `${'甲乙丙丁'.repeat(160)}最后出现小洄两个字`;
  appendArchiveMsg(db2, { chatKey: 'private:1', uid: '1', text: longText });
  const longHits = searchArchiveMsgs(db2, { query: '小洄', scope: ownerCtx, limit: 5 });
  assert.equal(longHits.length, 1);

  // 11. 单字查询过滤且下划线不作 LIKE 通配符
  const singleHit = queryMemories(db2, ownerCtx, { q: '茶', limit: 10 });
  assert.equal(singleHit.items.length, 1);
  assert.ok(singleHit.items[0].text.includes('龙井茶'));
  assert.equal(queryMemories(db2, ownerCtx, { q: '龙', limit: 10 }).items.length, 1);
  assert.equal(queryMemories(db2, ownerCtx, { q: '不存在字', limit: 10 }).items.length, 0);
  appendArchiveMsg(db2, { chatKey: 'private:1', uid: '1', text: 'apiXkey token' });
  appendArchiveMsg(db2, { chatKey: 'private:1', uid: '1', text: 'api_key token' });
  const escHits = searchArchiveMsgs(db2, { query: 'api_key', scope: ownerCtx, limit: 5 });
  assert.equal(escHits.length, 1);
  assert.ok(escHits[0].text_short.includes('api_key'));

  console.log('  ✓ Chinese natural-sentence recall, SQL scope filter, batch audit & cold-start checks passed');
} finally {
  try { db?.close(); } catch {}
  try { db2?.close(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}
