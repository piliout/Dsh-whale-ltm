// lib/diary.js —— 严格日期校验（拒绝 2026-02-30 等会被 Date 自动滚动的非法日期）。

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(value) {
  const s = String(value ?? '').trim();
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
