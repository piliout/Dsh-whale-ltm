// lib/diary.js —— 严格日期校验、Markdown 日记镜像、日记检索与自动日记纯逻辑层。

import fs from 'node:fs';
import path from 'node:path';
import { extractSearchTerms, termWeight } from './archive.js';

export const DIARY_KEYWORDS = [
  '约定', '答应', '说好', '以后', '别再', '不要', '记住', '记着', '喜欢', '讨厌',
  '生气', '难受', '委屈', '开心', '生日', '周末', '明天', '下次', '一起', '回来',
  '晚安', '想你', '陪我', '道歉', '对不起', '纠正', '改', '规则', '日记', '记忆',
  '名字', '答应我', '别忘了',
];

export const DIARY_MOODS = ['生气', '难受', '委屈', '开心', '闷', '累', '怕', '心疼', '高兴', '烦'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(value) {
  const s = String(value ?? '').trim();
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function addDays(date, n = 1) {
  if (!isDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + Number(n) * 86400000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** ISO 星期几（1=周一 … 7=周日），非法日期返回 0。 */
export function dayOfWeekIso(date) {
  if (!isDate(date)) return 0;
  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

/** ISO 8601 周键（YYYY-Www），用于周复盘幂等去重与自我叙事槽位。 */
export function isoWeekKey(date) {
  if (!isDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

const DTF_CACHE = new Map();

function getDtf(kind, timeZone) {
  const rawTz = String(timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  const key = `${kind}:${rawTz}`;
  const cached = DTF_CACHE.get(key);
  if (cached) return cached;
  const make = (tz) => {
    if (kind === 'full') {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
    }
    if (kind === 'hm') {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      });
    }
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    });
  };
  let fmt;
  try {
    fmt = make(rawTz);
  } catch {
    fmt = make('Asia/Shanghai');
  }
  DTF_CACHE.set(key, fmt);
  return fmt;
}

export function tzOffsetMs(timeZone, at) {
  const ts = Number(at);
  if (!Number.isFinite(ts)) return 0;
  const whole = ts - (ts % 1000);
  const dtf = getDtf('full', timeZone);
  const p = {};
  for (const part of dtf.formatToParts(new Date(whole))) p[part.type] = part.value;
  const hour = Number(p.hour) % 24;
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
  return asUTC - whole;
}

export function dayStartMs(date, timeZone = 'Asia/Shanghai') {
  if (!isDate(date)) return NaN;
  const midnightUTC = Date.parse(`${date}T00:00:00Z`);
  const first = midnightUTC - tzOffsetMs(timeZone, midnightUTC);
  return midnightUTC - tzOffsetMs(timeZone, first);
}

export function dayRange(date, timeZone = 'Asia/Shanghai') {
  if (!isDate(date)) return [NaN, NaN];
  return [dayStartMs(date, timeZone), dayStartMs(addDays(date, 1), timeZone)];
}

export function formatHm(ts, timeZone = 'Asia/Shanghai') {
  return getDtf('hm', timeZone).format(new Date(Number(ts) || Date.now()));
}

export function formatDay(ts = Date.now(), timeZone = 'Asia/Shanghai') {
  return getDtf('day', timeZone).format(new Date(ts));
}

const shorten = (s, clip) => (s.length <= clip ? s : `${s.slice(0, clip)}…`);

export function selectTranscript(msgs, { maxChars = 8000, timeZone = 'Asia/Shanghai', clip = 300 } = {}) {
  const list = (Array.isArray(msgs) ? msgs : [])
    .map((m) => ({
      t: Number(m?.t) || 0,
      self: !!m?.self,
      text: String(m?.text ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((m) => m.text);
  if (!list.length) return { text: '', count: 0, picked: 0 };

  const lines = list.map((m) => `${formatHm(m.t, timeZone)} ${m.self ? '我' : '他'}：${shorten(m.text, clip)}`);
  const totalChars = lines.reduce((n, l) => n + l.length + 1, 0);
  if (totalChars <= maxChars) {
    return { text: lines.join('\n'), count: list.length, picked: list.length };
  }

  const score = list.map((m) => {
    let sc = 0;
    for (const k of DIARY_KEYWORDS) if (m.text.includes(k)) sc += 3;
    for (const k of DIARY_MOODS) if (m.text.includes(k)) sc += 2;
    if (/[？?]/.test(m.text)) sc += 2;
    if (m.text.length >= 40) sc += 1;
    if (!m.self) sc += 1;
    return sc;
  });

  const keep = new Set();
  const byHour = new Map();
  lines.forEach((line, i) => {
    const h = line.slice(0, 2);
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(i);
  });
  for (const idxs of byHour.values()) {
    if (!idxs.length) continue;
    keep.add(idxs[0]);
    keep.add(idxs[idxs.length - 1]);
  }
  for (let i = Math.max(0, list.length - 20); i < list.length; i += 1) keep.add(i);

  const headTemplate = `（当天共 ${list.length} 条，按重要度筛选后保留 ${list.length} 条）`;
  const bodyBudget = Math.max(0, maxChars - headTemplate.length - 1);
  let used = 0;
  const chosen = new Set();
  const add = (i) => {
    if (chosen.has(i)) return true;
    const len = lines[i].length + 1;
    if (used + len > bodyBudget) return false;
    chosen.add(i);
    used += len;
    return true;
  };
  for (const i of keep) add(i);
  const ranked = list.map((_, i) => i).sort((a, b) => score[b] - score[a] || b - a);
  for (const i of ranked) {
    if (used >= bodyBudget) break;
    add(i);
  }

  const picked = [...chosen].sort((a, b) => a - b);
  const head = `（当天共 ${list.length} 条，按重要度筛选后保留 ${picked.length} 条）`;
  return { text: [head, ...picked.map((i) => lines[i])].join('\n'), count: list.length, picked: picked.length };
}

export function buildDiaryPrompt(date, transcript, { existingDraft = '' } = {}) {
  const draft = stripDiaryFrontmatter(existingDraft).slice(0, 1200).trim();
  return [
    `下面是 ${date} 这一天你和主人的私聊原话（可能经过筛选，时间在每行开头）。`,
    '请用第一人称写这一天的日记。',
    '要求：按当天内容丰俭写 180~450 字（平淡日常简写，聊得深或有重要事就写透，不硬凑字数）；只输出日记正文，不要标题、不要解释、不要逐条复述；',
    '按时间顺序写具体发生的事、当时的感受和记住的约定，语气就是平时的你。',
    '',
    ...(draft ? [
      '（白天你曾随手写过一版草稿，请把其中的真实感受和细节自然融入今天的完整日记，不要丢掉晚间新发生的事）：',
      draft,
      '',
      '【全天私聊原话】',
    ] : []),
    transcript,
  ].join('\n');
}

export const DISTILL_ALLOWED_KINDS = new Set(['preference', 'fact', 'lesson', 'commitment', 'relationship', 'topic', 'boundary', 'thought']);

export function buildDistillPrompt(date, transcript, { maxItems = 4 } = {}) {
  const limit = Math.max(1, Math.min(10, Number(maxItems) || 4));
  return [
    `下面是 ${date} 你和主人的私聊原话（仅私聊域，时间在每行开头）。`,
    `请从中提炼 0 到 ${limit} 条真正值得长期记住的“一起过日子”核心信息（宁缺毋滥）：`,
    '- preference：主人的喜好、习惯、作息、忌口',
    '- fact：主人生活近况或重要事实',
    '- lesson：主人纠正过你的表达方式或行为教训',
    '- commitment：有明确待办/时间、会完成或过期的约定/计划（若有明确日期请填 dueDate 为 YYYY-MM-DD）',
    '- relationship：长期誓言、关系锚点或彼此定位（如“每年冬天都在身边”“把你算家人”，别放进 commitment）',
    '- boundary：主人明确表达的边界或忌讳',
    '- topic：未完待续的重要共同话题',
    '- thought：明天适合主动找主人聊起的一个自然念头（最多 1 条，基于当天真聊过的事，别编造）',
    '要求：忽略早安晚安、问候寒暄、无实质信息的水话，也不要臆测；没有值得长期保留的就输出 []。',
    '严格只输出 JSON 数组，不要解释或多余文字：',
    '[{"kind":"preference|fact|lesson|commitment|relationship|topic|boundary|thought","content":"一句话清晰陈述（6~100字）","dueDate":"","quote":"原话中佐证该条的短句片段"}]',
    '',
    transcript,
  ].join('\n');
}

export function parseDistillItems(rawText, { maxItems = 4 } = {}) {
  const cap = Math.max(1, Math.min(10, Number(maxItems) || 4));
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trim();
  const l = cleaned.indexOf('[');
  const r = cleaned.lastIndexOf(']');
  if (l < 0 || r <= l) return [];
  let arr;
  try {
    arr = JSON.parse(cleaned.slice(l, r + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  let thoughtCount = 0;
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue;
    const kind = String(x.kind || '').trim();
    if (!DISTILL_ALLOWED_KINDS.has(kind)) continue;
    if (kind === 'thought') {
      if (thoughtCount >= 1) continue;
      thoughtCount += 1;
    }
    const content = String(x.content || '').replace(/\s+/g, ' ').trim();
    if (content.length < 6 || content.length > 120) continue;
    const norm = content.toLowerCase().replace(/\s+/g, '');
    if (seen.has(norm)) continue;
    seen.add(norm);
    const dueDate = isDate(x.dueDate) ? String(x.dueDate).trim() : '';
    const quote = String(x.quote || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({ kind, content, dueDate, quote });
    if (out.length >= cap) break;
  }
  return out;
}

export function matchQuoteMsg(msgs, quote) {
  const q = String(quote || '').trim();
  if (q.length < 2 || !Array.isArray(msgs)) return null;
  for (const m of msgs) {
    const id = Number(m?.id);
    if (!(id > 0)) continue;
    if (String(m?.text || '').includes(q)) return { msgId: id, quote: q };
  }
  return null;
}

export function stripDiaryFrontmatter(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  return /^---\r?\n[\s\S]*?\r?\n---/.test(s)
    ? s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
    : s.trim();
}

export function extractDiaryFirstLine(text, maxLen = 80) {
  const clean = stripDiaryFrontmatter(text).replace(/[ \t\r]+/g, ' ').trim();
  if (!clean) return '';
  const m = clean.match(/^[^\n。！？!?]+(?:[。！？!?])?/);
  const first = (m ? m[0] : clean).replace(/\s+/g, ' ').trim();
  return first.length <= maxLen ? first : `${first.slice(0, maxLen)}…`;
}

function excerptDiary(text, terms) {
  const body = stripDiaryFrontmatter(text).replace(/\s+/g, ' ').trim();
  if (!body) return '';
  const lower = body.toLowerCase();
  let hitIdx = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx !== -1 && (hitIdx === -1 || idx < hitIdx)) hitIdx = idx;
  }
  if (hitIdx === -1) return shorten(body, 180);
  const start = Math.max(0, hitIdx - 60);
  const end = Math.min(body.length, start + 180);
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`;
}

export function searchDiaries(db, { q = '', from = '', to = '', limit = 30 } = {}) {
  const cap = Math.max(1, Math.min(100, Number(limit) || 30));
  const where = [];
  const params = [];
  const cleanFrom = String(from || '').trim();
  const cleanTo = String(to || '').trim();
  if (cleanFrom && isDate(cleanFrom)) {
    where.push('date >= ?');
    params.push(cleanFrom);
  }
  if (cleanTo && isDate(cleanTo)) {
    where.push('date <= ?');
    params.push(cleanTo);
  }

  const query = String(q || '').trim();
  if (!query) {
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT date, topics, text, updated_at FROM diary ${whereSql} ORDER BY date DESC LIMIT ?`)
      .all(...params, cap);
    return rows.map((d) => ({
      date: d.date,
      topics: d.topics || '',
      text: d.text,
      updated_at: d.updated_at,
      excerpt: shorten(stripDiaryFrontmatter(d.text).replace(/\s+/g, ' ').trim(), 180),
    }));
  }

  const { ftsTerms, likeTerms } = extractSearchTerms(query);
  const allTerms = [...new Set([...ftsTerms, ...likeTerms])];
  const contentTerms = allTerms.filter((t) => termWeight(t) >= 1);
  const terms = contentTerms.length > 0 ? contentTerms : (allTerms.length > 0 ? allTerms : [query]);

  const esc = (t) => String(t).replace(/[\\%_]/g, '\\$&');
  const scoreParts = terms.map(() => "(CASE WHEN text LIKE ? ESCAPE '\\' OR topics LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)");
  const orParts = terms.map(() => "(text LIKE ? ESCAPE '\\' OR topics LIKE ? ESCAPE '\\')");
  const termParams = [];
  for (const t of terms) {
    const pat = `%${esc(t)}%`;
    termParams.push(pat, pat);
  }

  const whereSql = [...where, `(${orParts.join(' OR ')})`].join(' AND ');
  const rows = db.prepare(`
    SELECT date, topics, text, updated_at, (${scoreParts.join(' + ')}) AS hit_count
    FROM diary
    WHERE ${whereSql}
    ORDER BY hit_count DESC, date DESC
    LIMIT ?
  `).all(...termParams, ...params, ...termParams, cap);

  return rows.map((d) => ({
    date: d.date,
    topics: d.topics || '',
    text: d.text,
    updated_at: d.updated_at,
    excerpt: excerptDiary(d.text, terms),
  }));
}

export function mirrorDiaryFile(diaryDir, date, { key = '', topics = '', text = '', writtenAt = Date.now() } = {}) {
  const base = String(diaryDir || '').trim();
  if (!base || !isDate(date)) return { ok: false };
  const [y, m] = date.split('-');
  const file = path.join(base, `${y}-${m}`, `${date}-私聊.md`);
  const body = stripDiaryFrontmatter(text);
  const cleanKey = String(key || '').replace(/[\r\n]+/g, ' ').trim();
  const cleanTopics = String(topics || '').replace(/[\r\n]+/g, ' ').trim();
  const head = ['---', `date: ${date}`];
  if (cleanKey) head.push(`key: ${cleanKey}`);
  if (cleanTopics) head.push(`topics: ${cleanTopics}`);
  if (writtenAt) head.push(`writtenAt: ${Number(writtenAt)}`);
  head.push('---', '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${head.join('\n')}\n${body}\n`, 'utf8');
  return { ok: true, file };
}

export function buildWeeklyReviewPrompt(endDate, diaries, { maxMemories = 5 } = {}) {
  const memLimit = Math.max(1, Math.min(10, Number(maxMemories) || 5));
  const entries = (Array.isArray(diaries) ? diaries : [])
    .filter((d) => isDate(d?.date) && String(d?.text || '').trim())
    .map((d) => `【${d.date}】\n${shorten(stripDiaryFrontmatter(d.text).replace(/\s+/g, ' ').trim(), 1200)}`);
  return [
    `下面是截至 ${endDate} 最近一周你和主人的私聊日记（仅私聊域）。`,
    '请做一次“一起过日子”的周度复盘与跨天提炼，只输出严格 JSON 对象，不要解释或多余文字：',
    '{',
    '  "summary": "260~550字第一人称周复盘：这周共同经历的主线、主人的状态变化和重要节点（按实际内容丰俭展开，不硬凑字数）",',
    '  "narrativeLine": "不超过60字的一句话本周状态浓缩（写入自我叙事）",',
    '  "followUps": [{"content": "0~3条下周值得顺嘴关心或回访的未完小事（6~80字）", "dueDate": "可选YYYY-MM-DD，无明确日期留空"}],',
    '  "proposals": ["0~2条给主人拍板的自我迭代小建议（聊天习惯/边界/想要的新能力，<=80字，没有就空数组）"],',
    `  "memories": [{"kind": "preference|fact|lesson|commitment|topic|boundary", "content": "0~${memLimit}条跨天沉淀的值得长期记住的核心信息（6~100字，宁缺毋滥）", "dueDate": ""}]`,
    '}',
    '要求：不编造日记里没发生的事；日常寒暄和已完结小事不要硬塞进 memories 或 followUps。',
    '',
    entries.join('\n\n'),
  ].join('\n');
}

export function parseWeeklyReview(rawText, { maxMemories = 5, maxFollowUps = 3, maxProposals = 2 } = {}) {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trim();
  const l = cleaned.indexOf('{');
  const r = cleaned.lastIndexOf('}');
  if (l < 0 || r <= l) return null;
  let obj;
  try {
    obj = JSON.parse(cleaned.slice(l, r + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const summary = String(obj.summary || '').replace(/\r/g, '').trim().slice(0, 2400);
  if (summary.length < 20) return null;
  const narrativeRaw = String(obj.narrativeLine || '').replace(/\s+/g, ' ').trim();
  const narrativeLine = shorten(narrativeRaw || extractDiaryFirstLine(summary, 60), 70);

  const normKey = (s) => s.toLowerCase().replace(/\s+/g, '');

  const followUps = [];
  const seenFu = new Set();
  for (const x of Array.isArray(obj.followUps) ? obj.followUps : []) {
    const content = String(typeof x === 'string' ? x : x?.content || '').replace(/\s+/g, ' ').trim();
    if (content.length < 6 || content.length > 100) continue;
    const k = normKey(content);
    if (seenFu.has(k)) continue;
    seenFu.add(k);
    const dueDate = typeof x === 'object' && isDate(x?.dueDate) ? String(x.dueDate).trim() : '';
    followUps.push({ content, dueDate });
    if (followUps.length >= maxFollowUps) break;
  }

  const proposals = [];
  const seenProp = new Set();
  for (const x of Array.isArray(obj.proposals) ? obj.proposals : []) {
    const text = String(x || '').replace(/\s+/g, ' ').trim();
    if (text.length < 4 || text.length > 120) continue;
    const k = normKey(text);
    if (seenProp.has(k)) continue;
    seenProp.add(k);
    proposals.push(text);
    if (proposals.length >= maxProposals) break;
  }

  const memories = [];
  const seenMem = new Set();
  const memCap = Math.max(1, Math.min(10, Number(maxMemories) || 5));
  for (const x of Array.isArray(obj.memories) ? obj.memories : []) {
    if (!x || typeof x !== 'object') continue;
    const kind = String(x.kind || '').trim();
    if (!DISTILL_ALLOWED_KINDS.has(kind)) continue;
    const content = String(x.content || '').replace(/\s+/g, ' ').trim();
    if (content.length < 6 || content.length > 120) continue;
    const k = normKey(content);
    if (seenMem.has(k)) continue;
    seenMem.add(k);
    const dueDate = isDate(x.dueDate) ? String(x.dueDate).trim() : '';
    memories.push({ kind, content, dueDate });
    if (memories.length >= memCap) break;
  }

  return { summary, narrativeLine, followUps, proposals, memories };
}

export function mirrorWeeklyFile(diaryDir, endDate, {
  weekKey = '', startDate = '', diaryDates = [], summary = '', followUps = [], proposals = [], memories = [], writtenAt = Date.now(),
} = {}) {
  const base = String(diaryDir || '').trim();
  if (!base || !isDate(endDate)) return { ok: false };
  const [y, m] = endDate.split('-');
  const file = path.join(base, `${y}-${m}`, `${endDate}-周复盘.md`);
  const head = [
    '---',
    `type: weekly-review`,
    `week: ${weekKey || isoWeekKey(endDate)}`,
    `range: ${startDate || addDays(endDate, -6)} ~ ${endDate}`,
    `diaries: ${Array.isArray(diaryDates) ? diaryDates.join(', ') : ''}`,
    `writtenAt: ${Number(writtenAt)}`,
    '---',
    '',
  ];
  const sections = [`## 本周复盘（${startDate || addDays(endDate, -6)} ~ ${endDate}）`, '', summary.trim()];
  if (followUps.length) {
    sections.push('', '## 下周牵挂与回访', '', ...followUps.map((f) => `- ${f.content}${f.dueDate ? `（${f.dueDate}）` : ''}`));
  }
  if (memories.length) {
    sections.push('', '## 跨天沉淀记忆', '', ...memories.map((it) => `- [${it.kind}] ${it.content}${it.dueDate ? `（${it.dueDate}）` : ''}`));
  }
  if (proposals.length) {
    sections.push('', '## 自我迭代小建议（待主人拍板）', '', ...proposals.map((p) => `- ${p}`));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${head.join('\n')}${sections.join('\n')}\n`, 'utf8');
  return { ok: true, file };
}
