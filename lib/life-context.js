// lib/life-context.js —— 主人私聊专用低成本现实世界上下文（公农历/节假日/二十四节气、作息熬夜与久别信号、近期在忙话题、零 Key 天气缓存）。

import { isDate, addDays, dayStartMs, formatDay, formatHm } from './diary.js';

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const GREGORIAN_HOLIDAYS = {
  '01-01': '元旦',
  '02-14': '情人节',
  '05-01': '劳动节',
  '10-01': '国庆节',
  '12-24': '平安夜',
  '12-25': '圣诞节',
  '12-31': '跨年夜',
};

// 2000–2099 二十四节气 C 值表（太阳黄经近似算法）
const SOLAR_TERMS_21C = [
  ['小寒', 1, 5.4055, [2019, -1]], ['大寒', 1, 20.12, [2082, 1]],
  ['立春', 2, 3.87, []],           ['雨水', 2, 18.73, [2026, -1]],
  ['惊蛰', 3, 5.63, []],           ['春分', 3, 20.646, [2084, 1]],
  ['清明', 4, 4.81, []],           ['谷雨', 4, 20.1, []],
  ['立夏', 5, 5.52, [2008, 1]],    ['小满', 5, 21.04, [2008, 1]],
  ['芒种', 6, 5.678, []],          ['夏至', 6, 21.37, []],
  ['小暑', 7, 7.108, [2016, 1]],   ['大暑', 7, 22.83, []],
  ['立秋', 8, 7.5, [2002, 1]],     ['处暑', 8, 23.13, []],
  ['白露', 9, 7.646, []],          ['秋分', 9, 23.042, [2089, 1]],
  ['寒露', 10, 8.318, []],         ['霜降', 10, 23.438, [2089, 1]],
  ['立冬', 11, 7.438, [2089, 1]],  ['小雪', 11, 22.36, []],
  ['大雪', 12, 7.18, []],          ['冬至', 12, 21.94, [2021, -1]],
];

const MAJOR_LOOKAHEAD_TERMS = new Set([
  '立春', '清明', '立夏', '夏至', '立秋', '秋分', '立冬', '冬至', '大寒', '大暑',
]);

const SOLAR_TERMS_CACHE = new Map();

function solarTermsOfYear(year) {
  const cached = SOLAR_TERMS_CACHE.get(year);
  if (cached) return cached;
  const map = new Map();
  if (year >= 2000 && year <= 2099) {
    const y = year % 100;
    const leap = Math.floor((y - 1) / 4);
    const janFebLeap = Math.floor(y / 4);
    for (const [name, m, c, adj] of SOLAR_TERMS_21C) {
      let day = Math.floor(y * 0.2422 + c) - (m <= 2 ? janFebLeap : leap);
      for (let i = 0; i < adj.length; i += 2) {
        if (adj[i] === year) day += adj[i + 1];
      }
      map.set(`${year}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`, name);
    }
  }
  SOLAR_TERMS_CACHE.set(year, map);
  return map;
}

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function formatLunarDay(dayNum) {
  const n = Number(dayNum);
  if (!Number.isInteger(n) || n < 1 || n > 30) return '';
  if (n <= 10) return `初${CN_DIGITS[n]}`;
  if (n < 20) return `十${CN_DIGITS[n - 10]}`;
  if (n === 20) return '二十';
  if (n < 30) return `廿${CN_DIGITS[n - 20]}`;
  return '三十';
}

function parseChineseNum(str) {
  const s = String(str || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '初十' || s === '十') return 10;
  if (s === '二十') return 20;
  if (s === '三十') return 30;
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s.startsWith('初') && map[s[1]]) return map[s[1]];
  if (s.startsWith('十') && map[s[1]]) return 10 + map[s[1]];
  if ((s.startsWith('廿') || s.startsWith('二十')) && map[s.slice(-1)]) return 20 + map[s.slice(-1)];
  return NaN;
}

const LUNAR_DTF_CACHE = new Map();

function getLunarInfo(dateStr, timeZone = 'Asia/Shanghai') {
  if (!isDate(dateStr)) return { month: '', day: NaN, text: '' };
  const tz = String(timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  let dtf = LUNAR_DTF_CACHE.get(tz);
  if (!dtf) {
    try {
      dtf = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone: tz, month: 'long', day: 'numeric' });
    } catch {
      dtf = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric' });
    }
    LUNAR_DTF_CACHE.set(tz, dtf);
  }
  // 取当日中午，避免时区切换或午夜边界导致农历日期偏移
  const noonMs = dayStartMs(dateStr, tz) + 12 * 3600_000;
  let month = '';
  let rawDay = '';
  try {
    const parts = dtf.formatToParts(new Date(noonMs));
    month = parts.find((p) => p.type === 'month')?.value || '';
    rawDay = parts.find((p) => p.type === 'day')?.value || '';
  } catch {
    return { month: '', day: NaN, text: '' };
  }
  const day = parseChineseNum(rawDay);
  const dayText = formatLunarDay(day);
  const normMonth = month === '一月' ? '正月' : (month === '十二月' ? '腊月' : month);
  return {
    month: normMonth,
    day,
    text: normMonth && dayText ? `农历${normMonth}${dayText}` : '',
  };
}

function eventsOnDate(dateStr, { timeZone = 'Asia/Shanghai', offset = 0 } = {}) {
  const out = [];
  const mmdd = dateStr.slice(5);
  if (GREGORIAN_HOLIDAYS[mmdd]) out.push(GREGORIAN_HOLIDAYS[mmdd]);

  const lunar = getLunarInfo(dateStr, timeZone);
  const nextLunar = getLunarInfo(addDays(dateStr, 1), timeZone);
  if (nextLunar.month === '正月' && nextLunar.day === 1) {
    out.push('除夕');
  } else if (lunar.month === '正月' && lunar.day === 1) {
    out.push('春节');
  } else if (offset === 0 && lunar.month === '正月' && (lunar.day === 2 || lunar.day === 3)) {
    out.push('春节假期');
  } else if (lunar.month === '正月' && lunar.day === 15) {
    out.push('元宵节');
  } else if (lunar.month === '五月' && lunar.day === 5) {
    out.push('端午节');
  } else if (lunar.month === '七月' && lunar.day === 7) {
    out.push('七夕');
  } else if (lunar.month === '八月' && lunar.day === 15) {
    out.push('中秋节');
  } else if (lunar.month === '九月' && lunar.day === 9) {
    out.push('重阳节');
  } else if (lunar.month === '腊月' && lunar.day === 8) {
    out.push('腊八');
  } else if (offset === 0 && lunar.month === '腊月' && lunar.day === 23) {
    out.push('腊月廿三小年');
  } else if (offset === 0 && lunar.month === '腊月' && lunar.day === 24) {
    out.push('腊月廿四小年');
  }

  const year = Number(dateStr.slice(0, 4));
  const term = solarTermsOfYear(year).get(dateStr);
  if (term && (offset === 0 || MAJOR_LOOKAHEAD_TERMS.has(term))) {
    out.push(term);
  }
  return out;
}

/** 生成零成本公农历、周末、节假日与二十四节气上下文。 */
export function getCalendarContext(nowMs = Date.now(), timeZone = 'Asia/Shanghai') {
  const tz = String(timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  const date = formatDay(nowMs, tz);
  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const weekday = WEEKDAY_CN[dow];
  const isWeekend = dow === 0 || dow === 6;
  const lunar = getLunarInfo(date, tz);

  const prefixes = ['今天', '明天', '后天'];
  const events = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const targetDate = offset === 0 ? date : addDays(date, offset);
    for (const name of eventsOnDate(targetDate, { timeZone: tz, offset })) {
      events.push(`${prefixes[offset]}${name}`);
    }
  }

  const innerParts = [isWeekend ? '周末' : '工作日'];
  if (lunar.text) innerParts.push(lunar.text);
  const eventTail = events.length ? `｜${events.join('、')}` : '';
  const line = `${date} ${weekday}（${innerParts.join('，')}${eventTail}）`;
  return { date, weekday, isWeekend, lunarText: lunar.text, events, line };
}

/** 只读 archive_msg 时间戳（绝不读正文），识别久别间隔与熬夜节律异常。 */
export function detectRoutineSignals(db, {
  chatKey,
  now = Date.now(),
  timeZone = 'Asia/Shanghai',
  excludeMsgId = null,
} = {}) {
  if (!db || !chatKey) return { signals: [] };
  const tz = String(timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  const cutoffTs = Number(now) - 15_000;
  const hasExclude = Number(excludeMsgId) > 0;
  const rows = hasExclude
    ? db.prepare('SELECT ts FROM archive_msg WHERE chat_key = ? AND is_self = 0 AND id < ? AND ts < ? ORDER BY ts DESC LIMIT 200')
      .all(String(chatKey), Number(excludeMsgId), cutoffTs)
    : db.prepare('SELECT ts FROM archive_msg WHERE chat_key = ? AND is_self = 0 AND ts < ? ORDER BY ts DESC LIMIT 200')
      .all(String(chatKey), cutoffTs);

  const signals = [];
  if (rows.length > 0) {
    const gapMs = Number(now) - Number(rows[0].ts);
    if (gapMs >= 18 * 3600_000) {
      const hours = Math.round(gapMs / 3600_000);
      signals.push(hours >= 48 ? `距上次私聊约 ${Math.round(hours / 24)} 天` : `距上次私聊已 ${hours} 小时`);
    }
  }

  const nowHm = formatHm(now, tz);
  const nowHour = Number(nowHm.slice(0, 2));
  const stayingUpNow = nowHour >= 1 && nowHour < 5;
  if (stayingUpNow) {
    signals.push(`此刻已是凌晨 ${nowHm}（他在熬夜）`);
  }

  const tonightKey = formatDay(Number(now) - 5 * 3600_000, tz);
  const fiveDaysAgo = Number(now) - 5 * 86_400_000;
  const lateNights = new Map();
  for (const r of rows) {
    const ts = Number(r.ts);
    if (ts < fiveDaysAgo) break;
    const hm = formatHm(ts, tz);
    const h = Number(hm.slice(0, 2));
    if (h >= 1 && h < 5) {
      const nightKey = formatDay(ts - 5 * 3600_000, tz);
      if (stayingUpNow && nightKey === tonightKey) continue;
      const prev = lateNights.get(nightKey);
      if (!prev || hm > prev) lateNights.set(nightKey, hm);
    }
  }

  if (lateNights.size >= 2) {
    signals.push(`近5天有 ${lateNights.size} 晚凌晨1点后未睡`);
  } else if (lateNights.size === 1 && !stayingUpNow) {
    const yesterdayNight = addDays(formatDay(now, tz), -1);
    if (lateNights.has(yesterdayNight)) {
      signals.push(`昨晚凌晨 ${lateNights.get(yesterdayNight)} 还没睡`);
    }
  }

  return { signals };
}

const normText = (s) => String(s || '').replace(/\s+/g, '').trim().toLowerCase();

/** 提取近 7 天活跃的私聊进行中话题与近期念头，自动去重避免与召回记忆块重复。 */
export function collectRecentFocus(db, { chatKey, now = Date.now(), excludeTexts = [] } = {}) {
  if (!db || !chatKey) return '';
  const cutoff = Number(now) - 7 * 86_400_000;
  const rows = db.prepare(`
    SELECT kind, content FROM memory_item
    WHERE origin_key IN (?, 'group:global') AND kind IN ('topic', 'thought') AND status = 'active'
      AND (valid_to IS NULL OR valid_to > ?) AND updated_at >= ?
    ORDER BY CASE WHEN kind = 'thought' THEN 0 ELSE 1 END, updated_at DESC
    LIMIT 6
  `).all(String(chatKey), Number(now), cutoff);
  if (!rows.length) return '';

  const excluded = new Set((Array.isArray(excludeTexts) ? excludeTexts : []).map(normText).filter(Boolean));
  const topics = [];
  const shares = [];
  for (const r of rows) {
    const content = String(r.content || '').replace(/\s+/g, ' ').trim();
    if (!content || excluded.has(normText(content))) continue;
    const clipped = content.length <= 54 ? content : `${content.slice(0, 54)}…`;
    if (r.kind === 'thought' || /B站|视频|UP主?/i.test(content)) {
      if (shares.length < 2) shares.push(clipped);
    } else if (topics.length < 2) {
      topics.push(clipped);
    }
  }
  const out = [];
  if (topics.length) out.push(`近期在聊/在忙：${topics.join('；')}`);
  if (shares.length) out.push(`最近刷到/在想：${shares.join('；')}`);
  return out.join('\n');
}

const WMO_DESC = {
  0: '晴', 1: '少云', 2: '多云', 3: '阴',
  45: '雾', 48: '雾凇',
  51: '小毛毛雨', 53: '毛毛雨', 55: '密毛毛雨', 56: '冻毛毛雨', 57: '冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '小阵雨', 81: '阵雨', 82: '强阵雨', 85: '阵雪', 86: '强阵雪',
  95: '雷阵雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹',
};

/**
 * 零 Key Open-Meteo 天气缓存（热路径 getCached 同步 0ms，绝不走 IP 定位以防代理跑偏）。
 */
export function createWeatherTracker({
  fetchImpl = globalThis.fetch,
  ttlMs = 45 * 60_000,
  failBackoffMs = 15 * 60_000,
} = {}) {
  const state = {
    cityKey: '',
    geo: null,
    text: '',
    fetchedAt: 0,
    nextTryAt: 0,
    inflight: null,
  };

  async function refresh(rawCity) {
    const cleanCity = String(rawCity || '').trim();
    if (!cleanCity || typeof fetchImpl !== 'function') return null;
    if (state.inflight && state.cityKey === cleanCity) return state.inflight;

    const task = (async () => {
      const now = Date.now();
      const sameCity = state.cityKey === cleanCity;
      if (!sameCity) {
        state.cityKey = cleanCity;
        state.geo = null;
        state.text = '';
        state.fetchedAt = 0;
        state.nextTryAt = 0;
      }
      try {
        if (!state.geo) {
          const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanCity)}&count=1&language=zh&format=json`;
          const geoRes = await fetchImpl(geoUrl, { signal: AbortSignal.timeout(4000) });
          if (!geoRes?.ok) throw new Error(`geo http ${geoRes?.status}`);
          const geoJson = await geoRes.json();
          const loc = geoJson?.results?.[0];
          if (!loc || !Number.isFinite(Number(loc.latitude)) || !Number.isFinite(Number(loc.longitude))) {
            state.nextTryAt = Date.now() + failBackoffMs;
            return null;
          }
          state.geo = {
            name: String(loc.name || cleanCity).trim(),
            latitude: Number(loc.latitude),
            longitude: Number(loc.longitude),
          };
        }

        const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${state.geo.latitude}&longitude=${state.geo.longitude}`
          + '&current=temperature_2m,apparent_temperature,weather_code'
          + '&daily=weather_code,temperature_2m_max,temperature_2m_min'
          + '&timezone=Asia%2FShanghai&forecast_days=2';
        const wxRes = await fetchImpl(wxUrl, { signal: AbortSignal.timeout(4000) });
        if (!wxRes?.ok) throw new Error(`wx http ${wxRes?.status}`);
        const wx = await wxRes.json();
        const cur = wx?.current;
        if (!cur || !Number.isFinite(Number(cur.temperature_2m))) throw new Error('missing current temp');

        const temp = Number(cur.temperature_2m);
        const apparent = Number(cur.apparent_temperature);
        const code = Number(cur.weather_code);
        const desc = WMO_DESC[code] || '未知';
        let line = `${state.geo.name} ${desc} ${Math.round(temp)}°C`;
        if (Number.isFinite(apparent) && Math.abs(apparent - temp) >= 4) {
          line += `（体感${Math.round(apparent)}°C）`;
        }

        const daily = wx?.daily || {};
        const max0 = Number(daily.temperature_2m_max?.[0]);
        const min0 = Number(daily.temperature_2m_min?.[0]);
        const max1 = Number(daily.temperature_2m_max?.[1]);
        const min1 = Number(daily.temperature_2m_min?.[1]);
        const code0 = Number(daily.weather_code?.[0]);
        const code1 = Number(daily.weather_code?.[1]);

        if (Number.isFinite(min0) && Number.isFinite(max0)) {
          line += `，今日${Math.round(min0)}~${Math.round(max0)}°C`;
        }
        const cues = [];
        if (Number.isFinite(max0) && Number.isFinite(max1) && Number.isFinite(min0) && Number.isFinite(min1)) {
          const drop = Math.max(max0 - max1, min0 - min1);
          const rise = max1 - max0;
          if (drop >= 6) cues.push(`明天降温${Math.round(drop)}°C`);
          else if (rise >= 6) cues.push(`明天升温${Math.round(rise)}°C`);
        }
        if (Number.isFinite(code0) && Number.isFinite(code1) && code0 < 51 && code1 >= 51) {
          cues.push(code1 >= 71 && code1 <= 86 ? '明天有雪' : '明天有雨');
        }
        if (cues.length) line += `｜${cues.join('｜')}`;

        state.text = line;
        state.fetchedAt = Date.now();
        state.nextTryAt = state.fetchedAt + ttlMs;
        return line;
      } catch {
        state.nextTryAt = now + failBackoffMs;
        return sameCity && state.text ? state.text : null;
      } finally {
        if (state.inflight === task) state.inflight = null;
      }
    })();

    state.inflight = task;
    return task;
  }

  function getCached(rawCity) {
    const cleanCity = String(rawCity || '').trim();
    if (!cleanCity) return null;
    if (state.cityKey !== cleanCity) {
      void refresh(cleanCity);
      return null;
    }
    if (Date.now() >= state.nextTryAt) {
      void refresh(cleanCity);
    }
    return state.text || null;
  }

  return { refresh, getCached };
}

/** 组装主人私聊【现实背景】注入块。 */
export function buildLifeContextHint({
  db,
  chatKey,
  now = Date.now(),
  timeZone = 'Asia/Shanghai',
  excludeMsgId = null,
  excludeTopicTexts = [],
  weatherText = null,
} = {}) {
  const cal = getCalendarContext(now, timeZone);
  const routine = detectRoutineSignals(db, { chatKey, now, timeZone, excludeMsgId });
  const focus = collectRecentFocus(db, { chatKey, now, excludeTexts: excludeTopicTexts });

  const line1 = [cal.line, weatherText ? String(weatherText).trim() : '', ...routine.signals]
    .filter(Boolean)
    .join('｜');
  const lines = ['【现实背景｜仅供自然接话参考，没由头别硬提，别像播报或查岗】', line1];
  if (focus) lines.push(focus);
  return lines.join('\n');
}
