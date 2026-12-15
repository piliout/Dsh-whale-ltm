// index.js —— whale-ltm（LTM v2）接线层，严格遵守 dsh-onebot-qq 契约 v1。
// 不包含业务规则：只负责热读配置、构造 AccessContext、挂载钩子/工具/命令与清理资源。

import fs from 'node:fs';
import path from 'node:path';
import {
  openMemoryDb, acquireWriterLock, backupDb, rotateBackups, setOwnerQq, POLICY_VERSION,
} from './lib/db.js';
import { appendArchiveMsg, searchArchiveMsgs, touchEntity, bumpEdge } from './lib/archive.js';
import { buildAccessContext, writeAudit } from './lib/privacy.js';
import {
  upsertMemory, correctMemory, forgetMemory, purgeMemory,
  upsertSelfModel, rebuildSelfNarrative, getLatestNarrative, enforceKindCap,
} from './lib/repo.js';
import { processInboundDeterministic } from './lib/funnel.js';
import { queryMemories, expandMemory, assembleRecallContext } from './lib/recall.js';
import { migrateFromV06, exportBundle, importBundle } from './lib/portable.js';
import { buildGraphHtml } from './lib/graph.js';
import { isDate } from './lib/diary.js';

const jsonSafe = (x) => JSON.parse(JSON.stringify(x));
const KIND_CAPS = { topic: 12, thought: 20, lesson: 50 };

function senderOf(ev, adminQq = '') {
  const s = ev?.sender;
  if (s && typeof s === 'object') {
    const qq = String(s.qq ?? '').trim();
    const isMaster = Boolean(s.isMaster) || Boolean(adminQq && qq && qq === adminQq);
    return {
      qq,
      name: String(s.card || s.name || qq || ''),
      isMaster,
    };
  }
  return { qq: '', name: String(s || ''), isMaster: false };
}

function resolveDataDir(bot) {
  const configured = String(bot.cfg?.dir || '').trim();
  const base = bot.core?.dataDir || process.cwd();
  if (!configured) return path.join(base, 'whale-ltm');
  return path.isAbsolute(configured) ? configured : path.join(base, configured);
}

function moodSalienceOf(bot) {
  const tier = bot?.shared?.moodState?.tier || null;
  if (!tier) return { tier: null, salience: 0 };
  const high = new Set(['angry', 'wronged', 'sad', 'excited', 'scared']);
  return { tier: String(tier), salience: high.has(String(tier)) ? 4 : 1 };
}

function resolveMessageText(rawText, wire = '', mode = '') {
  const t = String(rawText || '').trim();
  if (t) return t;
  const w = String(wire || '');
  if (/\[CQ:record/i.test(w)) return '[语音]';
  if (/\[CQ:image/i.test(w)) return '[图片]';
  if (/\[CQ:video/i.test(w)) return '[视频]';
  if (/\[CQ:file/i.test(w)) return '[文件]';
  if (String(mode || '') === 'media') return '[媒体]';
  return '';
}

export default {
  id: 'whale-ltm',
  title: '鲸鱼长期记忆 v2',
  order: 95,

  configSchema: {
    enabled: { type: 'bool', default: true, group: '鲸鱼记忆', label: '记忆总开关', hint: '关：不注入、不记录，数据保留。' },
    dir: { type: 'str', default: '', group: '鲸鱼记忆', label: '数据目录', hint: '留空 = <实例数据目录>/whale-ltm；改了需重载。' },
    injectMode: {
      type: 'enum', default: 'full', group: '鲸鱼记忆', label: '注入模式',
      options: [
        { value: 'full', label: '完整注入（自我+边界+快照）' },
        { value: 'pointer', label: '仅提示调用工具查询' },
        { value: 'off', label: '不自动注入' },
      ],
    },
    budgetChars: { type: 'int', default: 6000, min: 500, max: 12000, group: '鲸鱼记忆', label: '单轮注入字符预算' },
    recallLimit: { type: 'int', default: 12, min: 2, max: 40, group: '鲸鱼记忆', label: '单轮召回条数上限' },
    backupKeepDays: { type: 'int', default: 7, min: 1, max: 90, group: '鲸鱼记忆', label: '备份保留天数' },
  },

  setup(bot) {
    const cfgOf = () => bot.cfg || {};
    const on = () => cfgOf().enabled !== false;
    const adminQqOf = () => String(bot.core?.adminQq || '').trim();
    const dataDir = resolveDataDir(bot);

    let lock = { acquired: false, release() {}, renew() {} };
    let db = null;
    try {
      lock = acquireWriterLock(dataDir);
      const opened = openMemoryDb(dataDir, { readOnly: !lock.acquired });
      db = opened.db;
      if (lock.acquired) {
        const admin = adminQqOf();
        if (admin) setOwnerQq(db, admin);
      } else {
        bot.log?.warn?.('[whale-ltm] ERR_WRITER_LOCKED: 已有其他写者，暂以只读模式运行并定时重试接管');
      }
    } catch (err) {
      bot.log?.error?.('[whale-ltm] 打开 memory.db 失败:', err?.message || err);
      return;
    }

    const heartbeatTimer = setInterval(() => {
      if (!db) return;
      if (lock.acquired) {
        lock.renew();
        return;
      }
      try {
        const nextLock = acquireWriterLock(dataDir);
        if (!nextLock.acquired) return;
        const prevDb = db;
        const opened = openMemoryDb(dataDir, { readOnly: false });
        lock = nextLock;
        db = opened.db;
        const admin = adminQqOf();
        if (admin) setOwnerQq(db, admin);
        try { prevDb?.close(); } catch { /* ignore */ }
        bot.log?.info?.('[whale-ltm] 已成功接管写者锁，恢复读写模式');
      } catch { /* 下个周期继续重试 */ }
    }, 5_000);
    heartbeatTimer?.unref?.();

    bot.onDispose?.(() => {
      clearInterval(heartbeatTimer);
      lock.release();
      try { db?.close(); } catch { /* ignore */ }
      db = null;
    });

    const canWrite = () => Boolean(db && lock.acquired && on());
    const turnCtx = (ev = null, purpose = 'tool') => {
      const admin = adminQqOf();
      if (ev) {
        return buildAccessContext({ chatKey: ev.chatKey, sender: senderOf(ev, admin), purpose });
      }
      const turn = bot.currentTurn?.() || {};
      const key = String(turn.chatKey || 'group:0');
      const qq = String(turn.sender?.qq || (key.startsWith('private:') && (turn.isMaster || (admin && key === `private:${admin}`)) ? (admin || key.slice(8)) : '') || '').trim();
      const isMaster = Boolean(turn.isMaster || turn.sender?.isMaster || (admin && (qq === admin || key === `private:${admin}`)));
      return buildAccessContext({
        chatKey: key,
        sender: { qq, isMaster },
        purpose,
      });
    };

    // ── 1) 入站热路径：归档 + 实体触点 + 确定性锚点通道（零模型）────
    bot.on('passive-tap', (ev) => {
      try {
        if (!canWrite() || !ev?.chatKey) return;
        const text = resolveMessageText(ev.text, ev.raw_message || ev.wire);
        if (!text) return;
        const sender = senderOf(ev, adminQqOf());
        if (sender.isMaster && sender.qq) setOwnerQq(db, sender.qq);

        const { tier, salience } = moodSalienceOf(bot);
        const msgId = appendArchiveMsg(db, {
          chatKey: ev.chatKey,
          ts: Number(ev.time) || Date.now(),
          isSelf: 0,
          uid: sender.qq || null,
          senderName: sender.name,
          text,
          salience,
          moodTier: tier,
          overflowDir: dataDir,
        });
        if (!msgId) return;
        if (sender.qq) {
          touchEntity(db, {
            id: `person:${sender.qq}`,
            kind: 'person',
            ref: sender.qq,
            name: sender.name,
            isOwner: sender.isMaster ? 1 : 0,
          });
          bumpEdge(db, `person:${sender.qq}`, String(ev.chatKey), 'co_occur', 1);
        }
        const det = processInboundDeterministic(db, {
          msgId,
          chatKey: ev.chatKey,
          text,
          sender,
          isSelf: false,
          isWoken: Boolean(ev.wake),
          salience,
        });
        if (det.memoryId && sender.qq) {
          bumpEdge(db, `person:${sender.qq}`, `mem:${det.memoryId}`, 'relates', 2);
        }
      } catch (err) {
        bot.log?.warn?.('[whale-ltm] passive-tap 失败:', err?.message || err);
      }
    });

    // ── 2) 出站归档：机器人自己的发言与媒体占位 ──────────────────────
    const offAfter = bot.onAfterSend?.((rec) => {
      try {
        if (!canWrite() || !rec?.target) return;
        const text = resolveMessageText(rec.text, rec.wire, rec.mode);
        if (!text) return;
        const { tier, salience } = moodSalienceOf(bot);
        appendArchiveMsg(db, {
          chatKey: rec.target,
          ts: Date.now(),
          isSelf: 1,
          uid: 'bot',
          senderName: '我',
          text,
          salience,
          moodTier: tier,
          overflowDir: dataDir,
        });
      } catch (err) {
        bot.log?.warn?.('[whale-ltm] onAfterSend 失败:', err?.message || err);
      }
    });
    if (typeof offAfter === 'function') bot.onDispose?.(offAfter);

    // ── 3) before-turn 召回注入（第一行必须拦截未唤醒）────────────────
    bot.on('before-turn', (ev) => {
      if (!ev?.wake) return;
      try {
        if (!db || !on()) return;
        const mode = cfgOf().injectMode || 'full';
        if (mode === 'off') return;
        const ctx = turnCtx(ev, 'recall');
        if (mode === 'pointer') {
          ev.hint = Array.isArray(ev.hint) ? ev.hint : [];
          ev.hint.push('【系统提示】需要回忆往事或确认边界/承诺时，请先调用 whale_memory_query 或 whale_search_history。');
          return;
        }
        const assembled = assembleRecallContext(db, ctx, {
          query: String(ev.text || ''),
          budgetChars: Number(cfgOf().budgetChars) || 6000,
          limit: Number(cfgOf().recallLimit) || 12,
        });
        if (assembled.text) {
          ev.hint = Array.isArray(ev.hint) ? ev.hint : [];
          ev.hint.push(assembled.text);
        }
      } catch (err) {
        bot.log?.warn?.('[whale-ltm] before-turn fail-closed:', err?.message || err);
      }
    });

    // ── 4) 工具注册（一律 whale_ 前缀，全部 JSON 往返安全）────────────
    bot.registerTool('whale_memory_append', {
      description: '写入一条结构化长期记忆（私聊/群聊自动定级；anchor 仅限主人）。',
      parameters: {
        category: { type: 'string', description: 'fact|preference|boundary|commitment|impression|lesson|relationship|topic|thought' },
        content: { type: 'string', description: '要记住的规范陈述' },
        quote: { type: 'string', description: '可选原文引文' },
        msgId: { type: 'number', description: '可选来源归档消息 id（用于证据校验）' },
        ttlMs: { type: 'number', description: '可选有效时长（毫秒，用于 thought 等短期记忆）' },
        anchor: { type: 'boolean', description: '是否设为永久锚点（仅主人有效）' },
      },
      execute: (args = {}) => {
        if (!canWrite()) return jsonSafe({ ok: false, error: { code: 'ERR_WRITER_LOCKED', message: '只读模式或总开关关闭' } });
        try {
          const ctx = turnCtx(null, 'tool');
          const kind = String(args.category || 'fact');
          const domain = ctx.kind === 'group' ? 'group' : 'private';
          const isAnchor = Boolean(args.anchor && ctx.kind === 'owner_private');
          const evidence = args.msgId && args.quote ? [{ msgId: Number(args.msgId), quote: String(args.quote) }] : [];
          const hasEvidence = evidence.length > 0;
          const now = Date.now();
          const ttlRaw = Number(args.ttlMs);
          const validTo = Number.isFinite(ttlRaw) && ttlRaw > 0 ? now + ttlRaw : null;

          const res = upsertMemory(db, {
            kind,
            domain,
            originKey: ctx.chatKey,
            subjectKey: ctx.kind === 'owner_private' ? 'owner' : (ctx.requester ? `person:${ctx.requester}` : 'shared'),
            subjectId: ctx.requester || null,
            content: String(args.content || ''),
            quote: args.quote ? String(args.quote) : null,
            evidence,
            isMasterSender: ctx.kind === 'owner_private',
            importance: isAnchor ? 5 : 3,
            confidence: hasEvidence ? 0.85 : 0.75,
            anchor: isAnchor ? 1 : 0,
            pinned: isAnchor ? 1 : 0,
            status: (hasEvidence || isAnchor) ? 'active' : 'provisional',
            validFrom: now,
            validTo,
          }, {
            actor: ctx.requester || 'tool',
            context: ctx.chatKey,
            allowWithoutEvidence: !hasEvidence,
            ownerQq: adminQqOf(),
            now,
          });

          if (!isAnchor && KIND_CAPS[kind]) {
            enforceKindCap(db, kind, KIND_CAPS[kind], { now });
          }
          return jsonSafe({ ok: !res.rejected && !res.suppressed, ...res });
        } catch (err) {
          return jsonSafe({ ok: false, error: { code: err?.code || 'ERR_WRITE', message: String(err?.message || err) } });
        }
      },
    });

    bot.registerTool('whale_memory_query', {
      description: '按当前会话权限检索长期记忆（自动过滤私密/信托/过期条目）。',
      parameters: {
        q: { type: 'string', description: '查询词，留空返回重要记忆快照' },
        category: { type: 'string', description: '可选过滤 kind' },
        limit: { type: 'number', description: '返回条数上限（默认 10）' },
      },
      execute: (args = {}) => {
        if (!db || !on()) return jsonSafe({ ok: false, error: { code: 'ERR_DISABLED', message: '记忆未启用' } });
        const ctx = turnCtx(null, 'tool');
        const res = queryMemories(db, ctx, {
          q: String(args.q || ''),
          category: args.category ? String(args.category) : null,
          limit: Number(args.limit) || 10,
        });
        return jsonSafe({ ok: true, count: res.items.length, ...res });
      },
    });

    bot.registerTool('whale_memory_expand', {
      description: '展开单条记忆的逐字证据与修订历史（受同一隐私策略约束）。',
      parameters: {
        id: { type: 'string', description: '记忆条目 id' },
      },
      execute: (args = {}) => {
        if (!db || !on()) return jsonSafe({ ok: false, error: { code: 'ERR_DISABLED', message: '记忆未启用' } });
        const ctx = turnCtx(null, 'tool');
        return jsonSafe(expandMemory(db, ctx, String(args.id || '')));
      },
    });

    bot.registerTool('whale_memory_correct', {
      description: '纠正一条当前会话有权修改的已有记忆：旧条目置为 superseded，新条目生效。',
      parameters: {
        id: { type: 'string', description: '旧记忆 id' },
        correction: { type: 'string', description: '纠正后的内容' },
      },
      execute: (args = {}) => {
        if (!canWrite()) return jsonSafe({ ok: false, error: { code: 'ERR_WRITER_LOCKED', message: '只读模式或总开关关闭' } });
        try {
          const ctx = turnCtx(null, 'tool');
          const res = correctMemory(db, String(args.id || ''), { content: String(args.correction || '') }, {
            actor: ctx.requester || 'tool',
            context: ctx.chatKey,
            ctx,
          });
          return jsonSafe({ ok: true, ...res });
        } catch (err) {
          return jsonSafe({ ok: false, error: { code: err?.code || 'ERR_CORRECT', message: String(err?.message || err) } });
        }
      },
    });

    bot.registerTool('whale_memory_remove', {
      description: '软删除一条当前会话有权删除的记忆并写入墓碑防止复活。',
      parameters: {
        id: { type: 'string', description: '记忆 id' },
      },
      execute: (args = {}) => {
        if (!canWrite()) return jsonSafe({ ok: false, error: { code: 'ERR_WRITER_LOCKED', message: '只读模式或总开关关闭' } });
        const ctx = turnCtx(null, 'tool');
        const res = forgetMemory(db, String(args.id || ''), {
          actor: ctx.requester || 'tool',
          context: ctx.chatKey,
          ctx,
        });
        if (res.error) return jsonSafe({ ok: false, error: res.error });
        return jsonSafe({ ok: Boolean(res.deleted), ...res });
      },
    });

    bot.registerTool('whale_search_history', {
      description: '检索当前会话有权查看的历史聊天原文（信托私聊严格隔离）。',
      parameters: {
        q: { type: 'string', description: '检索关键词' },
        limit: { type: 'number', description: '返回条数上限（默认 10）' },
      },
      execute: (args = {}) => {
        if (!db || !on()) return jsonSafe({ ok: false, error: { code: 'ERR_DISABLED', message: '记忆未启用' } });
        const ctx = turnCtx(null, 'tool');
        const items = searchArchiveMsgs(db, {
          query: String(args.q || ''),
          scope: ctx,
          limit: Number(args.limit) || 10,
        }).map((r) => ({
          id: r.id,
          chatKey: r.chat_key,
          ts: r.ts,
          self: r.is_self,
          sender: r.sender_name,
          text: r.text_short,
        }));
        return jsonSafe({ ok: true, count: items.length, items });
      },
    });

    bot.registerTool('whale_diary_save', {
      description: '保存私聊日记（仅限主人私聊可用）。',
      parameters: {
        date: { type: 'string', description: 'YYYY-MM-DD' },
        text: { type: 'string', description: '日记正文' },
        topics: { type: 'string', description: '可选主题' },
      },
      execute: (args = {}) => {
        if (!canWrite()) return jsonSafe({ ok: false, error: { code: 'ERR_WRITER_LOCKED', message: '只读模式或总开关关闭' } });
        const ctx = turnCtx(null, 'tool');
        if (ctx.kind !== 'owner_private') {
          return jsonSafe({ ok: false, error: { code: 'ERR_PRIVACY_DENY', message: '日记仅限主人私聊保存' } });
        }
        const date = String(args.date || '').trim();
        if (!isDate(date)) return jsonSafe({ ok: false, error: { code: 'ERR_BAD_DATE', message: '非法日期' } });
        const now = Date.now();
        db.prepare(`
          INSERT INTO diary(date, chat_key, topics, text, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(date) DO UPDATE SET
            chat_key = excluded.chat_key,
            text = excluded.text,
            topics = excluded.topics,
            updated_at = excluded.updated_at
        `).run(date, ctx.chatKey, String(args.topics || ''), String(args.text || ''), now, now);
        return jsonSafe({ ok: true, saved: true, date });
      },
    });

    bot.registerTool('whale_memory_graph', {
      description: '导出离线 HTML 记忆网络图文件（不发出站消息）。',
      parameters: {},
      execute: () => {
        if (!db || !on()) return jsonSafe({ ok: false, error: { code: 'ERR_DISABLED', message: '记忆未启用' } });
        const html = buildGraphHtml(db);
        const outPath = path.join(dataDir, 'memory-graph.html');
        fs.writeFileSync(outPath, html, 'utf8');
        return jsonSafe({ ok: true, path: outPath });
      },
    });

    // ── 5) 主人命令（全部 permission='master'，handler 自调 bot.deliver）─
    const reply = async (ev, text) => bot.deliver(ev.chatKey, String(text));

    bot.registerCommand('memory', {
      permission: 'master',
      handler: async (ev) => {
        const ctx = buildAccessContext({ chatKey: ev.chatKey, sender: senderOf(ev, adminQqOf()), purpose: 'recall' });
        const res = queryMemories(db, ctx, { q: '', limit: 15 });
        const body = res.items.length
          ? res.items.map((x) => `• [${x.kind}${x.anchor ? '/锚' : ''}] ${x.text}`).join('\n')
          : '（本会话暂无可见记忆）';
        await reply(ev, `当前可见记忆 ${res.items.length} 条（拒绝 ${res.deniedCount} 条）：\n${body}`);
      },
    });

    bot.registerCommand('memory-health', {
      permission: 'master',
      handler: async (ev) => {
        const c = (sql) => Number(db.prepare(sql).get()?.c || 0);
        const text = [
          `whale-ltm v2 | 策略 ${POLICY_VERSION} | 写锁 ${lock.acquired ? '持有' : '只读'}`,
          `原文归档: ${c('SELECT COUNT(*) AS c FROM archive_msg')} (保护: ${c('SELECT COUNT(*) AS c FROM archive_msg WHERE protected=1')})`,
          `记忆条目: ${c("SELECT COUNT(*) AS c FROM memory_item WHERE status!='deleted'")} (锚点: ${c("SELECT COUNT(*) AS c FROM memory_item WHERE anchor=1 AND status='active'")})`,
          `墓碑: ${c('SELECT COUNT(*) AS c FROM tombstone')} | 审计日志: ${c('SELECT COUNT(*) AS c FROM audit_log')}`,
        ].join('\n');
        await reply(ev, text);
      },
    });

    bot.registerCommand('memory-forget', {
      permission: 'master',
      handler: async (ev, args) => {
        const id = String(args || '').trim();
        if (!id) return reply(ev, '用法：/memory-forget <id>');
        const res = forgetMemory(db, id, { actor: senderOf(ev, adminQqOf()).qq || 'owner', context: ev.chatKey });
        await reply(ev, res.deleted ? `已软删除并写入墓碑：${id}` : `未找到记忆：${id}`);
      },
    });

    bot.registerCommand('memory-purge', {
      permission: 'master',
      handler: async (ev, args) => {
        const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
        const id = parts[0];
        if (!id) return reply(ev, '用法：/memory-purge <id> [--include-raw]');
        const res = purgeMemory(db, id, {
          includeRaw: parts.includes('--include-raw'),
          overflowDir: dataDir,
          actor: senderOf(ev, adminQqOf()).qq || 'owner',
          context: 'admin',
        });
        await reply(ev, res.purged ? `已彻底清除 ${id}（清理原文 ${res.rawDeleted} 条）` : `未找到记忆：${id}`);
      },
    });

    bot.registerCommand('memory-self', {
      permission: 'master',
      handler: async (ev, args) => {
        const raw = String(args || '').trim();
        if (raw.startsWith('set invariant ')) {
          const stmt = raw.slice('set invariant '.length).trim();
          if (!stmt) return reply(ev, '用法：/memory-self set invariant <陈述>');
          upsertSelfModel(db, { layer: 'invariant', kind: 'value', statement: stmt, isOwnerCmd: true, actor: senderOf(ev, adminQqOf()).qq || 'owner' });
          const nav = rebuildSelfNarrative(db);
          return reply(ev, `已写入不变量并重建叙事 v${nav.version}`);
        }
        const nav = getLatestNarrative(db) || rebuildSelfNarrative(db);
        await reply(ev, `自我叙事（私聊）：${nav.private_text || nav.privateText}\n（群聊）：${nav.group_text || nav.groupText}`);
      },
    });

    bot.registerCommand('memory-backup', {
      permission: 'master',
      handler: async (ev) => {
        const bdir = path.join(dataDir, 'backups');
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const out = backupDb(db, path.join(bdir, `memory-${ts}.db`));
        const removed = rotateBackups(bdir, Number(cfgOf().backupKeepDays) || 7);
        await reply(ev, `备份完成：${out}（轮转清理 ${removed} 份）`);
      },
    });

    bot.registerCommand('memory-migrate', {
      permission: 'master',
      handler: async (ev, args) => {
        const src = String(args || '').trim() || path.join(bot.core?.dataDir || process.cwd(), 'whale-memory');
        const rep = migrateFromV06(db, src, { ownerQq: adminQqOf() });
        writeAudit(db, { actor: senderOf(ev, adminQqOf()).qq || 'owner', context: 'admin', action: 'migrate', rule: 'CMD', result: 'ok', detail: rep });
        await reply(ev, `迁移完成：原文 ${rep.archiveMsgs}，印象 ${rep.impressions}，教训 ${rep.lessons}，日记 ${rep.diaries}，边 ${rep.edges}`);
      },
    });

    bot.registerCommand('memory-export', {
      permission: 'master',
      handler: async (ev, args) => {
        const redacted = String(args || '').includes('--redacted');
        const outDir = path.join(dataDir, 'exports', `bundle-${Date.now()}`);
        const manifest = exportBundle(db, outDir, { redacted });
        const c = manifest.counts;
        await reply(
          ev,
          `导出完成（${redacted ? '脱敏仅 L0' : '完整逻辑包'}）：${outDir}\n`
          + `原文 ${c.archive_msg}，记忆 ${c.memory_item}，证据 ${c.memory_evidence}，日记 ${c.diary}，边 ${c.memory_edge}（sha256=${manifest.canonical_sha256.slice(0, 12)}…；整库快照可用 /memory-backup）`,
        );
      },
    });

    bot.registerCommand('memory-import', {
      permission: 'master',
      handler: async (ev, args) => {
        const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
        const srcDir = parts[0];
        if (!srcDir) return reply(ev, '用法：/memory-import <bundleDir> [--apply]');
        const dryRun = !parts.includes('--apply');
        const rep = importBundle(db, srcDir, { dryRun });
        await reply(
          ev,
          `${dryRun ? '预演' : '导入'}完成：记忆新增 ${rep.added}，更新 ${rep.updated}，跳过 ${rep.skipped}，墓碑拦截 ${rep.skippedTombstone}，原文新增 ${rep.archiveMsgs}，日记新增 ${rep.diaries}`,
        );
      },
    });

    bot.registerCommand('memory-graph', {
      permission: 'master',
      handler: async (ev) => {
        const outPath = path.join(dataDir, 'memory-graph.html');
        fs.writeFileSync(outPath, buildGraphHtml(db), 'utf8');
        await reply(ev, `记忆网络已生成：${outPath}`);
      },
    });
  },
};
