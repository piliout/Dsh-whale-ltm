// lib/funnel.js —— 零模型 F1 规则预筛 + 确定性锚点通道（即使无 LLM，显式记忆指令也 100% 落库保护）。

import { protectMsg } from './archive.js';
import { upsertMemory } from './repo.js';

const DAILY_TRIVIA_RE = /^(?:请|你要)?(?:记住|记着|别忘了?|不要忘)(?:了)?(?:按时)?(?:吃饭|睡觉|喝水|休息|穿衣|带伞|早点睡)[呀啊哦啦吧呢！!。.~～]*$/;
const EXPLICIT_ANCHOR_RE = /(?:^(?:请|帮我|给我|你要|一定要|务必)?(?:记住|记一下|记下来|别忘了?|不要忘)\S+)|(?:(?:请|帮我|给我|你要|一定要|务必)(?:记住|记一下|记下来|记着|别忘了?|不要忘)\S+)|留个印象/;
const CORRECTION_RE = /(不对|不是这样|其实|说错了|纠正一下|改一下|搞错了)/;
const BOUNDARY_RE = /(我不喜欢|我讨厌|别叫我|不要叫我|我对.{1,10}过敏|我不吃|别在群里)/;
const COMMITMENT_RE = /(我们说好|约定好?|我答应|我保证|下次一起|别忘了.{0,8}(日|号|点|周|明天|后天))/;

export function isNoise(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^https?:\/\/\S+$/i.test(t)) return true;
  if (/^\[[^\]]+\]$/.test(t)) return true;
  const cjk = t.match(/[\u4e00-\u9fff]/g);
  return !cjk || cjk.length < 2;
}

/**
 * 分析单条入站消息信号。真正的显式指令与边界信号优先放行，日常寒暄（「我记着呢」「别忘了吃饭」）不误判为永久锚点。
 */
export function detectSignals(text) {
  const t = String(text || '').trim();
  const signals = [];
  if (!DAILY_TRIVIA_RE.test(t) && EXPLICIT_ANCHOR_RE.test(t)) signals.push('explicit_anchor');
  if (CORRECTION_RE.test(t)) signals.push('correction');
  if (BOUNDARY_RE.test(t)) signals.push('boundary');
  if (COMMITMENT_RE.test(t)) signals.push('commitment');
  const isAnchor = signals.includes('explicit_anchor') || signals.includes('boundary');
  const noise = !isAnchor && signals.length === 0 && isNoise(t);
  return { signals, isAnchor, noise };
}

/**
 * 入站确定性锚点处理：
 *   - 私聊里的显式记住/边界，或群聊里主人唤醒机器人时的显式记住，直接保护原文并落库 anchor。
 */
export function processInboundDeterministic(db, {
  msgId, chatKey, text, sender = {}, isSelf = false, isWoken = true, salience = 0, now = Date.now(),
}) {
  if (!msgId || isSelf) return { anchored: false, signals: [] };
  const { signals, noise } = detectSignals(text);
  if (noise) return { anchored: false, noise: true, signals: [] };

  let anchored = false;
  let memoryId = null;
  const isPrivate = String(chatKey).startsWith('private:');
  const isMaster = Boolean(sender?.isMaster);
  const shouldCreateDirectAnchor =
    (signals.includes('explicit_anchor') && (isPrivate || (isMaster && isWoken)))
    || (signals.includes('boundary') && isPrivate);

  if (shouldCreateDirectAnchor) {
    protectMsg(db, msgId);
    const kind = signals.includes('boundary') ? 'boundary' : (signals.includes('commitment') ? 'commitment' : 'fact');
    const domain = isPrivate ? 'private' : 'group';
    const subjectKey = isMaster ? 'owner' : (sender?.qq ? `person:${sender.qq}` : 'shared');
    const res = upsertMemory(db, {
      kind,
      domain,
      originKey: String(chatKey),
      subjectKey,
      subjectId: sender?.qq ? String(sender.qq) : null,
      content: String(text).trim().slice(0, 500),
      quote: String(text).trim(),
      evidence: [{ msgId, quote: String(text).trim() }],
      isMasterSender: isMaster,
      importance: 5,
      confidence: 0.9,
      salience,
      anchor: 1,
      pinned: 1,
      status: 'active',
    }, { actor: String(chatKey), context: isPrivate ? (isMaster ? 'owner_private' : 'member_private') : 'group', now });

    if (res?.id) {
      anchored = true;
      memoryId = res.id;
    }
  }
  return { anchored, memoryId, signals };
}
