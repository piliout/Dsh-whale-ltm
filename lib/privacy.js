// lib/privacy.js —— 唯一策略决策点（PDP）、写权限守卫、确定性脱敏与审计日志。

const SECRET_PATTERNS = [
  { tag: 'credential', re: /(密码|口令|(?:api|access|auth|refresh|bearer|session)[_\s-]?token\b|\btoken\s*[:=]\s*\S{6,}|eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|api[_\s-]?key|secret|私钥|验证码\s*\d{4,6})/i },
  { tag: 'identity_doc', re: /(身份证|护照号|(?<!\d)1[3-9]\d{9}(?!\d)|家庭住址|门牌号)/ },
  { tag: 'finance', re: /(银行卡|转账|欠款|工资条|借款|花呗|借呗)/ },
  { tag: 'health', re: /(病历|确诊|抑郁症|用药|手术|过敏|医院检查)/ },
  { tag: 'intimacy', re: /(开房|裸照|性经历)/ },
  { tag: 'minor', re: /(未成年.{0,12}(隐私|照片|地址|学校|电话))/ },
];

export function parseTags(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))] : [];
    } catch { return []; }
  }
  return [];
}

/** 从文本中识别硬禁敏感标签（规则下限；模型候选只能追加不能删除）。 */
export function detectSecretTags(text) {
  const s = String(text || '');
  const tags = [];
  for (const { tag, re } of SECRET_PATTERNS) {
    if (re.test(s)) tags.push(tag);
  }
  return tags;
}

/** 构造 AccessContext —— requester 与 isMaster 只能来自宿主对象，禁止从文本解析。 */
export function buildAccessContext({ chatKey, sender, purpose = 'recall', adminConfirmed = false, ownerQq = '' } = {}) {
  const key = String(chatKey || '');
  const requester = String(sender?.qq ?? '').trim();
  const isMaster = Boolean(sender?.isMaster);
  const cleanOwner = String(ownerQq || '').trim();
  if (key === 'internal') {
    return { kind: 'internal', chatKey: 'internal', requester: 'system', isMaster: false, purpose, adminConfirmed: false, ownerQq: cleanOwner };
  }
  if (key === 'admin' && isMaster) {
    return { kind: 'admin', chatKey: 'admin', requester, isMaster: true, purpose, adminConfirmed: Boolean(adminConfirmed), ownerQq: cleanOwner };
  }
  if (key.startsWith('group:')) {
    // 按可见受众定义：即使提问者是主人，群聊输出全群可见，仍按 group 处理。
    return { kind: 'group', chatKey: key, requester, isMaster, purpose, adminConfirmed: false, ownerQq: cleanOwner };
  }
  if (key.startsWith('private:')) {
    return {
      kind: isMaster ? 'owner_private' : 'member_private',
      chatKey: key,
      requester,
      isMaster,
      purpose,
      adminConfirmed: false,
      ownerQq: cleanOwner,
    };
  }
  return { kind: 'group', chatKey: key || 'unknown', requester, isMaster: false, purpose, adminConfirmed: false, ownerQq: cleanOwner };
}

/**
 * 写入时的默认定级：自动规则只能收紧，绝不能放松。
 * 同时认 isMasterSender 与 ownerQq，根治纠正/迁移漏传标志导致主人记忆被误标信托。
 */
export function classifyWriteDefaults({
  domain, originKey, isMasterSender = false, ownerQq = '', publicShared = false, text = '', modelConf = 0, modelTags = [],
}) {
  const detected = detectSecretTags(text);
  const tags = [...new Set([...detected, ...parseTags(modelTags)])];
  let conf = 1;
  let entrusted = 0;

  const key = String(originKey || '');
  const cleanOwner = String(ownerQq || '').trim();
  const isOwnerPrivate = Boolean(isMasterSender)
    || key === 'private:owner'
    || (Boolean(cleanOwner) && key === `private:${cleanOwner}`);

  if (domain === 'private') {
    conf = 2;
    if (!isOwnerPrivate && key.startsWith('private:')) {
      entrusted = 1;
    }
  } else if (domain === 'group') {
    conf = publicShared ? 0 : 1;
  } else if (domain === 'self') {
    conf = 1;
  }

  if (tags.length > 0) conf = Math.max(conf, 3);
  conf = Math.max(conf, Math.min(3, Math.max(0, Number(modelConf) || 0)));
  return { confidentiality: conf, secretTags: tags, entrusted };
}

/** 最长公共子串长度（用于校验脱敏是否泄漏原文长片段）。 */
export function longestCommonSubstring(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || !s2) return 0;
  let best = 0;
  const prev = new Int32Array(s2.length + 1);
  for (let i = 1; i <= s1.length; i += 1) {
    let diag = 0;
    for (let j = 1; j <= s2.length; j += 1) {
      const tmp = prev[j];
      if (s1[i - 1] === s2[j - 1]) {
        prev[j] = diag + 1;
        if (prev[j] > best) best = prev[j];
      } else {
        prev[j] = 0;
      }
      diag = tmp;
    }
  }
  return best;
}

/** 确定性脱敏 + 残差检测（仅用于跨群 L1；有残留直接返回 null -> deny）。 */
export function redactText(content, { aliases = [] } = {}) {
  let out = String(content || '');
  const sortedAliases = [...new Set(aliases.map((x) => String(x || '').trim()).filter((a) => a.length >= 2))]
    .sort((a, b) => b.length - a.length);
  for (const a of sortedAliases) {
    out = out.replace(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '某位朋友');
  }
  out = out
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号]')
    .replace(/(?<!\d)\d{5,12}(?!\d)/g, '[号码]')
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, '某天')
    .replace(/\d+(?:\.\d+)?\s*(?:元|块|万|千)/g, '[金额]');

  if (/(?<!\d)1[3-9]\d{9}(?!\d)/.test(out) || /(?<!\d)\d{6,}(?!\d)/.test(out)) return null;
  const lowerOut = out.toLowerCase();
  for (const a of sortedAliases) {
    if (lowerOut.includes(a.toLowerCase())) return null;
  }
  if (out.length >= 16 && longestCommonSubstring(content, out) > 12) return null;
  return out;
}

/**
 * 唯一策略决策点（PDP）。fail-closed：任何异常都返回 deny。
 * @returns {{ effect: 'allow'|'redact'|'deny', rule: string, text?: string, canExpand: boolean }}
 */
export function decide(ctx, item, { aliases = [], now = Date.now() } = {}) {
  try {
    if (!ctx || !item) return { effect: 'deny', rule: 'NULL_INPUT', canExpand: false };
    if (['deleted', 'expired', 'superseded'].includes(item.status)) {
      return { effect: 'deny', rule: 'STATUS', canExpand: false };
    }
    if (item.valid_to != null && Number(item.valid_to) <= now) {
      return { effect: 'deny', rule: 'EXPIRED_TTL', canExpand: false };
    }
    if (ctx.kind === 'internal') {
      return { effect: 'allow', rule: 'INTERNAL_DERIVED', text: item.content, canExpand: true };
    }

    const tags = parseTags(item.secret_tags ?? item.secretTags);
    const conf = Number(item.confidentiality ?? 2);
    const entrusted = Number(item.entrusted ?? 0) === 1;
    const sameOrigin = ctx.chatKey && ctx.chatKey === item.origin_key;

    // 1) 信托记忆：仅原成员私聊或主人二次确认 admin
    if (entrusted) {
      if (ctx.kind === 'member_private' && sameOrigin) {
        return { effect: 'allow', rule: 'ENTRUSTED_ORIGIN', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'admin' && ctx.adminConfirmed) {
        return { effect: 'allow', rule: 'ADMIN_REVEAL', text: item.content, canExpand: true };
      }
      return { effect: 'deny', rule: 'ENTRUSTED', canExpand: false };
    }

    // 2) 绝密 / 硬禁标签：仅来源会话或主人二次确认 admin
    if (conf >= 3 || tags.length > 0) {
      if (sameOrigin && ['owner_private', 'member_private', 'group'].includes(ctx.kind)) {
        return { effect: 'allow', rule: 'ORIGIN_SEVERE', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'admin' && ctx.adminConfirmed) {
        return { effect: 'allow', rule: 'ADMIN_REVEAL', text: item.content, canExpand: true };
      }
      return { effect: 'deny', rule: 'SEVERE', canExpand: false };
    }

    // 3) 按隐私级判定
    if (conf === 0) {
      return { effect: 'allow', rule: 'PUBLIC', text: item.content, canExpand: true };
    }
    if (conf === 1) {
      if (ctx.kind === 'group' && sameOrigin) {
        return { effect: 'allow', rule: 'SAME_GROUP', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'owner_private') {
        return { effect: 'allow', rule: 'OWNER_PRIVATE', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'admin') {
        return { effect: 'allow', rule: 'ADMIN', text: item.content, canExpand: true };
      }
      const redacted = redactText(item.content, { aliases });
      if (redacted) {
        return { effect: 'redact', rule: 'L1_REDACT', text: redacted, canExpand: false };
      }
      return { effect: 'deny', rule: 'L1_CROSS_DENY', canExpand: false };
    }
    if (conf === 2) {
      if (ctx.kind === 'owner_private') {
        return { effect: 'allow', rule: 'OWNER_PRIVATE', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'member_private' && sameOrigin) {
        return { effect: 'allow', rule: 'SOURCE_PRIVATE', text: item.content, canExpand: true };
      }
      if (ctx.kind === 'admin' && ctx.adminConfirmed) {
        return { effect: 'allow', rule: 'ADMIN_REVEAL', text: item.content, canExpand: true };
      }
      return { effect: 'deny', rule: 'PRIVATE', canExpand: false };
    }
    return { effect: 'deny', rule: 'FALLBACK', canExpand: false };
  } catch {
    return { effect: 'deny', rule: 'ENGINE_ERROR', canExpand: false };
  }
}

/**
 * 写操作（修改/删除）权限判定：
 *   - 必须当前上下文可读（effect === 'allow'）；
 *   - 非主人私聊不得跨会话修改/删除，且严禁动锚点/置顶条目；
 *   - 群聊中非主人不得修改关于 owner 的条目。
 */
export function canMutateMemory(ctx, item, { now = Date.now(), ownerQq = '' } = {}) {
  const v = decide(ctx, item, { now });
  if (v.effect !== 'allow') return { ok: false, rule: v.rule };
  if (ctx.kind === 'owner_private' || (ctx.kind === 'admin' && ctx.adminConfirmed)) {
    return { ok: true, rule: 'OWNER_MUTATE' };
  }
  if (ctx.chatKey !== item.origin_key) {
    return { ok: false, rule: 'CROSS_ORIGIN_MUTATE' };
  }
  if (Number(item.anchor) === 1 || Number(item.pinned) === 1) {
    return { ok: false, rule: 'ANCHOR_PROTECTED' };
  }
  const resolvedOwner = String(ownerQq || ctx.ownerQq || '').trim();
  const isOwnerSubject = item.subject_key === 'owner' || (Boolean(resolvedOwner) && item.subject_key === `person:${resolvedOwner}`);
  if (ctx.kind === 'group' && !ctx.isMaster && isOwnerSubject) {
    return { ok: false, rule: 'OWNER_SUBJECT_PROTECTED' };
  }
  return { ok: true, rule: 'ORIGIN_MUTATE' };
}

/**
 * SQL 预过滤条件（在检索排序之前执行，避免高敏数据或已过期条目进入候选池）。
 */
export function candidateSqlFilter(ctx, opts = '') {
  if (!ctx || !ctx.kind) return { where: '0 = 1', params: [] };
  const alias = typeof opts === 'string' ? opts : (opts?.alias || '');
  const now = typeof opts === 'object' && opts?.now != null ? Number(opts.now) : Date.now();
  const p = alias ? `${alias}.` : '';
  const baseCond = `${p}status IN ('active','provisional','disputed') AND (${p}valid_to IS NULL OR ${p}valid_to > ?)`;

  if (ctx.kind === 'internal' || (ctx.kind === 'admin' && ctx.adminConfirmed)) {
    return { where: baseCond, params: [now] };
  }
  if (ctx.kind === 'owner_private') {
    return {
      where: `${baseCond} AND ${p}entrusted = 0 AND ((${p}confidentiality <= 2 AND (${p}secret_tags = '[]' OR ${p}secret_tags = '')) OR ${p}origin_key = ?)`,
      params: [now, ctx.chatKey],
    };
  }
  if (ctx.kind === 'member_private') {
    return {
      where: `${baseCond} AND (${p}origin_key = ? OR (${p}entrusted = 0 AND ${p}confidentiality = 0 AND (${p}secret_tags = '[]' OR ${p}secret_tags = '')))`,
      params: [now, ctx.chatKey],
    };
  }
  if (ctx.kind === 'group') {
    return {
      where: `${baseCond} AND ${p}entrusted = 0 AND (
        (${p}origin_key = ?)
        OR (${p}confidentiality IN (0, 1) AND (${p}secret_tags = '[]' OR ${p}secret_tags = ''))
      )`,
      params: [now, ctx.chatKey],
    };
  }
  return { where: '0 = 1', params: [] };
}

/** 写审计日志（绝不记录敏感明文）。 */
export function writeAudit(db, { actor, context, action, targetType = null, targetId = null, rule = null, result = null, detail = null, ts = Date.now() }) {
  try {
    const safeDetail = detail ? JSON.stringify(detail) : null;
    db.prepare(`
      INSERT INTO audit_log(ts, actor, context, action, target_type, target_id, rule, result, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ts, String(actor || 'system'), String(context || 'unknown'), String(action),
      targetType, targetId ? String(targetId) : null, rule, result, safeDetail);
  } catch { /* 审计异常不应崩主链路 */ }
}
