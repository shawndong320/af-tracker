import {
  DEFAULT_SETTINGS, RULE_NOTES, analyze, todayIn, timeIn, shortDate, toDayNum, fromDayNum, addDays,
  fmtHeadroom, toCSV, csvToVisits, isDuplicate, isValidDate,
} from './engine.js';
import { load, save, storageMode, requestPersistence } from './storage.js';

const VERSION = '1.2.1';
const TZ = 'Australia/Melbourne';
// Colours for clubs the user adds, in order. Amber and red are reserved for risk.
const PALETTE = ['#788c5d', '#6a9bcc', '#c4975f', '#9b8ab8', '#5e8c8a', '#b86b77']; // olive, sky, kraft, heather, teal, rose
const ROLE_LABEL = { home: 'Home Club', core: '常去门店', third: '备用门店', other: '备用门店' };
const ROLE_ORDER = { core: 0, third: 1, other: 2, home: 3 };
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const DEFAULT_STATE = () => ({
  version: 3,
  clubs: [
    { id: 'murrumbeena', name: 'Murrumbeena', role: 'core', color: '#d97757', archived: false },
    { id: 'carnegie', name: 'Carnegie', role: 'home', color: '#b0aea5', archived: false },
  ],
  visits: [],
  settings: {},
  membership: {
    homeClub: 'Carnegie', weeklyFee: 19.9, contractStart: '2026-11-20', contractEnd: '2027-11-20',
    freePeriod: '前两个月', student: true, transferFeeEstimate: 26,
  },
  meta: { createdAt: new Date().toISOString(), lastBackup: null },
});

let state = null;
let today = todayIn(TZ);
let A = null;
let currentTab = 'today';
let analysisWindow = 'w30';
let recordsFilter = '';
let pending = null;

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => `${Math.round(x * 100)}%`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
const club = (id) => state.clubs.find((c) => c.id === id) || { id, name: id || '未知门店', role: 'other', color: '#8e8e93' };
const colorOf = (id) => club(id).color || '#8e8e93';
const sortedClubs = (list = state.clubs) => [...list].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
const slug = (name) => name.toLowerCase().replace(/anytime\s*fitness/g, '').trim()
  .replace(/[^a-z0-9一-鿿]+/g, '-').replace(/^-|-$/g, '') || uid().slice(0, 8);
const dow = (date) => WEEKDAY[new Date(toDayNum(date) * 864e5).getUTCDay()];
const cnDate = (date) => { const [, m, d] = date.split('-').map(Number); return `${m}月${d}日`; };
const visitCount = (id) => state.visits.filter((v) => v.clubId === id).length;
const nextColor = () => PALETTE.find((c) => !state.clubs.some((x) => x.color === c)) || PALETTE[state.clubs.length % PALETTE.length];

function engineSettings() {
  const first = state.visits.reduce((m, v) => (m && m < v.date ? m : v.date), null);
  const cs = state.membership.contractStart;
  return { ...state.settings, trackingStart: first && first < cs ? first : cs };
}
const persist = () => save(state);

function migrate(s) {
  s.settings = s.settings || {};
  s.meta = s.meta || {};
  if ((s.version || 1) < 2) {
    // v1 shipped Caulfield as a default club. Drop it if it was never used.
    s.clubs = s.clubs.filter((c) => !(c.id === 'caulfield' && !s.visits.some((v) => v.clubId === 'caulfield')));
    const defaults = { murrumbeena: '#2f6fdb', carnegie: '#8e8e93', caulfield: '#30a46c' }; // remapped below
    for (const c of s.clubs) {
      if (!c.color) c.color = defaults[c.id] || PALETTE.find((p) => !s.clubs.some((x) => x.color === p)) || PALETTE[0];
      if (c.role === 'other') c.role = 'third';
    }
    s.version = 2;
  }
  if (s.version < 3) {
    // v1.2: move to the warm palette.
    const map = {
      '#2f6fdb': '#d97757', '#8e8e93': '#b0aea5', '#30a46c': '#788c5d', '#8e4ec6': '#9b8ab8',
      '#0091a8': '#6a9bcc', '#d6409f': '#b86b77', '#6e56cf': '#9b8ab8', '#3e63dd': '#6a9bcc',
    };
    for (const c of s.clubs) c.color = map[(c.color || '').toLowerCase()] || c.color;
    s.version = 3;
  }
  return s;
}

// ---------- boot ----------
async function boot() {
  const loaded = await load();
  state = loaded ? migrate(loaded) : DEFAULT_STATE();
  if (loaded) persist();
  requestPersistence();
  bind();
  render();
  await handleUrlLog();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function handleUrlLog() {
  const params = new URLSearchParams(location.search);
  const key = params.get('log');
  if (!key) return;
  params.delete('log');
  history.replaceState(null, '', location.pathname + (params.toString() ? `?${params}` : '') + location.hash);
  const target = state.clubs.find((c) => c.id === key.toLowerCase() || slug(c.name) === slug(key));
  if (!target) { toast(`找不到门店“${key}”`); return; }
  logVisit(target.id, 'url');
}

// ---------- actions ----------
async function logVisit(clubId, source = 'manual', { force = false, date = today, time = timeIn(TZ), notes = null } = {}) {
  const existing = state.visits.find((v) => v.date === date && v.clubId === clubId);
  if (existing && !force) {
    openSheet(`
      <h3>${date === today ? '今天' : cnDate(date)}已经记录过 ${esc(club(clubId).name)}</h3>
      <p>${existing.time ? `记录时间 ${esc(existing.time)}。` : ''}真的去了两次吗？重复记录会让统计偏高。</p>
      <div class="btnrow">
        <button class="btn ghost" data-action="close">取消</button>
        <button class="btn" data-action="log-force" data-club="${esc(clubId)}" data-source="${esc(source)}" data-date="${esc(date)}">再记一次</button>
      </div>`);
    return;
  }
  const visit = { id: uid(), date, time, clubId, notes, source, createdAt: new Date().toISOString() };
  state.visits.push(visit);
  await persist();
  render();
  toast(`已记录 ${club(clubId).name}${date !== today ? ` · ${shortDate(date)}` : ''}`, async () => {
    state.visits = state.visits.filter((v) => v.id !== visit.id);
    await persist();
    render();
  });
  if (navigator.vibrate) try { navigator.vibrate(10); } catch { /* ignore */ }
}

// ---------- render ----------
function render() {
  today = todayIn(TZ);
  A = analyze(state.visits, state.clubs, engineSettings(), today);
  renderHeader();
  renderHero();
  renderButtons();
  renderMeters();
  renderBackup();
  renderAnalysis();
  renderRecords();
}

function renderHeader() {
  const titles = { today: cnDate(today), analysis: '分析', records: '记录' };
  $('#title').textContent = titles[currentTab];
  const day = toDayNum(today) - toDayNum(state.membership.contractStart) + 1;
  $('#subtitle').textContent = `${dow(today)} · 墨尔本${day > 0 ? ` · 合同第 ${day} 天` : ''}`;
}

const PILL = {
  safe: () => '安全',
  caution: () => '需要关注',
  high: () => '高风险',
  accumulating: (r) => `<span class="ring"><i style="width:${Math.min(100, (r.progress.days / r.progress.need) * 100)}%"></i></span>数据积累 ${r.progress.days}/${r.progress.need} 天`,
};

function renderHero() {
  const r = A.risk;
  const rec = A.recommendation;
  const el = $('#hero');
  el.style.setProperty('--club', rec.clubId ? colorOf(rec.clubId) : '#8e8e93');
  const alert = (r.level === 'caution' || r.level === 'high') ? `<div class="alert ${r.level}">${esc(r.reasons[0])}</div>` : '';
  const extra = [...rec.notes, ...(r.level === 'caution' || r.level === 'high' ? r.reasons.slice(1) : [])];
  el.innerHTML = `
    <div class="row"><span class="label">下次去</span><span class="pill ${r.level}">${PILL[r.level](r)}</span></div>
    <div class="name">${esc(rec.clubId ? club(rec.clubId).name : '—')}</div>
    <p class="why">${esc(rec.why)}</p>
    ${alert}
    <details><summary>计算依据</summary><ul>
      ${extra.map((x) => `<li>${esc(x)}</li>`).join('')}
      <li>按最近 30 天滚动计算，分母包含所有门店（含 Carnegie）。</li>
      <li>规则里还有待确认的地方（90 天回溯、周期切法），这里按更严的口径算。</li>
    </ul></details>`;
}

function renderButtons() {
  const list = sortedClubs(state.clubs.filter((c) => !c.archived));
  $('#buttons').innerHTML = list.map((c) => {
    const n = A.perClub[c.id]?.n30 || 0;
    const rec = A.recommendation.clubId === c.id;
    return `<button class="club-btn ${rec ? 'rec' : ''}" style="--club:${esc(c.color)}" data-club="${esc(c.id)}">
      <span class="n">${esc(c.name)}</span>
      <span class="s num">${rec ? '推荐 · ' : ''}30 天 ${n} 次</span>
    </button>`;
  }).join('');
}

function meterRow(c, n, total, { headroom, stress, isHome } = {}) {
  const share = total ? n / total : 0;
  let left = '';
  if (isHome) left = '<span class="left home">Home Club</span>';
  else if (headroom !== undefined) {
    const cls = headroom < 0 ? 'over' : headroom === 0 ? 'zero' : '';
    left = `<span class="left num ${cls}">${esc(fmtHeadroom(headroom))}</span>`;
  }
  const warn = stress ? `<span class="warn">若停训，${shortDate(stress.date)} 会到 ${stress.n}/${stress.N}</span>` : '';
  return `<div class="meter-row" style="--club:${esc(c.color || '#8e8e93')}">
    <div class="meter-head"><span class="who">${esc(c.name)}</span>${left}</div>
    <div class="meter"><i style="width:${share * 100}%"></i><b></b></div>
    <div class="meter-foot num"><span>${n} 次 · ${pct(share)}</span>${warn}</div>
  </div>`;
}

function renderMeters() {
  const w = A.windows.w30;
  $('#window-range').textContent = `${shortDate(w.from)}–${shortDate(w.to)} · 共 ${w.total} 次`;
  const rows = sortedClubs(state.clubs.filter((c) => c.role !== 'home' && (!c.archived || (A.perClub[c.id]?.n30 || 0) > 0)));
  const home = state.clubs.find((c) => c.role === 'home');
  $('#meters').innerHTML = rows.map((c) => {
    const p = A.perClub[c.id];
    const stress = p.headroom >= 0 && p.stressSingleA && p.stressSingleA.days <= 14 ? p.stressSingleA : null;
    return meterRow(c, p.n30, w.total, { headroom: p.headroom, stress });
  }).join('') + (home ? meterRow(home, A.perClub[home.id].n30, w.total, { isHome: true }) : '')
    + '<div class="legend"><b></b>竖线是 50% 线，常去门店不到线就不会触发转店</div>';
}

function renderBackup() {
  const last = state.meta.lastBackup;
  const days = last ? toDayNum(today) - toDayNum(last) : Infinity;
  const memoryOnly = storageMode() === 'memory';
  const warn = memoryOnly || (state.visits.length >= 3 && days > 14);
  const text = memoryOnly ? '当前环境无法保存数据' : last ? `上次备份 ${shortDate(last)}` : '还没有备份过';
  $('#backup').innerHTML = `<p class="backup-note ${warn ? 'warn' : ''}">${esc(text)} · <button data-action="backup">导出备份</button></p>`;
}

// ---------- analysis ----------
const WINDOW_LABEL = { w30: '近 30 天', prev30: '前 30 天', w60: '近 60 天', w90: '近 90 天' };

function renderAnalysis() {
  const w = A.windows[analysisWindow];
  const ids = new Set([...state.clubs.filter((c) => !c.archived).map((c) => c.id), ...Object.keys(w.byClub)]);
  const meters = sortedClubs([...ids].map(club)).map((c) => meterRow(c, w.byClub[c.id] || 0, w.total, { isHome: c.role === 'home' })).join('');
  const rules = sortedClubs(state.clubs.filter((c) => c.role !== 'home' && (!c.archived || visitCount(c.id)))).map((c) => {
    const p = A.perClub[c.id];
    const block = (name, r, cond) => `
      <div class="rule">
        <div class="head"><span>${esc(c.name)} · Rule ${name}</span>
          <span class="tag ${r.triggered ? 'met' : r.streak ? 'part' : ''}">${r.triggered ? '已满足连续条件' : r.streak ? `连续 ${r.streak}/${r.P} 期` : '未满足'}</span></div>
        <ul>${r.periods.map((x, i) => `<li class="num">周期 ${i + 1} · ${shortDate(x.from)}–${shortDate(x.to)} · ${x.n}/${x.N} 次${x.N ? `（${pct(x.n / x.N)}）` : ''}${x.met ? ` · <b>满足${cond}</b>` : ''}</li>`).join('')}</ul>
      </div>`;
    return block('A', p.ruleA, '≥4 次且 ≥50%') + block('B', p.ruleB, '100%');
  }).join('');
  const s = A.settings;
  $('#analysis').innerHTML = `
    <div class="section-title"><span>门店占比</span><span class="num">${shortDate(w.from)}–${shortDate(w.to)} · ${w.total} 次</span></div>
    <div class="card">
      <div class="seg">${Object.entries(WINDOW_LABEL).map(([k, v]) => `<button class="${k === analysisWindow ? 'on' : ''}" data-action="window" data-w="${k}">${v}</button>`).join('')}</div>
      ${meters}
      ${analysisWindow === 'w90' ? '<div class="legend">90 天窗口只用于观察 Rule B，官方回溯范围待确认。</div>' : ''}
    </div>
    <div class="section-title"><span>转店规则检测</span><span>按每家门店分别计算</span></div>
    <div class="card">${rules || '<div class="empty">还没有非 Home Club 的门店</div>'}</div>
    ${A.stress.full ? `<div class="section-title"><span>停训压力测试</span></div><div class="card fine">若从明天起不再训练，${shortDate(A.stress.full.date)} 起 ${esc(club(A.stress.full.clubId).name)} 会连续满足 Rule ${A.stress.full.rule}。在那之前去一次其他门店就能避免。</div>` : ''}
    <div class="section-title"><span>规则口径</span></div>
    <div class="card">
      <div class="basis"><span>Rule A：连续 ${s.ruleA.periods} 期，每期 ≥${s.ruleA.minVisits} 次且 ≥${pct(s.ruleA.share)}</span><span class="tag">已确认</span></div>
      <div class="basis"><span>Rule B：连续 ${s.ruleB.periods} 期，每期 100% 在同一家</span><span class="tag">已确认</span></div>
      <div class="basis"><span>按最近到访滚动计算，分母含所有门店</span><span class="tag">已确认</span></div>
      <div class="basis"><span>${esc(RULE_NOTES.periodSplit.text)}</span><span class="tag assumed">暂定</span></div>
      <div class="basis"><span>${esc(RULE_NOTES.lookback90.text)}</span><span class="tag pending">待确认</span></div>
    </div>`;
}

// ---------- records ----------
function weekStart(date) {
  const n = toDayNum(date);
  return fromDayNum(n - ((new Date(n * 864e5).getUTCDay() + 6) % 7));
}

function renderRecords() {
  const open = [...document.querySelectorAll('#records details')].map((d) => d.open);
  const options = (sel, all = false) => sortedClubs(state.clubs.filter((c) => all || !c.archived))
    .map((c) => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');

  const list = [...state.visits]
    .filter((v) => !recordsFilter || v.clubId === recordsFilter)
    .sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
  const groups = new Map();
  for (const v of list) {
    const k = weekStart(v.date);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(v);
  }
  const SRC = { url: '快捷', csv: '导入', backfill: '补录', screenshot: '截图' };
  const history = list.length ? [...groups].map(([k, vs]) => `
    <div class="week"><span>${shortDate(k)} 起的一周</span><span class="num">${vs.length} 次</span></div>
    <div class="list">${vs.map((v) => `
      <div class="item" data-action="edit" data-id="${esc(v.id)}" style="--club:${esc(colorOf(v.clubId))}">
        <span class="dot"></span>
        <div class="main"><div class="t">${esc(club(v.clubId).name)}</div>
          <div class="m">${esc([v.notes, SRC[v.source], v.date < state.membership.contractStart ? '合同开始前' : ''].filter(Boolean).join(' · '))}</div></div>
        <div class="r num">${shortDate(v.date)} ${dow(v.date)}<br>${esc(v.time || '')}</div>
      </div>`).join('')}</div>`).join('') : '<div class="list"><div class="empty">还没有记录</div></div>';

  const clubs = sortedClubs().map((c) => `
    <div class="item club-item" data-action="edit-club" data-id="${esc(c.id)}" style="--club:${esc(c.color)}">
      <span class="dot"></span>
      <div class="main"><div class="t">${esc(c.name)}</div><div class="m">${ROLE_LABEL[c.role]}${c.archived ? ' · 已归档' : ''}</div></div>
      <div class="r num">${visitCount(c.id)} 次</div><span class="chev">›</span>
    </div>`).join('');

  const s = { ...DEFAULT_SETTINGS, ...state.settings };
  const m = state.membership;
  const remainingWeeks = (toDayNum(m.contractEnd) - Math.max(toDayNum(today), toDayNum(addDays(m.contractStart, 61)))) / 7;

  $('#records').innerHTML = `
    <div class="section-title"><span>补录一次到访</span></div>
    <form class="card form" id="backfill">
      <label class="f">日期<input type="date" name="date" value="${today}" max="${today}" required></label>
      <label class="f">时间（可选）<input type="time" name="time"></label>
      <label class="f full">门店<select name="club">${options(state.clubs.find((c) => c.role === 'core')?.id)}</select></label>
      <button class="btn full" type="submit">添加</button>
    </form>

    <div class="section-title"><span>历史记录 · 共 <span class="num">${state.visits.length}</span> 次</span>
      <select id="filter" style="width:auto;min-height:30px;padding:4px 10px;font-size:13px;border-radius:9px"><option value="">全部门店</option>${options(recordsFilter, true)}</select></div>
    ${history}

    <div class="section-title"><span>门店</span><span>点按可编辑</span></div>
    <div class="list">${clubs}</div>
    <button class="add-btn" data-action="add-club">＋ 添加门店</button>

    <div class="section-title"><span>导入与导出</span></div>
    <div class="card">
      <details class="group"><summary>粘贴 CSV 导入</summary>
        <textarea id="paste" placeholder="date,time,club&#10;2026-11-22,20:05,Murrumbeena"></textarea>
        <div class="btnrow" style="margin-top:10px"><button class="btn" data-action="import-paste">预览导入</button></div>
        <div class="fine"><p>第一行是表头，至少要有 date 和 club 两列，日期写成 YYYY-MM-DD。导入前会先预览，重复的记录会自动跳过。</p></div>
      </details>
    </div>
    <div class="card"><div class="btnrow">
      <label class="btn ghost" style="text-align:center;display:flex;align-items:center;justify-content:center">导入文件<input type="file" accept=".csv,.json,text/csv,application/json" id="import-file" hidden></label>
      <button class="btn ghost" data-action="export-csv">导出 CSV</button>
      <button class="btn ghost" data-action="backup">完整备份</button>
    </div><div class="fine"><p>上次备份：${state.meta.lastBackup || '从未'}。数据只存在这台设备上，换手机或清理 Safari 之前记得先备份。</p></div></div>

    <div class="section-title"><span>设置</span></div>
    <div class="card"><details class="group"><summary>规则参数</summary>
      <form class="form" id="rules">
        <label class="f">周期长度（天）<input type="number" min="7" max="60" name="periodDays" value="${s.periodDays}"></label>
        <label class="f">最大回溯（天）<select name="maxLookbackDays"><option value="90" ${s.maxLookbackDays === 90 ? 'selected' : ''}>90（保守）</option><option value="60" ${s.maxLookbackDays === 60 ? 'selected' : ''}>60</option></select></label>
        <label class="f">Rule A 连续周期<input type="number" min="1" max="6" name="aPeriods" value="${s.ruleA.periods}"></label>
        <label class="f">Rule A 最少次数<input type="number" min="1" max="30" name="aMin" value="${s.ruleA.minVisits}"></label>
        <label class="f">Rule A 占比阈值 %<input type="number" min="1" max="100" name="aShare" value="${Math.round(s.ruleA.share * 100)}"></label>
        <label class="f">Rule B 连续周期<input type="number" min="1" max="6" name="bPeriods" value="${s.ruleB.periods}"></label>
        <label class="f full" style="flex-direction:row;align-items:center;gap:10px;font-size:14px;color:var(--ink2)"><input type="checkbox" name="includeToday" style="width:20px;min-height:20px" ${s.includeToday ? 'checked' : ''}>“最近 30 天”包含今天（暂定）</label>
        <div class="btnrow full"><button class="btn ghost" type="button" data-action="reset-rules">恢复默认</button><button class="btn" type="submit">保存</button></div>
      </form></details></div>
    <div class="card"><details class="group"><summary>会员信息</summary>
      <div class="fine">
        <p>Home Club ${esc(m.homeClub)} · 学生会员 · 12 个月合同</p>
        <p class="num">${esc(m.contractStart)} 至 ${esc(m.contractEnd)}，${esc(m.freePeriod)}免费，之后 AUD $${Number(m.weeklyFee).toFixed(2)}/周</p>
        <p class="num">如果转到 Murrumbeena，估计要 $${m.transferFeeEstimate}/周（未确认）。保留 Carnegie 每周省约 $${(m.transferFeeEstimate - m.weeklyFee).toFixed(2)}，剩余合同期一共省约 $${Math.max(0, Math.round(remainingWeeks * (m.transferFeeEstimate - m.weeklyFee)))}。</p>
      </div></details></div>
    <div class="foot">AF Tracker · v${VERSION}</div>`;
  document.querySelectorAll('#records details').forEach((d, i) => { if (open[i]) d.open = true; });
}

// ---------- sheets ----------
function openWhatIf(clubId) {
  const ev = A.recommendation.evals[clubId];
  if (!ev) return;
  const rows = sortedClubs(state.clubs.filter((c) => c.role !== 'home' && !c.archived)).map((c) => `
    <tr><td>${esc(c.name)}</td><td class="num">${esc(fmtHeadroom(A.perClub[c.id].headroom))}</td>
    <td class="num ${ev.after[c.id] < 0 ? 'bad' : ''}">${esc(fmtHeadroom(ev.after[c.id]))}</td></tr>`).join('');
  openSheet(`
    <h3>今天去 ${esc(club(clubId).name)}</h3>
    <p class="${ev.safe ? 'ok' : 'bad'}">${ev.safe ? '不会让任何门店满足转店条件。' : esc(ev.reasons.join('；'))}</p>
    ${rows ? `<table><tr><th>门店</th><th>现在</th><th>去了之后</th></tr>${rows}</table>` : ''}
    <div class="btnrow"><button class="btn ghost" data-action="close">关闭</button>
      <button class="btn" data-action="log-from-sheet" data-club="${esc(clubId)}">记录这次到访</button></div>`);
}

function openEditVisit(id) {
  const v = state.visits.find((x) => x.id === id);
  if (!v) return;
  const opts = sortedClubs().map((c) => `<option value="${esc(c.id)}" ${c.id === v.clubId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  openSheet(`
    <h3>编辑到访</h3>
    <form class="form" id="edit-visit" data-id="${esc(id)}" style="margin-top:12px">
      <label class="f">日期<input type="date" name="date" value="${esc(v.date)}" max="${today}" required></label>
      <label class="f">时间<input type="time" name="time" value="${esc(v.time || '')}"></label>
      <label class="f full">门店<select name="club">${opts}</select></label>
      <label class="f full">备注<input name="notes" value="${esc(v.notes || '')}"></label>
      <div class="btnrow full"><button class="btn danger" type="button" data-action="delete-visit" data-id="${esc(id)}">删除</button><button class="btn" type="submit">保存</button></div>
    </form>`);
}

function roleSeg(role) {
  return `<div class="seg-input">
      <label><input type="radio" name="role" value="core" ${role !== 'third' ? 'checked' : ''}>常去门店</label>
      <label><input type="radio" name="role" value="third" ${role === 'third' ? 'checked' : ''}>备用门店</label>
    </div>
    <div class="seg-help">常去门店会被优先推荐，在不触发转店的前提下尽量多去。备用门店只在需要拉低常去门店占比时推荐。</div>`;
}

function openAddClub() {
  openSheet(`
    <h3>添加门店</h3>
    <p>所有 Anytime Fitness 门店的到访都会算进总次数。</p>
    <form id="add-club" style="display:grid;gap:12px">
      <label class="f">门店名称<input name="name" placeholder="例如 Caulfield" autocomplete="off" required></label>
      ${roleSeg('core')}
      <div class="btnrow"><button class="btn ghost" type="button" data-action="close">取消</button><button class="btn" type="submit">添加</button></div>
    </form>`);
  setTimeout(() => $('#add-club input[name=name]')?.focus(), 260);
}

function openEditClub(id) {
  const c = club(id);
  const n = visitCount(id);
  const isHome = c.role === 'home';
  openSheet(`
    <h3 style="display:flex;align-items:center;gap:10px"><span class="dot" style="width:12px;height:12px;border-radius:50%;background:${esc(c.color)}"></span>${esc(c.name)}</h3>
    <p>${isHome ? 'Home Club，不受转店规则影响。' : `${ROLE_LABEL[c.role]} · 共 ${n} 条记录`}</p>
    <form id="edit-club" data-id="${esc(id)}" style="display:grid;gap:12px">
      <label class="f">名称<input name="name" value="${esc(c.name)}" required></label>
      ${isHome ? '' : roleSeg(c.role)}
      ${isHome ? '' : `<label class="f" style="flex-direction:row;align-items:center;gap:10px;font-size:14px;color:var(--ink2)"><input type="checkbox" name="archived" style="width:20px;min-height:20px" ${c.archived ? 'checked' : ''}>归档（隐藏记录按钮，历史仍计入统计）</label>`}
      <div class="btnrow">
        ${isHome ? '' : `<button class="btn danger" type="button" data-action="delete-club" data-id="${esc(id)}">${n ? '无法删除' : '删除'}</button>`}
        <button class="btn" type="submit">保存</button>
      </div>
      ${!isHome && n ? `<div class="seg-help">这家门店有 ${n} 条到访记录，删除会改变统计，所以只能归档。</div>` : ''}
    </form>`);
}

// ---------- import / export ----------
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function backup() {
  state.meta.lastBackup = today;
  await persist();
  download(`af-tracker-backup-${today}.json`, JSON.stringify(state, null, 2), 'application/json');
  render();
}

function previewCSV(text) {
  const parsed = csvToVisits(text, state.clubs);
  const short = (name) => name.replace(/^anytime\s+fitness\s*/i, '').replace(/,\s*vic$/i, '').trim() || name;
  const newClubs = [...new Set(parsed.unknownClubs.filter(Boolean).map(short))]
    .map((name) => ({ id: slug(name), name, role: 'third', archived: false }));
  newClubs.forEach((c, i) => { c.color = PALETTE.filter((p) => !state.clubs.some((x) => x.color === p))[i] || PALETTE[i % PALETTE.length]; });
  const resolve = (v) => v.clubId || state.clubs.find((c) => slug(c.name) === slug(short(v.clubName)))?.id || slug(short(v.clubName));
  const drafts = parsed.visits.map((v) => ({
    id: uid(), date: v.date, time: v.time, notes: v.notes, source: 'csv', createdAt: new Date().toISOString(), clubId: resolve(v),
  })).filter((v) => v.clubId && v.date <= today);
  const fresh = [], dups = [];
  for (const d of drafts) (state.visits.some((x) => isDuplicate(x, d)) || fresh.some((x) => isDuplicate(x, d)) ? dups : fresh).push(d);
  const all = [...state.clubs, ...newClubs];
  const name = (id) => (all.find((c) => c.id === id) || { name: id }).name;
  pending = { fresh, newClubs: newClubs.filter((c) => fresh.some((v) => v.clubId === c.id)) };
  openSheet(`
    <h3>导入预览</h3>
    <p>新记录 <b class="num">${fresh.length}</b> 条${dups.length ? `，重复跳过 ${dups.length} 条` : ''}${parsed.errors.length ? `，${parsed.errors.length} 行有错误` : ''}。</p>
    ${pending.newClubs.length ? `<p class="fine">会新建备用门店：${pending.newClubs.map((c) => esc(c.name)).join('、')}。之后可以在“门店”里改。</p>` : ''}
    ${parsed.errors.length ? `<p class="fine bad">${parsed.errors.slice(0, 4).map(esc).join('<br>')}</p>` : ''}
    ${fresh.length ? `<table><tr><th>日期</th><th>时间</th><th>门店</th></tr>${fresh.slice(0, 15).map((v) => `<tr><td class="num">${v.date}</td><td class="num">${esc(v.time || '')}</td><td>${esc(name(v.clubId))}</td></tr>`).join('')}${fresh.length > 15 ? `<tr><td colspan="3" class="quiet">还有 ${fresh.length - 15} 条</td></tr>` : ''}</table>` : ''}
    <div class="btnrow"><button class="btn ghost" data-action="close">取消</button>
      <button class="btn" data-action="confirm-import" ${fresh.length ? '' : 'disabled'}>导入 ${fresh.length} 条</button></div>`);
}

function previewRestore(text) {
  let data;
  try { data = JSON.parse(text); } catch { toast('文件不是有效的 JSON'); return; }
  if (!data || !Array.isArray(data.visits) || !Array.isArray(data.clubs)) { toast('这不是 AF Tracker 的备份文件'); return; }
  pending = { restore: migrate({ ...DEFAULT_STATE(), ...data, visits: data.visits.filter((v) => isValidDate(v.date)) }) };
  openSheet(`
    <h3>从备份恢复</h3>
    <p>备份里有 <b class="num">${data.visits.length}</b> 条记录、${data.clubs.length} 家门店。</p>
    <p class="bad">恢复会替换这台设备上的全部数据（现在有 ${state.visits.length} 条）。</p>
    <div class="btnrow"><button class="btn ghost" data-action="close">取消</button><button class="btn danger" data-action="confirm-restore">替换并恢复</button></div>`);
}

// ---------- toast & sheet ----------
let toastTimer = null;
function toast(msg, undo) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button>撤销</button>' : ''}`;
  el.classList.add('show');
  if (undo) el.querySelector('button').onclick = () => { el.classList.remove('show'); undo(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), undo ? 5000 : 2200);
}
function openSheet(html) { $('#sheet').innerHTML = html; $('#sheet').classList.add('show'); $('#scrim').classList.add('show'); }
function closeSheet() { $('#sheet').classList.remove('show'); $('#scrim').classList.remove('show'); }

function switchTab(name) {
  currentTab = name;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  renderHeader();
  window.scrollTo({ top: 0 });
}

// ---------- events ----------
function bind() {
  const grid = $('#buttons');
  let timer = null, pressed = null, longFired = false, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(timer); pressed?.classList.remove('pressing'); };
  grid.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.club-btn');
    if (!b) return;
    pressed = b; longFired = false; sx = e.clientX; sy = e.clientY;
    b.classList.add('pressing');
    timer = setTimeout(() => { longFired = true; b.classList.remove('pressing'); openWhatIf(b.dataset.club); }, 450);
  });
  grid.addEventListener('pointermove', (e) => { if (pressed && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) { cancel(); pressed = null; } });
  grid.addEventListener('pointercancel', () => { cancel(); pressed = null; });
  grid.addEventListener('pointerup', (e) => {
    const b = e.target.closest('.club-btn');
    cancel();
    if (b && b === pressed && !longFired) logVisit(b.dataset.club);
    pressed = null;
  });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('keydown', (e) => {
    const b = e.target.closest('.club-btn');
    if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); logVisit(b.dataset.club); }
  });

  $('#scrim').addEventListener('click', closeSheet);
  document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-action]');
    if (!t) return;
    const a = t.dataset.action;
    if (a === 'close') closeSheet();
    else if (a === 'log-force') { closeSheet(); logVisit(t.dataset.club, t.dataset.source, { force: true, date: t.dataset.date }); }
    else if (a === 'log-from-sheet') { closeSheet(); logVisit(t.dataset.club); }
    else if (a === 'window') { analysisWindow = t.dataset.w; renderAnalysis(); }
    else if (a === 'edit') openEditVisit(t.dataset.id);
    else if (a === 'edit-club') openEditClub(t.dataset.id);
    else if (a === 'add-club') openAddClub();
    else if (a === 'backup') backup();
    else if (a === 'export-csv') download(`af-visits-${today}.csv`, toCSV(state.visits, state.clubs), 'text/csv');
    else if (a === 'import-paste') { const txt = $('#paste').value.trim(); if (txt) previewCSV(txt); else toast('先粘贴 CSV 内容'); }
    else if (a === 'reset-rules') { state.settings = {}; await persist(); render(); toast('已恢复默认规则'); }
    else if (a === 'delete-visit') {
      const removed = state.visits.find((v) => v.id === t.dataset.id);
      state.visits = state.visits.filter((v) => v.id !== t.dataset.id);
      await persist(); closeSheet(); render();
      toast('已删除', async () => { state.visits.push(removed); await persist(); render(); });
    } else if (a === 'delete-club') {
      const c = club(t.dataset.id);
      if (visitCount(c.id)) { toast('有到访记录的门店只能归档'); return; }
      state.clubs = state.clubs.filter((x) => x.id !== c.id);
      await persist(); closeSheet(); render(); toast(`已删除 ${c.name}`);
    } else if (a === 'confirm-import' && pending?.fresh) {
      state.clubs.push(...pending.newClubs.filter((c) => !state.clubs.some((x) => x.id === c.id)));
      state.visits.push(...pending.fresh);
      const n = pending.fresh.length;
      pending = null;
      const ta = $('#paste'); if (ta) ta.value = '';
      await persist(); closeSheet(); render(); toast(`已导入 ${n} 条`);
    } else if (a === 'confirm-restore' && pending?.restore) {
      state = pending.restore; pending = null;
      await persist(); closeSheet(); render(); toast('已恢复');
    }
  });

  document.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.id === 'backfill') {
      const date = fd.get('date');
      if (!isValidDate(date) || date > today) { toast('日期无效'); return; }
      await logVisit(fd.get('club'), 'backfill', { date, time: fd.get('time') || null });
    } else if (f.id === 'edit-visit') {
      const v = state.visits.find((x) => x.id === f.dataset.id);
      const date = fd.get('date');
      if (!isValidDate(date) || date > today) { toast('日期无效'); return; }
      Object.assign(v, { date, time: fd.get('time') || null, clubId: fd.get('club'), notes: (fd.get('notes') || '').trim() || null });
      await persist(); closeSheet(); render(); toast('已保存');
    } else if (f.id === 'add-club') {
      const name = (fd.get('name') || '').trim().replace(/^anytime\s+fitness\s*/i, '');
      if (!name) return;
      if (state.clubs.some((c) => slug(c.name) === slug(name))) { toast(`${name} 已经存在`); return; }
      let id = slug(name);
      while (state.clubs.some((c) => c.id === id)) id += '-2';
      state.clubs.push({ id, name, role: fd.get('role') === 'third' ? 'third' : 'core', color: nextColor(), archived: false });
      await persist(); closeSheet(); render(); toast(`已添加 ${name}`);
    } else if (f.id === 'edit-club') {
      const c = club(f.dataset.id);
      c.name = (fd.get('name') || '').trim() || c.name;
      if (c.role !== 'home') { c.role = fd.get('role') === 'third' ? 'third' : 'core'; c.archived = fd.get('archived') === 'on'; }
      await persist(); closeSheet(); render(); toast('已保存');
    } else if (f.id === 'rules') {
      const num = (k, lo, hi) => Math.min(hi, Math.max(lo, Number(fd.get(k))));
      state.settings = {
        periodDays: num('periodDays', 7, 60),
        maxLookbackDays: Number(fd.get('maxLookbackDays')),
        includeToday: fd.get('includeToday') === 'on',
        ruleA: { periods: num('aPeriods', 1, 6), minVisits: num('aMin', 1, 30), share: num('aShare', 1, 100) / 100 },
        ruleB: { ...DEFAULT_SETTINGS.ruleB, periods: num('bPeriods', 1, 6) },
      };
      await persist(); render(); toast('规则已更新');
    }
  });

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'filter') { recordsFilter = t.value; renderRecords(); }
    else if (t.id === 'import-file' && t.files[0]) {
      const file = t.files[0];
      const text = await file.text();
      t.value = '';
      if (file.name.endsWith('.json') || text.trim().startsWith('{')) previewRestore(text); else previewCSV(text);
    }
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden && todayIn(TZ) !== today) render(); });
}

boot();
