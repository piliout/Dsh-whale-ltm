import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.js';
import { parseDistillItems } from '../lib/diary.js';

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
    shared: Object.create(null),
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

let botRef = null;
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
  botRef = bot;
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
  assert.ok(evWake.hint.some((h) => h.includes('三月二日') && h.includes('系统给你的记忆')));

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

  // 8. 命令输出走 bot.deliver，且设 ev.stopped=true，支持数组参数（与宿主一致），工具输出 JSON 往返安全
  const cmdEv = { chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } };
  await commands.get('memory-health').handler(cmdEv, []);
  assert.equal(cmdEv.stopped, true);
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].text.includes('whale-ltm v2'));
  assert.ok(!JSON.stringify(grpQuery).includes('undefined'));

  const selfEv = { chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } };
  await commands.get('memory-self').handler(selfEv, ['set', 'invariant', '永远诚实温柔']);
  assert.equal(selfEv.stopped, true);
  assert.ok(delivered[delivered.length - 1].text.includes('已写入不变量'));

  // 8.5 成员私聊未公开的实体与到期约定绝不泄漏给主人私聊或群聊；graph 工具拒绝群聊
  bot.setTurn({ chatKey: 'private:20002', isMaster: false, sender: { qq: '20002', isMaster: false } });
  const memPrivDue = tools.get('whale_memory_append').execute({
    category: 'commitment', content: '成员私下约定周六看病', dueDate: '2026-12-20',
  });
  assert.equal(memPrivDue.ok, true);
  bot.setTurn({ chatKey: 'group:8888', isMaster: false, sender: { qq: '20002', isMaster: false } });
  assert.equal(tools.get('whale_memory_graph').execute().ok, false);
  const grpImps = tools.get('whale_memory_query').execute({ impressions: 'all' });
  assert.ok(!grpImps.impressions.some((x) => x.uid === '20002'));
  const evOwnerDue = { chatKey: 'private:10001', text: '在吗', sender: { qq: '10001', isMaster: true }, wake: { kind: 'direct' }, hint: [] };
  bot.push('before-turn', evOwnerDue);
  assert.ok(!evOwnerDue.hint.some((h) => h.includes('成员私下约定周六看病')));

  // 9. whale_memory_query 零命中时附带日记与可见原文摘要，绝不泄漏成员信托私聊，且支持日期筛选日记
  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });
  tools.get('whale_diary_save').execute({ date: '2026-11-10', text: '十一月十日和小洄一起散步记录' });
  bot.push('passive-tap', {
    chatKey: 'private:10001',
    time: Date.now(),
    text: '今天又想起小洄的事情了',
    sender: { qq: '10001', isMaster: true },
  });
  bot.push('passive-tap', {
    chatKey: 'private:20002',
    time: Date.now(),
    text: '成员私聊里也提到了小洄秘密',
    sender: { qq: '20002', isMaster: false },
  });
  const qMiss = tools.get('whale_memory_query').execute({ q: '小洄' });
  assert.equal(qMiss.matched, 0);
  assert.equal(qMiss.items.length, 0);
  assert.ok(qMiss.diaryHits?.some((d) => d.date === '2026-11-10' && d.excerpt.includes('小洄')));
  assert.equal(qMiss.historyHits?.length, 1);
  assert.ok(qMiss.historyHits[0].chatKey === 'private:10001');
  assert.ok(qMiss.hint);

  const qDiaryRange = tools.get('whale_memory_query').execute({
    category: 'diary', from: '2026-11-01', to: '2026-11-15', q: '小洄',
  });
  assert.equal(qDiaryRange.count, 1);
  assert.equal(qDiaryRange.diary[0].date, '2026-11-10');

  // 10. /memory-diary 生成私聊日记并更新自我模型与叙事，before-turn 携带 [自我]
  bot.dsh = {
    runIsolatedTask: async () => ({
      text: '今天和主人聊了很多关于小鲸鱼的事，约定明天继续一起写代码，心里暖暖的，记下来留作纪念。',
    }),
  };
  for (let i = 0; i < 8; i += 1) {
    bot.push('passive-tap', {
      chatKey: 'private:10001',
      time: Date.now() + i,
      text: `测试自动日记互动消息第${i}条今天开心吗`,
      sender: { qq: '10001', isMaster: true },
    });
  }
  await commands.get('memory-diary').handler({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } }, ['--force']);
  const lastDeliver = delivered[delivered.length - 1];
  assert.ok(lastDeliver.text.includes('日记已生成'));
  const evSelf = { chatKey: 'private:10001', text: '在吗', sender: { qq: '10001', isMaster: true }, wake: { kind: 'direct' }, hint: [] };
  bot.push('before-turn', evSelf);
  assert.ok(evSelf.hint.some((h) => h.includes('[自我]') && h.includes('今天和主人聊了很多关于小鲸鱼的事')));

  // 11. 群友不可用 replaces 替代主人或锚定印象
  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });
  tools.get('whale_memory_append').execute({
    category: 'impression', uid: '40004', name: '小周', content: '平时很安静', anchor: true,
  });
  bot.setTurn({ chatKey: 'group:8888', isMaster: false, sender: { qq: '20002', isMaster: false } });
  tools.get('whale_memory_append').execute({
    category: 'impression', uid: '40004', name: '小周', content: '其实很吵', replaces: '平时很安静',
  });
  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });
  const zhouImp = tools.get('whale_memory_query').execute({ q: '平时很安静' });
  assert.ok(zhouImp.items.some((x) => x.text.includes('平时很安静')));

  // 12. 主人私聊 before-turn（pointer/full）不自动注入群友印象，但保留全局公开教训与工具跨群查询
  tools.get('whale_memory_append').execute({
    category: 'lesson', scope: 'public', content: '私聊分条回复别堆一大段',
  });
  for (const mode of ['pointer', 'full']) {
    bot.cfg.injectMode = mode;
    for (const text of ['今晚一起打游戏吗', '在吗']) {
      const evPriv = { chatKey: 'private:10001', text, sender: { qq: '10001', isMaster: true }, wake: { kind: 'direct' }, hint: [] };
      bot.push('before-turn', evPriv);
      assert.ok(!evPriv.hint.some((h) => h.includes('打游戏很讲义气')), `${mode} 模式下不应自动注入群印象`);
    }
    const evLesson = { chatKey: 'private:10001', text: '私聊怎么回复', sender: { qq: '10001', isMaster: true }, wake: { kind: 'direct' }, hint: [] };
    bot.push('before-turn', evLesson);
    assert.ok(evLesson.hint.some((h) => h.includes('私聊分条回复别堆一大段')), `${mode} 模式下应保留全局公开教训`);
  }
  bot.cfg.injectMode = 'full';
  const crossTool = tools.get('whale_memory_query').execute({ q: '打游戏' });
  assert.ok(crossTool.items.some((x) => x.text.includes('打游戏很讲义气')));

  // 13. 23:55 自动日记顺带提炼私聊记忆（仅私聊域、去重合并、群聊不可见、开关关闭不触发）
  const parsedDistill = parseDistillItems('```json\n[\n'
    + '{"kind":"preference","content":"主人晚上喝美式不加糖","quote":"喝美式不加糖"},\n'
    + '{"kind":"preference","content":"主人晚上喝美式不加糖","quote":"重复"},\n'
    + '{"kind":"impression","content":"应被过滤掉的群友印象类型"},\n'
    + '{"kind":"fact","content":"太短"},\n'
    + '{"kind":"commitment","content":"周末一起去买热乎乎的烤红薯","dueDate":"2026-12-20","quote":"周末去买烤红薯"}\n'
    + ']\n```', { maxItems: 4 });
  assert.equal(parsedDistill.length, 2);
  assert.equal(parseDistillItems('这不是 JSON').length, 0);

  bot.push('passive-tap', {
    chatKey: 'private:10001',
    time: Date.now() + 20,
    text: '我晚上喝美式不加糖，周末去买烤红薯吧',
    sender: { qq: '10001', isMaster: true },
  });
  let distillCalls = 0;
  bot.dsh = {
    runIsolatedTask: async (opts) => {
      if (opts.name === '私聊记忆提炼') {
        distillCalls += 1;
        return {
          text: JSON.stringify([
            { kind: 'preference', content: '主人喝美式习惯不加糖', quote: '喝美式不加糖' },
            { kind: 'commitment', content: '周末一起去买烤红薯', dueDate: '2026-12-20', quote: '周末去买烤红薯' },
            { kind: 'lesson', content: '私聊提醒睡觉时别用说教语气', quote: '' },
          ]),
        };
      }
      return {
        text: '今天和主人约好了周末去买烤红薯，晚上继续聊得特别开心，心里暖暖的，记下来放进今天的日记里。',
      };
    },
  };
  await commands.get('memory-diary').handler({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } }, ['--force']);
  assert.equal(distillCalls, 1);
  assert.ok(delivered[delivered.length - 1].text.includes('顺带提炼私聊记忆 3 条'));

  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });
  const privPref = tools.get('whale_memory_query').execute({ q: '美式不加糖' });
  assert.ok(privPref.items.some((x) => x.text.includes('不加糖') && x.status === 'active'));
  const privCommit = tools.get('whale_memory_query').execute({ q: '烤红薯' });
  assert.ok(privCommit.items.some((x) => x.text.includes('烤红薯') && x.status === 'active'));

  // 重复执行 --force 走 dedupe_merge 合并而非重复新建
  await commands.get('memory-diary').handler({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } }, ['--force']);
  assert.ok(delivered[delivered.length - 1].text.includes('合并 3 条'));

  // 群聊不可见任何顺带提炼出的私聊记忆/教训
  bot.setTurn({ chatKey: 'group:8888', isMaster: false, sender: { qq: '20002', isMaster: false } });
  assert.equal(tools.get('whale_memory_query').execute({ q: '美式不加糖' }).items.length, 0);
  assert.equal(tools.get('whale_memory_query').execute({ q: '别用说教语气' }).items.length, 0);

  // 关闭 diaryDistill 后不再调用提炼任务
  bot.cfg.diaryDistill = false;
  await commands.get('memory-diary').handler({ chatKey: 'private:10001', sender: { qq: '10001', isMaster: true } }, ['--force']);
  assert.equal(distillCalls, 2);

  // 主动由头挑选：私聊 thought 优先、主动 before-turn 不提前计次、发出后才记账防重、群聊仅放行 public thought
  bot.setTurn({ chatKey: 'private:10001', isMaster: true, sender: { qq: '10001', isMaster: true } });
  const privThought = tools.get('whale_memory_append').execute({
    category: 'thought', content: '私密念头测试_仅主人可见', scope: 'private',
  });
  const pubThought = tools.get('whale_memory_append').execute({
    category: 'thought', content: '公开B站分享测试_群里也能聊', scope: 'public',
  });
  assert.equal(privThought.ok, true);
  assert.equal(pubThought.ok, true);
  const { pickProactiveHook, markProactiveHookUsed } = bot.shared.whaleLtm;
  assert.equal(typeof pickProactiveHook, 'function');
  assert.equal(typeof markProactiveHookUsed, 'function');

  // 群聊只能拿到 public thought，绝不能拿到私密 thought
  const gHook = pickProactiveHook('group:8888');
  assert.ok(gHook && gHook.text.includes('公开B站分享测试'));
  assert.equal(gHook.thoughtId, pubThought.id);
  assert.equal(markProactiveHookUsed('group:8888', gHook), true);
  assert.equal(pickProactiveHook('group:8888'), null, '同群已发过不重复挑同一念头');

  // 私聊仍可拿到尚未提过的私密 thought（群聊去重不互挡）
  const pHook = pickProactiveHook('private:10001');
  assert.ok(pHook && pHook.thoughtId === privThought.id);
  const pEv = {
    chatKey: 'private:10001',
    isGroup: false,
    wake: { kind: 'proactive', reason: 'silence' },
    sender: { qq: '10001', isMaster: true },
    text: '',
    hint: [],
    _scratch: { proactiveContext: { hook: pHook } },
  };
  bot.push('before-turn', pEv);
  const thoughtHints = pEv.hint.filter((h) => h.includes('【近期念头'));
  assert.equal(thoughtHints.some((h) => h.includes('私密念头测试_仅主人可见')), false, '不重复塞进近期念头');
  const lifeHints = pEv.hint.filter((h) => h.includes('【现实背景'));
  assert.equal(lifeHints.some((h) => h.includes('私密念头测试_仅主人可见')), false, '不重复塞进现实背景');
  // 未调用 markProactiveHookUsed 前，下次仍能挑到同一条
  assert.equal(pickProactiveHook('private:10001')?.key, pHook.key);
  assert.equal(markProactiveHookUsed('private:10001', pHook), true);
  assert.notEqual(pickProactiveHook('private:10001')?.key, pHook.key, '发出记账后不再重复挑');

  // recordCommitment 仅允许主人私聊；且长期无期限承诺不会误触 followup，短期约定满 3 天会进入回访
  const { recordCommitment } = bot.shared.whaleLtm;
  assert.equal(typeof recordCommitment, 'function');
  assert.equal(recordCommitment({ target: 'group:8888', content: '群聊不应写入跟进约定' }).ok, false);
  const rc = recordCommitment({ target: 'private:10001', content: '测试_跟进PLC学习进度', dueDate: '2026-12-20', validDays: 7 });
  assert.equal(rc.ok, true);

  // 高 use_count 的未推送公开念头在群聊 pointer 模式下仍应进入 【近期念头】（与普通召回 use_count 解耦）
  const freshHighUse = tools.get('whale_memory_append').execute({
    category: 'thought', content: '高使用计数仍可见测试_念头', scope: 'public',
  });
  assert.equal(freshHighUse.ok, true);
  const dbCheck = new (await import('node:sqlite')).DatabaseSync(path.join(tmp, 'memory.db'));
  dbCheck.prepare('UPDATE memory_item SET use_count = 99 WHERE id = ?').run(freshHighUse.id);
  dbCheck.close();
  const prevMode = bot.cfg.injectMode;
  bot.cfg.injectMode = 'pointer';
  const hiEv = {
    chatKey: 'group:8888',
    isGroup: true,
    wake: { kind: 'reply' },
    sender: { qq: '20002', isMaster: false },
    text: '随便聊聊',
    hint: [],
    _scratch: {},
  };
  bot.push('before-turn', hiEv);
  assert.ok(hiEv.hint.some((h) => h.includes('【近期念头') && h.includes('高使用计数仍可见测试_念头')), '高 use_count 且近 24h 未主动推过仍应可见');

  // 主动推过后再跑 before-turn，近 24h 内不再塞进 【近期念头】
  const hiHook = { key: `thought:${freshHighUse.id}:group:8888`, kind: 'thought', label: '新鲜念头', thoughtId: freshHighUse.id };
  assert.equal(markProactiveHookUsed('group:8888', hiHook), true);
  const hiEvAfter = {
    chatKey: 'group:8888',
    isGroup: true,
    wake: { kind: 'reply' },
    sender: { qq: '20002', isMaster: false },
    text: '随便聊聊',
    hint: [],
    _scratch: {},
  };
  bot.push('before-turn', hiEvAfter);
  bot.cfg.injectMode = prevMode;
  assert.equal(hiEvAfter.hint.some((h) => h.includes('【近期念头') && h.includes('高使用计数仍可见测试_念头')), false, '主动推过 24h 内不应再重复塞进近期念头');

  // mood.wishes 低优先级兜底（无其他新鲜由头时轻提，每天最多 1 次）
  const dbAge = new (await import('node:sqlite')).DatabaseSync(path.join(tmp, 'memory.db'));
  dbAge.prepare("UPDATE memory_item SET updated_at = ?, created_at = ? WHERE kind = 'thought'").run(Date.now() - 5 * 86_400_000, Date.now() - 5 * 86_400_000);
  dbAge.prepare("UPDATE memory_item SET meta = '{}' WHERE kind = 'commitment' OR kind = 'lesson'").run();
  dbAge.close();
  bot.shared.moodSnapshot = () => ({ wishes: ['想听你说今天怎么样'] });
  const wHook = pickProactiveHook('private:10001');
  assert.ok(wHook && wHook.kind === 'wish' && wHook.text.includes('想听你说今天怎么样'));
  assert.equal(markProactiveHookUsed('private:10001', wHook), true);
  const wHook2 = pickProactiveHook('private:10001');
  assert.equal(wHook2?.kind === 'wish', false, 'wish 兜底每天最多 1 次');

  // 短期无 dueDate 约定满 3 天进入 Tier 2.5 回访；无期限长期约定不误触
  const dbFol = new (await import('node:sqlite')).DatabaseSync(path.join(tmp, 'memory.db'));
  const fourDaysAgo = Date.now() - 4 * 86_400_000;
  dbFol.prepare("UPDATE memory_item SET valid_to = NULL, created_at = ?, updated_at = ? WHERE kind = 'commitment'").run(fourDaysAgo, fourDaysAgo);
  dbFol.prepare("UPDATE memory_item SET valid_to = ? WHERE id = ?").run(Date.now() + 5 * 86_400_000, rc.id);
  dbFol.close();
  const fHook = pickProactiveHook('private:10001');
  assert.ok(fHook && fHook.kind === 'followup' && fHook.text.includes('PLC学习进度'));
  assert.equal(markProactiveHookUsed('private:10001', fHook), true);
  assert.notEqual(pickProactiveHook('private:10001')?.key, fHook.key, '7 天内不重复回访同一约定');

  // 约定库按需展开：无关闲聊只挂 1 行短指针，命中关键词才展开原文
  const cmtRes = tools.get('whale_memory_append').execute({
    category: 'commitment', content: '下次去秀华面馆吃一碗脆皮肚面', scope: 'private',
  });
  assert.equal(cmtRes.ok, true);
  const idleEv = {
    chatKey: 'private:10001',
    isGroup: false,
    wake: { kind: 'reply' },
    sender: { qq: '10001', isMaster: true },
    text: '晚安睡了',
    hint: [],
    _scratch: {},
  };
  bot.push('before-turn', idleEv);
  assert.ok(idleEv.hint.some((h) => h.startsWith('[约定库：当前 ') && h.includes('未结')), '无关闲聊应只挂 1 行约定指针');
  assert.equal(idleEv.hint.some((h) => h.includes('【命中约定')), false, '无关闲聊不应展开约定原文');

  const hitEv = {
    chatKey: 'private:10001',
    isGroup: false,
    wake: { kind: 'reply' },
    sender: { qq: '10001', isMaster: true },
    text: '我今天刚路过秀华面馆',
    hint: [],
    _scratch: {},
  };
  bot.push('before-turn', hitEv);
  assert.ok(hitEv.hint.some((h) => h.includes('【命中约定') && h.includes('秀华面馆')), '命中关键词应自动展开对应约定');

  // parseDistillItems 允许 thought（最多 1 条）与 relationship
  const parsedThoughtDistill = parseDistillItems(JSON.stringify([
    { kind: 'thought', content: '明天想问问主人今天实验顺不顺利', quote: '' },
    { kind: 'thought', content: '第二条多余念头应当被截断丢弃', quote: '' },
    { kind: 'relationship', content: '两人约定每年冬天都在彼此身边', quote: '' },
    { kind: 'fact', content: '主人今天晚上喝了热奶茶', quote: '' },
  ]));
  assert.equal(parsedThoughtDistill.filter((x) => x.kind === 'thought').length, 1);
  assert.equal(parsedThoughtDistill.filter((x) => x.kind === 'relationship').length, 1);
  assert.equal(parsedThoughtDistill.filter((x) => x.kind === 'fact').length, 1);

  // B站 study 视频念头：45 分钟冷静期 + 每会话每天最多主动推 1 次
  const study1 = tools.get('whale_memory_append').execute({
    category: 'thought', content: '刚在B站刷到测试视频一_冷静期验证', scope: 'public',
  });
  const study2 = tools.get('whale_memory_append').execute({
    category: 'thought', content: '刚在B站刷到测试视频二_日限额验证', scope: 'public',
  });
  assert.equal(study1.ok && study2.ok, true);
  assert.equal(pickProactiveHook('private:10001'), null, '刚刷完 45 分钟冷静期内不应立即主动推送');
  const dbStudy = new (await import('node:sqlite')).DatabaseSync(path.join(tmp, 'memory.db'));
  const oneHourAgo = Date.now() - 60 * 60_000;
  dbStudy.prepare('UPDATE memory_item SET created_at = ?, updated_at = ? WHERE id IN (?, ?)').run(oneHourAgo, oneHourAgo, study1.id, study2.id);
  dbStudy.close();
  const sHook = pickProactiveHook('private:10001');
  assert.ok(sHook && sHook.kind === 'thought_study', '过冷静期后应作为 thought_study 候选');
  assert.equal(markProactiveHookUsed('private:10001', sHook), true);
  assert.equal(pickProactiveHook('private:10001'), null, '同一天已推 1 次 B站视频后不应再推第 2 条');

  console.log('  ✓ dsh-onebot-qq v1 host contract, permission guards & media archive checks passed');
} finally {
  try { botRef?.dispose(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
