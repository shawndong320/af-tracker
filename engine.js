// AF Tracker — calculation engine.
// Pure functions only: no DOM, no storage. Runs in the browser and in Node (for tests).
//
// Dates are always 'YYYY-MM-DD' strings in Australia/Melbourne local time.
// Window maths is done on integer day numbers, never on local Date objects,
// so the device time zone (e.g. Brisbane, no DST) can never shift a visit to another day.

export const DEFAULT_SETTINGS = {
  periodDays: 30,          // length of one rolling period
  includeToday: true,      // "last 30 days" = [today-29, today]
  maxLookbackDays: 90,     // conservative; Joe said 60, Rule B needs 90 (pending)
  ruleA: { periods: 2, minVisits: 4, share: 0.5 },
  ruleB: { periods: 3, minVisits: 1, share: 1 },
  cautionHeadroom: 1,      // headroom <= this => "需要关注"
  stressDays: 30,          // stop-training stress test horizon for the risk status
  recStressDays: 7,        // stress horizon used by the recommendation filter
  recSingleStressDays: 7,  // a candidate is avoided if, after the visit, old records rolling out
                           // would put it over Rule A's single-period line within this many days.
                           // Tuned by a one-year simulation: 7 keeps every day "safe" at 2–4 visits/week.
  timeZone: 'Australia/Melbourne',
};

// Status of each rule / assumption, shown as badges in the UI.
export const RULE_NOTES = {
  ruleA: { status: 'confirmed', source: 'Murrumbeena 邮件' },
  ruleB: { status: 'confirmed', source: 'Murrumbeena 邮件' },
  rolling: { status: 'confirmed', source: 'Joe Panetta 邮件' },
  periodSplit: { status: 'assumed', text: '周期 1 = [t−29, t]，周期 2 = [t−59, t−30]，每天都检查' },
  lookback90: { status: 'pending', text: 'Rule B 需要 90 天，与“最多回溯 60 天”矛盾，按 90 天保守计算' },
};

// ---------- dates ----------
const DAY_MS = 86400000;

export function toDayNum(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}
export function fromDayNum(n) {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}
export function addDays(date, n) {
  return fromDayNum(toDayNum(date) + n);
}
export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return fromDayNum(toDayNum(s)) === s;
}
export function todayIn(timeZone = 'Australia/Melbourne', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
export function timeIn(timeZone = 'Australia/Melbourne', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('hour')}:${g('minute')}`;
}
export function shortDate(date) {
  const [, m, d] = date.split('-').map(Number);
  return `${m}/${d}`;
}

// ---------- index & windows ----------
function lowerBound(arr, x) { // first index with arr[i] >= x
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}
function countRange(arr, lo, hi) {
  if (hi < lo) return 0;
  return lowerBound(arr, hi + 1) - lowerBound(arr, lo);
}

export function buildIndex(visits) {
  const all = [];
  const byClub = new Map();
  for (const v of visits) {
    const d = toDayNum(v.date);
    all.push(d);
    if (!byClub.has(v.clubId)) byClub.set(v.clubId, []);
    byClub.get(v.clubId).push(d);
  }
  all.sort((a, b) => a - b);
  for (const arr of byClub.values()) arr.sort((a, b) => a - b);
  return { all, byClub, first: all.length ? all[0] : null };
}

// Period p (0 = current) ending at day t.
export function periodRange(t, p, s) {
  const end = t - p * s.periodDays - (s.includeToday ? 0 : 1);
  return [end - s.periodDays + 1, end];
}

export function rangeCounts(idx, lo, hi) {
  const total = countRange(idx.all, lo, hi);
  const byClub = {};
  for (const [c, arr] of idx.byClub) {
    const n = countRange(arr, lo, hi);
    if (n) byClub[c] = n;
  }
  return { lo, hi, from: fromDayNum(lo), to: fromDayNum(hi), total, byClub };
}

function clubCount(idx, clubId, lo, hi) {
  const arr = idx.byClub.get(clubId);
  return arr ? countRange(arr, lo, hi) : 0;
}

// ---------- rules ----------
export function meetsRule(n, N, rule) {
  return N > 0 && n >= rule.minVisits && n / N >= rule.share - 1e-12;
}

export function effectivePeriods(rule, s) {
  return Math.max(1, Math.min(rule.periods, Math.floor(s.maxLookbackDays / s.periodDays)));
}

// Evaluate one rule for one club at day t.
export function evaluateRule(idx, clubId, t, rule, s) {
  const P = effectivePeriods(rule, s);
  const periods = [];
  for (let p = 0; p < P; p++) {
    const [lo, hi] = periodRange(t, p, s);
    const N = countRange(idx.all, lo, hi);
    const n = clubCount(idx, clubId, lo, hi);
    periods.push({ p, from: fromDayNum(lo), to: fromDayNum(hi), n, N, met: meetsRule(n, N, rule) });
  }
  let streak = 0;
  while (streak < P && periods[streak].met) streak++;
  const priorMet = periods.slice(1).every((x) => x.met) && P > 1;
  return { periods, P, streak, triggered: streak === P, priorMet };
}

// How many more visits to this club (in the current window) before Rule A's
// single-period condition is met. -1 = already met.
export function headroom(n, N, rule) {
  if (meetsRule(n, N, rule)) return -1;
  const kMin = rule.minVisits - 1 - n;
  let kShare = Infinity;
  if (rule.share < 1) kShare = Math.ceil((rule.share * N - n) / (1 - rule.share) - 1e-9) - 1;
  return Math.max(kMin, kShare);
}

function nonHomeClubIds(idx, clubs, homeId) {
  const ids = new Set(clubs.filter((c) => c.id !== homeId).map((c) => c.id));
  for (const id of idx.byClub.keys()) if (id !== homeId) ids.add(id);
  return [...ids];
}

function fullTriggerAt(idx, clubId, t, s) {
  const a = evaluateRule(idx, clubId, t, s.ruleA, s);
  if (a.triggered) return { rule: 'A', detail: a };
  const b = evaluateRule(idx, clubId, t, s.ruleB, s);
  if (b.triggered) return { rule: 'B', detail: b };
  return null;
}

// Stop-training stress test: assume no visits after day t.
// Returns the earliest full trigger (any club) and, per club, the earliest day
// on which Rule A's single-period condition would be met.
export function stressTest(idx, clubIds, t, s, days) {
  let full = null;
  const singleA = {};
  for (let d = 1; d <= days; d++) {
    const u = t + d;
    const [lo, hi] = periodRange(u, 0, s);
    const N = countRange(idx.all, lo, hi);
    if (N === 0) break; // window emptied; nothing can be met later either
    for (const c of clubIds) {
      if (!singleA[c]) {
        const n = clubCount(idx, c, lo, hi);
        if (meetsRule(n, N, s.ruleA)) singleA[c] = { date: fromDayNum(u), days: d, n, N };
      }
      if (!full) {
        const f = fullTriggerAt(idx, c, u, s);
        if (f) full = { date: fromDayNum(u), days: d, clubId: c, rule: f.rule };
      }
    }
  }
  return { full, singleA };
}

// Scan all past days for full triggers (first occurrence per club & rule).
export function historyScan(idx, clubIds, t, s) {
  const found = [];
  if (idx.first == null) return found;
  const seen = new Set();
  for (let u = idx.first; u <= t; u++) {
    for (const c of clubIds) {
      for (const [name, rule] of [['A', s.ruleA], ['B', s.ruleB]]) {
        const key = c + name;
        if (seen.has(key)) continue;
        if (evaluateRule(idx, c, u, rule, s).triggered) {
          seen.add(key);
          found.push({ date: fromDayNum(u), clubId: c, rule: name });
        }
      }
    }
  }
  return found;
}

// ---------- analysis ----------
export function analyze(visits, clubs, settings, today) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const home = clubs.find((c) => c.role === 'home');
  const homeId = home ? home.id : null;
  const idx = buildIndex(visits);
  const t = toDayNum(today);
  const nonHome = nonHomeClubIds(idx, clubs, homeId);

  const [lo30, hi30] = periodRange(t, 0, s);
  const [loP, hiP] = periodRange(t, 1, s);
  const windows = {
    w30: rangeCounts(idx, lo30, hi30),
    prev30: rangeCounts(idx, loP, hiP),
    w60: rangeCounts(idx, hi30 - 2 * s.periodDays + 1, hi30),
    w90: rangeCounts(idx, hi30 - 3 * s.periodDays + 1, hi30),
  };

  const stress = stressTest(idx, nonHome, t, s, s.stressDays);
  const pastTriggers = historyScan(idx, nonHome, t, s);

  const perClub = {};
  for (const c of clubs) {
    const n30 = windows.w30.byClub[c.id] || 0;
    const n60 = windows.w60.byClub[c.id] || 0;
    const row = {
      clubId: c.id, n30, n60,
      share30: windows.w30.total ? n30 / windows.w30.total : 0,
      share60: windows.w60.total ? n60 / windows.w60.total : 0,
    };
    if (c.id !== homeId) {
      row.headroom = headroom(n30, windows.w30.total, s.ruleA);
      row.ruleA = evaluateRule(idx, c.id, t, s.ruleA, s);
      row.ruleB = evaluateRule(idx, c.id, t, s.ruleB, s);
      row.stressSingleA = stress.singleA[c.id] || null;
    }
    perClub[c.id] = row;
  }

  const trackingStartNum = settings.trackingStart ? toDayNum(settings.trackingStart) : idx.first;
  const trackingDays = trackingStartNum == null ? 0 : Math.max(0, t - trackingStartNum + 1);

  const risk = assessRisk({ clubs, homeId, perClub, stress, pastTriggers, trackingDays, s });
  const recommendation = recommend(visits, clubs, s, today, { idx, perClub, homeId });

  return { today, settings: s, homeId, windows, perClub, stress, pastTriggers, trackingDays, risk, recommendation };
}

const nameOf = (clubs, id) => (clubs.find((c) => c.id === id) || { name: id }).name;
const pct = (x) => `${Math.round(x * 100)}%`;

function assessRisk({ clubs, homeId, perClub, stress, pastTriggers, trackingDays, s }) {
  const high = [];
  const caution = [];
  for (const c of clubs) {
    if (c.id === homeId) continue;
    const r = perClub[c.id];
    const a = r.ruleA, b = r.ruleB;
    const cur = a.periods[0];
    if (a.triggered) {
      high.push(`${c.name} 按记录已连续 ${a.P} 个周期满足 Rule A，可能已触发转店，请向门店核实`);
    } else if (a.priorMet && r.headroom <= 0) {
      high.push(`${c.name} 前一周期已满足 Rule A，本周期再去 1 次就会连续满足`);
    } else if (cur.met) {
      caution.push(`${c.name} 当前 30 天 ${cur.n}/${cur.N} 次（${pct(cur.n / cur.N)}），已满足 Rule A 单期条件`);
    } else if (a.priorMet) {
      caution.push(`${c.name} 前一周期已满足 Rule A，本周期最多再去 ${r.headroom} 次`);
    }
    // Low headroom alone is NOT a banner-level warning: following the recommendation
    // keeps the core clubs close to the line on purpose (that is how their usage is
    // maximised). It is shown per club in the headroom card instead.
    if (b.triggered) {
      high.push(`${c.name} 按记录已连续 ${b.P} 个周期 100% 在此门店（Rule B），可能已触发转店`);
    } else if (b.priorMet) {
      high.push(`${c.name} 前 ${b.P - 1} 个周期都 100% 在此门店，本周期必须去其他门店`);
    } else if (b.streak >= 2) {
      caution.push(`${c.name} 已连续 ${b.streak} 个周期 100% 在此门店（Rule B）`);
    }
  }
  if (stress.full) {
    caution.push(`若从明天起停训，${shortDate(stress.full.date)} 起 ${nameOf(clubs, stress.full.clubId)} 会连续满足 Rule ${stress.full.rule}`);
  }
  for (const p of pastTriggers) {
    caution.push(`历史记录显示 ${p.date} ${nameOf(clubs, p.clubId)} 曾满足 Rule ${p.rule} 连续条件，请核实`);
  }
  const need = s.ruleA.periods * s.periodDays;
  if (high.length) return { level: 'high', reasons: [...high, ...caution] };
  if (caution.length) return { level: 'caution', reasons: caution };
  if (trackingDays < need) {
    return { level: 'accumulating', reasons: ['历史记录不足，规则只能按已有记录判断'], progress: { days: trackingDays, need } };
  }
  return { level: 'safe', reasons: [] };
}

// ---------- recommendation ----------
// Visiting club c only increases c's counts and everyone's denominator,
// so a visit can only raise risk for c itself. Each candidate is therefore
// checked only against its own rules.
export function evaluateCandidate(visits, clubs, s, today, clubId, homeId) {
  const t = toDayNum(today);
  const sim = buildIndex([...visits, { date: today, clubId }]);
  const [lo, hi] = periodRange(t, 0, s);
  const N = countRange(sim.all, lo, hi);
  const after = {};
  for (const c of clubs) {
    if (c.id === homeId) continue;
    after[c.id] = headroom(clubCount(sim, c.id, lo, hi), N, s.ruleA);
  }
  if (clubId === homeId) return { clubId, safe: true, reasons: [], after };
  const reasons = [];
  const n = clubCount(sim, clubId, lo, hi);
  const f = fullTriggerAt(sim, clubId, t, s);
  if (f) reasons.push(`今天去会连续满足 Rule ${f.rule}`);
  else if (meetsRule(n, N, s.ruleA)) reasons.push(`今天去后 30 天内达到 ${n}/${N} 次（${pct(n / N)}），满足 Rule A 单期条件`);
  if (!reasons.length) {
    const st = stressTest(sim, [clubId], t, s, s.recStressDays);
    if (st.full && st.full.clubId === clubId) {
      reasons.push(`今天去后若停训，${shortDate(st.full.date)} 会连续满足 Rule ${st.full.rule}`);
    } else if (st.singleA[clubId] && st.singleA[clubId].days <= s.recSingleStressDays) {
      const x = st.singleA[clubId];
      reasons.push(`今天去后，旧记录移出窗口时 ${shortDate(x.date)} 会达到 ${x.n}/${x.N} 次（${pct(x.n / x.N)}）`);
    }
  }
  return { clubId, safe: reasons.length === 0, reasons, after };
}

export function recommend(visits, clubs, s, today, ctx) {
  const idx = ctx.idx || buildIndex(visits);
  const homeId = ctx.homeId;
  const perClub = ctx.perClub;
  const active = clubs.filter((c) => !c.archived);
  const evals = {};
  for (const c of active) evals[c.id] = evaluateCandidate(visits, clubs, s, today, c.id, homeId);

  const lastVisit = idx.all.length ? [...visits].sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || ''))).at(-1).clubId : null;
  const name = (id) => nameOf(clubs, id);
  const byRole = (role) => active.filter((c) => c.role === role);
  const safeOf = (list) => list.filter((c) => evals[c.id].safe);
  const minAfter = (id) => Math.min(...Object.values(evals[id].after).filter((x) => Number.isFinite(x)));

  const cores = byRole('core');
  const safeCores = safeOf(cores);
  let pick = null;
  let why = '';
  const notes = [];

  if (safeCores.length) {
    safeCores.sort((a, b) =>
      perClub[a.id].n30 - perClub[b.id].n30 ||
      perClub[a.id].n60 - perClub[b.id].n60 ||
      (lastVisit === a.id) - (lastVisit === b.id) ||
      minAfter(b.id) - minAfter(a.id));
    pick = safeCores[0];
    const parts = cores.map((c) => `${c.name} ${perClub[c.id].n30} 次`).join('、');
    const afterParts = cores.filter((c) => evals[c.id]).map((c) => `${c.name} ${fmtHeadroom(evals[pick.id].after[c.id])}`).join('，');
    why = cores.length > 1
      ? `最近 30 天 ${parts}。去 ${pick.name} 之后，${afterParts}。`
      : singleWhy(evals[pick.id].after[pick.id]);
    if (cores.length > 1 && perClub[cores[0].id].n30 === perClub[cores[1].id].n30 && safeCores.length > 1) {
      why = `最近 30 天 ${parts}，次数相同；${lastVisit && cores.some((c) => c.id === lastVisit) && lastVisit !== pick.id ? `上次去的是 ${name(lastVisit)}，这次换 ${pick.name}。` : `按 60 天记录选 ${pick.name}。`}去之后，${afterParts}。`;
    }
    for (const c of cores) if (!evals[c.id].safe) notes.push(`${c.name} 暂不宜去：${evals[c.id].reasons[0]}`);
  } else {
    for (const c of cores) notes.push(`${c.name} 暂不宜去：${evals[c.id].reasons[0]}`);
    const thirds = safeOf(byRole('third')).concat(safeOf(byRole('other')));
    if (thirds.length) {
      thirds.sort((a, b) => (perClub[a.id]?.n30 || 0) - (perClub[b.id]?.n30 || 0) || (perClub[a.id]?.n60 || 0) - (perClub[b.id]?.n60 || 0));
      pick = thirds[0];
      why = `常去门店暂时都不宜去，去 ${pick.name} 可以拉低它们的占比。`;
    } else {
      pick = active.find((c) => c.id === homeId) || null;
      why = byRole('third').length
        ? '常去门店和备用门店暂时都不宜去，去 Home Club 不受转店规则影响。'
        : `${cores.map((c) => c.name).join('、') || '常去门店'}暂时不宜去，这次去 Home Club，不受转店规则影响。`;
    }
  }
  if (!idx.all.length && pick) why = '还没有任何记录，先从常去门店开始。之后每次记录都会重新计算。';
  return { clubId: pick ? pick.id : null, why, notes, evals };
}

function singleWhy(h) {
  if (!Number.isFinite(h)) return '这家门店离 50% 线还很远，放心去。';
  return h > 0 ? `去完这次，最近 30 天内还能再去 ${h} 次，不会触线。` : '去完这次就到线了，下次换别家。';
}

export function fmtHeadroom(h) {
  if (h < 0) return '已触线';
  if (!Number.isFinite(h)) return '充足';
  return `还能去 ${h} 次`;
}

// ---------- CSV ----------
export function toCSV(visits, clubs) {
  const esc = (x) => {
    const v = x == null ? '' : String(x);
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const rows = [['date', 'time', 'club', 'notes', 'source']];
  for (const v of [...visits].sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))) {
    rows.push([v.date, v.time || '', nameOf(clubs, v.clubId), v.notes || '', v.source || '']);
  }
  return rows.map((r) => r.map(esc).join(',')).join('\n') + '\n';
}

export function parseCSV(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

// Map CSV rows to visit drafts. Unknown club names are returned for the UI to resolve.
export function csvToVisits(text, clubs) {
  const rows = parseCSV(text.replace(/^﻿/, ''));
  if (!rows.length) return { visits: [], errors: ['文件为空'], unknownClubs: [] };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (n) => header.indexOf(n);
  if (col('date') < 0 || col('club') < 0) return { visits: [], errors: ['缺少 date 或 club 列'], unknownClubs: [] };
  const norm = (x) => x.toLowerCase().replace(/anytime\s*fitness/g, '').replace(/,?\s*(vic|victoria)\s*$/, '').replace(/[^a-z0-9一-鿿]/g, '');
  const lookup = new Map(clubs.map((c) => [norm(c.name), c.id]));
  const visits = [], errors = [], unknown = new Set();
  rows.slice(1).forEach((r, i) => {
    const date = (r[col('date')] || '').trim();
    const clubName = (r[col('club')] || '').trim();
    if (!isValidDate(date)) { errors.push(`第 ${i + 2} 行日期无效：${date}`); return; }
    const id = lookup.get(norm(clubName));
    if (!id) unknown.add(clubName);
    visits.push({
      date,
      time: col('time') >= 0 ? (r[col('time')] || '').trim() || null : null,
      clubId: id || null,
      clubName,
      notes: col('notes') >= 0 ? (r[col('notes')] || '').trim() || null : null,
      source: 'csv',
    });
  });
  return { visits, errors, unknownClubs: [...unknown] };
}

// Same date + same club + times within 60 min (or either time missing) => duplicate.
export function isDuplicate(a, b) {
  if (a.date !== b.date || a.clubId !== b.clubId) return false;
  if (!a.time || !b.time) return true;
  const m = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
  return Math.abs(m(a.time) - m(b.time)) < 60;
}
