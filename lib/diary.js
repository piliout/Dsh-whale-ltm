// lib/diary.js —— 严格日期校验 + 可选 Markdown 日记镜像（兼容旧版 D:/工作区/鲸宝日记 目录结构）。

import fs from 'node:fs';
import path from 'node:path';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(value) {
  const s = String(value ?? '').trim();
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function stripDiaryFrontmatter(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  return /^---\r?\n[\s\S]*?\r?\n---/.test(s)
    ? s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
    : s.trim();
}

export function mirrorDiaryFile(diaryDir, date, { key = '', topics = '', text = '', writtenAt = Date.now() } = {}) {
  const base = String(diaryDir || '').trim();
  if (!base || !isDate(date)) return { ok: false };
  const [y, m] = date.split('-');
  const file = path.join(base, `${y}-${m}`, `${date}-私聊.md`);
  const body = stripDiaryFrontmatter(text);
  const head = ['---', `date: ${date}`];
  if (key) head.push(`key: ${key}`);
  if (topics) head.push(`topics: ${topics}`);
  if (writtenAt) head.push(`writtenAt: ${Number(writtenAt)}`);
  head.push('---', '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${head.join('\n')}\n${body}\n`, 'utf8');
  return { ok: true, file };
}
