import assert from 'node:assert/strict';
import {
  buildAccessContext, classifyWriteDefaults, decide, canMutateMemory,
  redactText, detectSecretTags, candidateSqlFilter,
} from '../lib/privacy.js';

const ownerPriv = buildAccessContext({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } });
const memAPriv = buildAccessContext({ chatKey: 'private:20002', sender: { qq: '20002', isMaster: false } });
const memBPriv = buildAccessContext({ chatKey: 'private:30003', sender: { qq: '30003', isMaster: false } });
const grpA_owner = buildAccessContext({ chatKey: 'group:9001', sender: { qq: '10001', isMaster: true } });
const grpA_member = buildAccessContext({ chatKey: 'group:9001', sender: { qq: '20002', isMaster: false } });
const grpB = buildAccessContext({ chatKey: 'group:9002', sender: { qq: '20002', isMaster: false } });
const adminConfirmed = buildAccessContext({ chatKey: 'admin', sender: { qq: '10001', isMaster: true }, adminConfirmed: true });

// 1. 信托记忆：仅原成员私聊或主人二次确认 admin 可读
const entrusted = {
  id: 'e1', status: 'active', domain: 'private', origin_key: 'private:20002',
  content: '成员私下吐露秘密', confidentiality: 2, secret_tags: '[]', entrusted: 1, version: 1,
};
assert.equal(decide(memAPriv, entrusted).effect, 'allow');
assert.equal(decide(memBPriv, entrusted).effect, 'deny');
assert.equal(decide(ownerPriv, entrusted).effect, 'deny');
assert.equal(decide(grpA_owner, entrusted).effect, 'deny');
assert.equal(decide(adminConfirmed, entrusted).effect, 'allow');

// 2. L2 群聊严格拒绝（即使提问者是主人）
const l2 = {
  id: 'p1', status: 'active', domain: 'private', origin_key: 'private:10001',
  content: '主人周三要去医院复查', confidentiality: 2, secret_tags: '[]', entrusted: 0, anchor: 1, version: 1,
};
assert.equal(decide(ownerPriv, l2).effect, 'allow');
assert.equal(decide(grpA_owner, l2).effect, 'deny');

// 3. valid_to 过期条目必须被拒绝
const now = Date.now();
assert.equal(decide(ownerPriv, { ...l2, valid_to: now - 1 }, { now }).effect, 'deny');
assert.equal(decide(ownerPriv, { ...l2, valid_to: now + 60_000 }, { now }).effect, 'allow');

// 4. ownerQq 识别：不传 isMasterSender 也不会把主人私聊误判为信托
const clsOwner = classifyWriteDefaults({ domain: 'private', originKey: 'private:10001', ownerQq: '10001', text: '普通偏好' });
assert.equal(clsOwner.entrusted, 0);
const clsMember = classifyWriteDefaults({ domain: 'private', originKey: 'private:20002', ownerQq: '10001', text: '普通偏好' });
assert.equal(clsMember.entrusted, 1);

// 5. 写操作守卫：群友不可删改主人锚点或跨会话条目
assert.equal(canMutateMemory(grpA_member, l2).ok, false);
assert.equal(canMutateMemory(grpA_owner, l2).ok, false);
assert.equal(canMutateMemory(ownerPriv, l2).ok, true);
const grpAnchor = {
  id: 'ga1', status: 'active', domain: 'group', origin_key: 'group:9001',
  subject_key: 'owner', content: '群内锚点', confidentiality: 1, secret_tags: '[]', entrusted: 0, anchor: 1,
};
assert.equal(canMutateMemory(grpA_member, grpAnchor).ok, false);

// 6. 硬禁标签与自动定级只能收紧不能放松（用量 token 描述不得误判为 credential）
const tags = detectSecretTags('我的银行卡密码是 123456');
assert.ok(tags.includes('credential') && tags.includes('finance'));
assert.ok(!detectSecretTags('实测 33.5 token/s').includes('credential'));
assert.ok(!detectSecretTags('再写50w token').includes('credential'));
assert.ok(detectSecretTags('api_token: abc123456').includes('credential'));
assert.ok(detectSecretTags('eyJhbGciOiJIUzI1NiJ9').includes('credential'));
assert.ok(detectSecretTags('sk' + '-1234567890abcdef').includes('credential'));
assert.ok(detectSecretTags('密码是 123456').includes('credential'));
const cls = classifyWriteDefaults({ domain: 'group', originKey: 'group:9001', text: '我确诊抑郁症了', modelConf: 0 });
assert.equal(cls.confidentiality, 3);
assert.ok(cls.secretTags.includes('health'));

// 7. 跨群 L1 脱敏与残差检测 + SQL 预过滤
assert.equal(redactText('张三丰手机号 tel138' + '00138000 Alice', { aliases: ['张三', '张三丰', 'alice'] }), '某位朋友手机号 tel[手机号] 某位朋友');
assert.equal(redactText('这是一段非常长的没有任何脱敏变化且超过十六个字的原文内容', { aliases: [] }), null);
const sqlF = candidateSqlFilter(grpB, { now });
assert.ok(sqlF.where.includes('entrusted = 0') && sqlF.where.includes('valid_to'));

// 8. fail-closed & owner_qq person:<owner> 写保护
assert.equal(decide(null, l2).effect, 'deny');
assert.equal(decide(grpA_owner, { ...l2, status: 'deleted' }).effect, 'deny');
assert.equal(candidateSqlFilter(null).where, '0 = 1');
assert.equal(canMutateMemory(grpA_member, { ...grpAnchor, anchor: 0, subject_key: 'person:10001' }, { ownerQq: '10001' }).ok, false);

console.log('  ✓ privacy policy matrix, mutation guard, TTL & fail-closed checks passed');
