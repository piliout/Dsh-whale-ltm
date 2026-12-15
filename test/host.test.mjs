import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ltm-host-'));

function makeBot(dir) {
  const stages = new Map();
  const tools = new Map();
  const commands = new Map();
  const afterSend = [];
  const disposers = [];
  const delivered = [];
  let turn = { chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } };

  const bot = {
    cfg: { enabled: true, dir, injectMode: 'full', budgetChars: 6000, recallLimit: 12 },
    core: { dataDir: dir, adminQq: '10001' },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    on(stage, fn) {
      if (!stages.has(stage)) stages.set(stage, []);
      stages.get(stage).push(fn);
    },
    onAfterSend(fn) { afterSend.push(fn); return () => {}; },
    onDispose(fn) { disposers.push(fn); },
    registerTool(name, def) { tools.set(name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    currentTurn: () => turn,
    setTurn(t) { turn = t; },
    deliver: async (target, text) => { delivered.push({ target, text }); },
    push(stage, ev) { for (const fn of stages.get(stage) || []) fn(ev); },
    dispose() { for (const fn of disposers) fn(); },
  };
  return { bot, tools, commands, afterSend, delivered };
}

try {
  // 1. 插件契约形状校验
  assert.equal(plugin.id, 'whale-ltm');
  assert.equal(typeof plugin.setup, 'function');
  const allowedTypes = new Set(['bool', 'int', 'float', 'str', 'enum', 'group']);
  for (const [k, def] of Object.entries(plugin.configSchema)) {
    assert.ok(allowedTypes.has(def.type), `unsupported type for ${k}`);
    assert.ok('default' in def, `missing default for ${k}`);
  }

  const { bot, tools, commands, afterSend, delivered } = makeBot(tmp);
  plugin.setup(bot);

  assert.ok(!tools.has('memory_append'));
  for (const name of tools.keys()) assert.ok(name.startsWith('whale_'));
  for (const def of commands.values()) assert.equal(def.permission, 'master');

  // 2. whale_memory_append 兼容无证据写入、study 后台独立会话 target 以及 AGENTS.md impression(uid/aliases)
  const appRes = tools.get('whale_memory_append').execute({ category: 'preference', content: '主人喜欢黑咖啡' });
  assert.equal(appRes.ok, true);
  assert.equal(appRes.status, 'provisional');

  bot.setTurn(null); // 模拟 study 插件 runIsolatedTask 无 QQ 会话
  const studyRes = tools.get('whale_memory_append').execute({
    category: 'topic', content: '今天学习了量子计算科普视频', target: 'private:10001',
  });
  assert.equal(studyRes.ok, true);
  assert.equal(studyRes.chatKey, 'private:10001');

  bot.setTurn({ chatKey: 'group:8888', isMaster: false, sender: { qq: '20002', isMaster: false } });
  const impRes = tools.get('whale_memory_append').execute({
    category: 'impression', uid: '30001', name: '阿杰', aliases: '杰哥', content: '打游戏很讲义气',
  });
  assert.equal(impRes.ok, true);
  const allImp = tools.get('whale_memory_query').execute({ impressions: 'all' });
  assert.ok(allImp.impressionCount >= 1);
  assert.ok(allImp.impressions.some((x) => x.uid === '30001' && x.name === '阿杰'));

  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });

  // 3. passive-tap 显式记住 -> 确定性锚点落库
  bot.push('passive-tap', {
    chatKey: 'private:10001',
    time: Date.now(),
    text: '记住我的生日是三月二日',
    sender: { qq: '10001', name: '主人', isMaster: true },
  });
  const ownerItems = tools.get('whale_memory_query').execute({ q: '你还记得我的生日吗' });
  const anchorItem = ownerItems.items.find((x) => x.anchor);
  assert.ok(anchorItem);

  // 4. onAfterSend 文本与媒体占位（wire CQ 码）均可归档
  afterSend[0]({ target: 'private:10001', text: '好呀我记下了三月二日' });
  afterSend[0]({ target: 'private:10001', text: '', wire: '[CQ:image,file=abc.png]' });
  const sr = tools.get('whale_search_history').execute({ q: '三月二日' });
  assert.equal(sr.ok, true);
  assert.equal(sr.count, 2);
  assert.equal(tools.get('whale_search_history').execute({ q: '图片' }).count, 1);

  // 5. 成员私聊信托原文与主人私聊隔离；成员不能覆盖主人日记
  bot.push('passive-tap', {
    chatKey: 'private:20002',
    time: Date.now(),
    text: '这是成员私下告诉你的秘密',
    sender: { qq: '20002', name: '成员甲', isMaster: false },
  });
  assert.equal(tools.get('whale_search_history').execute({ q: '告诉你的秘密' }).count, 0);

  const diaryDir = path.join(tmp, 'diaries');
  bot.cfg.diaryDir = diaryDir;
  const savedDiary = tools.get('whale_diary_save').execute({ date: '2026-12-15', text: '主人的日记' });
  assert.equal(savedDiary.ok, true);
  assert.ok(savedDiary.md && fs.existsSync(savedDiary.md));
  assert.equal(tools.get('whale_memory_query').execute({ category: 'diary' }).diary.length, 1);
  bot.setTurn({ chatKey: 'private:20002', isMaster: false, sender: { qq: '20002', isMaster: false } });
  const memberDiary = tools.get('whale_diary_save').execute({ date: '2026-12-15', text: '篡改日记' });
  assert.equal(memberDiary.ok, false);
  assert.equal(memberDiary.error.code, 'ERR_PRIVACY_DENY');

  // 6. before-turn 未唤醒不注入；中文整句唤醒正常注入且带强标记
  const evSilent = { chatKey: 'private:10001', text: '你还记得我的生日吗', sender: { qq: '10001', isMaster: true }, wake: null, hint: [] };
  bot.push('before-turn', evSilent);
  assert.equal(evSilent.hint.length, 0);

  const evWake = { chatKey: 'private:10001', text: '你还记得我的生日吗', sender: { qq: '10001', isMaster: true }, wake: { kind: 'direct' }, hint: [] };
  bot.push('before-turn', evWake);
  assert.equal(evWake.hint.length, 1);
  assert.ok(evWake.hint[0].includes('三月二日') && evWake.hint[0].includes('系统给你的记忆'));

  // 7. 群聊即使主人问也不泄密；群友调用 remove/correct 删改主人锚点一律被拒
  bot.setTurn({ chatKey: 'group:8888', isMaster: true, sender: { qq: '10001', isMaster: true } });
  const grpQuery = tools.get('whale_memory_query').execute({ q: '生日' });
  assert.ok(!grpQuery.items.some((x) => x.text.includes('三月二日')));

  bot.setTurn({ chatKey: 'group:8888', isMaster: false, sender: { qq: '20002', isMaster: false } });
  const rmAttempt = tools.get('whale_memory_remove').execute({ id: anchorItem.id });
  assert.equal(rmAttempt.ok, false);
  assert.equal(rmAttempt.error.code, 'ERR_PRIVACY_DENY');
  const fixAttempt = tools.get('whale_memory_correct').execute({ id: anchorItem.id, correction: '乱改' });
  assert.equal(fixAttempt.ok, false);
  assert.equal(fixAttempt.error.code, 'ERR_PRIVACY_DENY');

  // 8. 命令输出走 bot.deliver，且工具输出 JSON 往返安全
  await commands.get('memory-health').handler({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } }, '');
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].text.includes('whale-ltm v2'));
  assert.ok(!JSON.stringify(grpQuery).includes('undefined'));

  bot.dispose();
  console.log('  ✓ dsh-onebot-qq v1 host contract, permission guards & media archive checks passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
