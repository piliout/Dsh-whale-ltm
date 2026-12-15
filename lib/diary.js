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

export function buildDiaryPrompt(date, transcript) {
  return [
    `下面是 ${date} 这一天你和主人的私聊原话（可能经过筛选，时间在每行开头）。`,
    '请用第一人称写这一天的日记。',
    '要求：180~260 字；只输出日记正文，不要标题、不要解释、不要逐条复述；',
    '按时间顺序写具体发生的事、当时的感受和记住的约定，语气就是平时的你。',
    '',
    transcript,
  ].join('\n');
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
