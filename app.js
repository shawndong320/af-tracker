import {
  DEFAULT_SETTINGS, RULE_NOTES, analyze, todayIn, timeIn, shortDate, toDayNum, fromDayNum, addDays,
  fmtHeadroom, toCSV, csvToVisits, isDuplicate, isValidDate,
} from './engine.js';
import { load, save, storageMode, requestPersistence } from './storage.js';

const VERSION = '1.0.0';
const TZ = 'Australia/Melbourne';
const COLORS = {
  carnegie: 'var(--c-carnegie)', murrumbeena: 'var(--c-murrumbeena)', caulfield: 'var(--c-caulfield)',
};
const EXTRA_COLORS = ['var(--c-third)', '#c084fc', '#7c3aed', '#a855f7', '#6d28d9'];
const ROLE_LABEL = { home: 'Home Club', core: '核心门店', third: '第三家', other: '其他' };
const ROLE_ORDER = { core: 0, third: 1, other: 2, home: 3 };
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const DEFAULT_STATE = () => ({
  version: 1,
  clubs: [
    { id: 'murrumbeena', name: 'Murrumbeena', role: 'core', archived: false },
    { id: 'caulfield', name: 'Caulfield', role: 'core', archived: false },
    { id: 'carnegie', name: 'Carnegie', role: 'home', archived: false },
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
let A = null; // current analysis
let analysisWindow = 'w30';
let recordsFilter = '';
let riskOpen = false;

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => `${Math.round(x * 100)}%`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
const club = (id) => state.clubs.find((c) => c.id === id) || { id, name: id || '未知门店', role: 'other' };
const colorOf = (id) => {
  const c = club(id);
  if (c.color) return c.color;
  if (COLORS[id]) return COLORS[id];
  const extras = state.clubs.filter((x) => !COLORS[x.id]);
  return EXTRA_COLORS[Math.max(0, extras.findIndex((x) => x.id === id)) % EXTRA_COLORS.length];
};
const sortedClubs = (list = state.clubs) => [...list].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
const slug = (name) => name.toLowerCase().replace(/anytime fitness/g, '').trim().replace(/[^a-z0-9一-鿿]+/g, '-').replace(/^-|-$/g, '') || uid().slice(0, 8);

function engineSettings() {
  const first = state.visits.reduce((m, v) => (m && m < v.date ? m : v.date), null);
  const cs = state.membership.contractStart;
  const trackingStart = first && first < cs ? first : cs;
  return { ...state.settings, trackingStart };
}

async function persist() {
  await save(state);
}

// ---------- boot ----------
async function boot() {
  state = (await load()) || DEFAULT_STATE();
  state.settings = state.settings || {};
  state.meta = state.meta || {};
  requestPersistence();
  await handleUrlLog();
  render();
  bindGlobal();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function handleUrlLog() {
  const params = new URLSearchParams(location.search);
  const key = params.get('log');
  if (!key) return;
  params.delete('log');
  const clean = location.pathname + (params.toString() ? `?${params}` : '') + location.hash;
  history.replaceState(null, '', clean);
  const target = state.clubs.find((c) => c.id === key.toLowerCase() || slug(c.name) === slug(key));
  if (!target) { setTimeout(() => toast(`找不到门店“${key}”`), 300); return; }
  setTimeout(() => logVisit(target.id, 'url'), 200);
}

// ---------- actions ----------
async function logVisit(clubId, source = 'manual', { force = false, date = today, time = timeIn(TZ), notes = null } = {}) {
  const existing = state.visits.find((v) => v.date === date && v.clubId === clubId);
  if (existing && !force) {
    openSheet(`
      <h3>今天已经记录过 ${esc(club(clubId).name)}</h3>
      <p class="quiet">${existing.time ? `记录时间 ${esc(existing.time)}。` : ''}真的去了两次吗？重复记录会让统计偏高。</p>
      <div class="btnrow">
        <button class="btn ghost" data-action="close-sheet">取消</button>
        <button class="btn" data-action="log-force" data-club="${esc(clubId)}" data-source="${esc(source)}">再记一次</button>
      </div>`);
    return;
  }
  const visit = { id: uid(), date, time, clubId, notes, source, createdAt: new Date().toISOString() };
  state.visits.push(visit);
  await persist();
  render();
  toast(`已记录 ${club(clubId).name}${date !== today ? `（${shortDate(date)}）` : ''}`, async () => {
    state.visits = state.visits.filter((v) => v.id !== visit.id);
    await persist();
    render();
    toast('已撤销');
  });
  if (navigator.vibrate) navigator.vibrate(12);
}

async function deleteVisit(id) {
  const removed = state.visits.find((v) => v.id === id);
  state.visits = state.visits.filter((v) => v.id !== id);
  await persist();
  closeSheet();
  render();
  toast('已删除', async () => {
    state.visits.push(removed);
    await persist();
    render();
  });
}

// ---------- render ----------
function render() {
  today = todayIn(TZ);
  A = analyze(state.visits, state.clubs, engineSettings(), today);
  const d = new Date(toDayNum(today) * 864e5);
  $('#today').textContent = `${shortDate(today)} ${WEEKDAY[d.getUTCDay()]} · 墨尔本`;
  renderBackupBanner();
  renderRisk();
  renderRec();
  renderButtons();
  renderHeadroom();
  renderAnalysis();
  renderRecords();
}

function renderBackupBanner() {
  const el = $('#banner');
  const last = state.meta.lastBackup;
  const days = last ? toDayNum(today) - toDayNum(last) : Infinity;
  const msgs = [];
  if (storageMode() !== 'indexeddb') msgs.push(storageMode() === 'memory' ? '当前环境无法保存数据，关闭页面后会丢失。请导出备份。' : '正在使用备用存储，建议定期导出备份。');
  if (state.visits.length >= 3 && days > 14) msgs.push(last ? `已 ${days} 天没有备份。` : '还没有备份过数据。');
  el.innerHTML = msgs.length ? `<div class="banner"><span>${esc(msgs.join(' '))}</span><button class="btn ghost small" data-action="backup">导出备份</button></div>` : '';
}

const LEVEL = {
  safe: { icon: '✓', text: '安全' },
  caution: { icon: '!', text: '需要关注' },
  high: { icon: '▲', text: '高风险' },
  accumulating: { icon: '…', text: '数据积累中' },
};

function renderRisk() {
  const r = A.risk;
  const el = $('#risk');
  el.className = `card risk ${r.level}`;
  const n30 = A.windows.w30.total;
  let main = `最近 30 天 ${n30} 次`;
  let extra = '';
  if (r.level === 'accumulating') {
    main = `已记录 ${r.progress.days}/${r.progress.need} 天 · 最近 30 天 ${n30} 次`;
    extra = `<div class="progress"><div style="width:${Math.min(100, (r.progress.days / r.progress.need) * 100)}%"></div></div>`;
  } else if (r.reasons.length) {
    main = r.reasons[0];
  }
  const more = riskOpen && r.reasons.length > (r.level === 'accumulating' ? 0 : 1)
    ? `<ul class="more">${r.reasons.slice(r.level === 'accumulating' ? 0 : 1).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
  const countHint = r.reasons.length > 1 && !riskOpen ? ` <span class="quiet small">+${r.reasons.length - 1}</span>` : '';
  el.innerHTML = `<span class="badge ${r.level}">${LEVEL[r.level].icon} ${LEVEL[r.level].text}</span>
    <div class="text">${esc(main)}${countHint}${extra}${more}</div>`;
}

function renderRec() {
  const rec = A.recommendation;
  const el = $('#rec');
  if (!rec.clubId) { el.innerHTML = '<div class="label">没有可推荐的门店</div>'; return; }
  el.style.setProperty('--rec-color', colorOf(rec.clubId));
  el.innerHTML = `
    <div class="label">下次去</div>
    <div class="club">${esc(club(rec.clubId).name)}</div>
    <div class="why">${esc(rec.why)}</div>
    ${rec.notes.length ? `<ul class="notes">${rec.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
    <div class="foot">规则含待确认项（90 天回溯、周期切法），按保守口径计算。</div>`;
}

function renderButtons() {
  const el = $('#buttons');
  const list = sortedClubs(state.clubs.filter((c) => !c.archived));
  el.innerHTML = list.map((c) => {
    const n = A.perClub[c.id]?.n30 || 0;
    const rec = A.recommendation.clubId === c.id;
    return `<button class="clubbtn ${rec ? 'recommended' : ''} ${c.role === 'home' ? 'home' : ''}" style="--club:${colorOf(c.id)}" data-club="${esc(c.id)}">
      ${rec ? '<span class="tag">推荐</span>' : ''}
      <span class="name">${esc(c.name)}</span>
      <span class="sub num">30 天 ${n} 次</span>
    </button>`;
  }).join('');
}

function renderHeadroom() {
  const el = $('#headroom');
  const w = A.windows.w30;
  const rows = sortedClubs(state.clubs.filter((c) => c.role !== 'home' && (!c.archived || (A.perClub[c.id]?.n30 || 0) > 0)));
  const home = state.clubs.find((c) => c.role === 'home');
  const html = rows.map((c) => {
    const p = A.perClub[c.id];
    const h = p.headroom;
    const cls = h < 0 ? 'over' : h === 0 ? 'zero' : '';
    const st = h >= 0 && p.stressSingleA && p.stressSingleA.days <= 14
      ? `<span class="stress">若停训，${shortDate(p.stressSingleA.date)} 会达到 ${p.stressSingleA.n}/${p.stressSingleA.N}</span>` : '';
    return `<div class="hr-row" style="--club:${colorOf(c.id)}">
      <span class="dot"></span>
      <div class="who">${esc(c.name)}<span class="n num">30 天 ${p.n30} 次 · ${pct(p.share30)}</span></div>
      <div class="val num ${cls}">${esc(fmtHeadroom(h))}${st}</div>
    </div>`;
  }).join('');
  const homeRow = home ? `<div class="hr-row" style="--club:${colorOf(home.id)}"><span class="dot"></span>
      <div class="who quiet">${esc(home.name)}<span class="n">Home Club，不受转店规则影响</span></div>
      <div class="val num quiet" style="font-weight:500">${A.perClub[home.id].n30} 次</div></div>` : '';
  el.innerHTML = `<h2>余量 <span class="quiet small" style="font-weight:400">· 当前 30 天窗口内还能再去几次</span></h2>
    ${html}${homeRow}
    <div class="total num">最近 30 天共 ${w.total} 次（${shortDate(w.from)}–${shortDate(w.to)}，含今天）</div>`;
}

const WINDOW_LABEL = { w30: '最近 30 天', prev30: '前 30 天', w60: '最近 60 天', w90: '最近 90 天' };

function renderAnalysis() {
  const w = A.windows[analysisWindow];
  const seg = Object.entries(WINDOW_LABEL).map(([k, v]) =>
    `<button class="${k === analysisWindow ? 'on' : ''}" data-action="window" data-w="${k}">${v}</button>`).join('');
  const ids = new Set([...state.clubs.map((c) => c.id), ...Object.keys(w.byClub)]);
  const bars = sortedClubs([...ids].map(club)).map((c) => {
    const n = w.byClub[c.id] || 0;
    if (!n && c.archived) return '';
    const s = w.total ? n / w.total : 0;
    return `<div class="bar" style="--club:${colorOf(c.id)}">
      <div class="lbl">${esc(c.name)}</div>
      <div class="track"><div class="fill" style="width:${s * 100}%"></div><div class="line50"></div><div class="txt num">${n} 次 · ${pct(s)}</div></div>
    </div>`;
  }).join('');
  const rules = sortedClubs(state.clubs.filter((c) => c.role !== 'home')).map((c) => {
    const p = A.perClub[c.id];
    const block = (name, r, label) => `
      <div class="rule">
        <div class="head"><span>${esc(c.name)} · Rule ${name}</span>
          <span class="badge ${r.triggered ? 'high' : r.streak ? 'caution' : 'safe'}">${r.triggered ? '已满足连续条件' : r.streak ? `连续 ${r.streak}/${r.P} 期` : '未满足'}</span></div>
        <ul>${r.periods.map((x, i) => `<li class="num">周期 ${i + 1}（${shortDate(x.from)}–${shortDate(x.to)}）：${x.n}/${x.N} 次${x.N ? `，${pct(x.n / x.N)}` : ''} ${x.met ? `<b class="bad">满足${label}</b>` : '未满足'}</li>`).join('')}</ul>
      </div>`;
    return block('A', p.ruleA, '（≥4 次且 ≥50%）') + block('B', p.ruleB, '（100%）');
  }).join('');
  const s = A.settings;
  $('#analysis').innerHTML = `
    <div class="card">
      <h2>门店占比</h2>
      <div class="seg">${seg}</div>
      <div class="bars">${bars}</div>
      <div class="axisnote">红色虚线 = 50% · ${shortDate(w.from)}–${shortDate(w.to)} 共 ${w.total} 次${analysisWindow === 'w90' ? ' · <span class="badge pending">90 天待确认</span>' : ''}</div>
    </div>
    <div class="card"><h2>转店规则检测</h2>${rules}</div>
    <div class="card">
      <h2>规则口径</h2>
      <div class="rule"><div class="head"><span>Rule A：连续 ${s.ruleA.periods} 个周期，每期 ≥${s.ruleA.minVisits} 次且 ≥${pct(s.ruleA.share)}</span><span class="badge confirmed">已确认</span></div></div>
      <div class="rule"><div class="head"><span>Rule B：连续 ${s.ruleB.periods} 个周期，每期 100% 在同一家</span><span class="badge confirmed">已确认</span></div></div>
      <div class="rule"><div class="head"><span>按最近到访滚动计算，分母含所有门店</span><span class="badge confirmed">已确认</span></div></div>
      <div class="rule"><div class="head"><span>${esc(RULE_NOTES.periodSplit.text)}</span><span class="badge assumed">暂定</span></div></div>
      <div class="rule"><div class="head"><span>${esc(RULE_NOTES.lookback90.text)}</span><span class="badge pending">待确认</span></div></div>
    </div>
    ${A.stress.full ? `<div class="card"><h2>停训压力测试</h2><p class="small">若从明天起不再训练，${shortDate(A.stress.full.date)} 起 ${esc(club(A.stress.full.clubId).name)} 会连续满足 Rule ${A.stress.full.rule}。在此之前去一次其他门店即可避免。</p></div>` : ''}`;
}

function weekStart(date) {
  const n = toDayNum(date);
  const dow = new Date(n * 864e5).getUTCDay();
  return fromDayNum(n - ((dow + 6) % 7));
}

function renderRecords() {
  const clubsOpts = (sel, includeArchived = false) => sortedClubs(state.clubs.filter((c) => includeArchived || !c.archived))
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
  const contract = state.membership.contractStart;
  const SRC = { manual: '', url: '快捷', csv: 'CSV', screenshot: '截图', backfill: '补录', restore: '恢复' };
  const listHtml = list.length ? [...groups].map(([k, vs]) => `
    <div class="week"><span>${shortDate(k)} 那一周</span><span>${vs.length} 次</span></div>
    ${vs.map((v) => {
      const d = new Date(toDayNum(v.date) * 864e5);
      return `<div class="visit" data-action="edit" data-id="${esc(v.id)}" style="--club:${colorOf(v.clubId)}">
        <span class="dot"></span>
        <div class="d num">${shortDate(v.date)} ${WEEKDAY[d.getUTCDay()]}<br><span class="quiet small">${esc(v.time || '')}</span></div>
        <div class="c">${esc(club(v.clubId).name)}${v.notes ? `<span class="notes">${esc(v.notes)}</span>` : ''}</div>
        <span class="src">${v.date < contract ? '合同前 ' : ''}${esc(SRC[v.source] ?? '')}</span>
      </div>`;
    }).join('')}`).join('') : '<div class="empty">还没有记录。用上面的表单补录，或导入 CSV。</div>';

  const s = { ...DEFAULT_SETTINGS, ...state.settings };
  const m = state.membership;
  const openDetails = [...document.querySelectorAll('#records details')].map((d) => d.open);
  queueMicrotask(() => document.querySelectorAll('#records details').forEach((d, i) => { if (openDetails[i]) d.open = true; }));
  $('#records').innerHTML = `
    <div class="card">
      <h2>补录到访</h2>
      <form class="form" id="backfill">
        <label class="f">日期<input type="date" name="date" value="${today}" max="${today}" required></label>
        <label class="f">时间（可选）<input type="time" name="time"></label>
        <label class="f full">门店<select name="club">${clubsOpts(state.clubs.find((c) => c.role === 'core')?.id)}</select></label>
        <label class="f full">备注（可选）<input name="notes" placeholder="例如：腿日"></label>
        <button class="btn full" type="submit">添加</button>
      </form>
    </div>

    <div class="card">
      <div style="display:flex;gap:8px;align-items:center;justify-content:space-between">
        <h2 style="margin:0">历史记录 <span class="quiet small num" style="font-weight:400">共 ${state.visits.length} 次</span></h2>
        <select id="filter" style="width:auto;min-height:34px;padding:5px 8px"><option value="">全部门店</option>${clubsOpts(recordsFilter, true)}</select>
      </div>
      ${listHtml}
    </div>

    <details class="card"><summary>导入与导出</summary>
      <p class="small quiet">CSV 列：date,time,club,notes,source；日期格式 YYYY-MM-DD。导入前会先预览并去重。Anytime App 截图可以先发给 Claude 转成 CSV。</p>
      <div class="btnrow">
        <button class="btn ghost" data-action="export-csv">导出 CSV</button>
        <button class="btn ghost" data-action="backup">导出完整备份</button>
      </div>
      <div class="btnrow" style="margin-top:8px">
        <label class="btn ghost" style="text-align:center">导入 CSV<input type="file" accept=".csv,text/csv" id="import-csv" hidden></label>
        <label class="btn ghost" style="text-align:center">从备份恢复<input type="file" accept=".json,application/json" id="import-json" hidden></label>
      </div>
      <p class="small quiet">上次备份：${state.meta.lastBackup || '从未'} · 存储方式：${storageMode()}</p>
    </details>

    <details class="card"><summary>门店管理</summary>
      ${sortedClubs().map((c) => `
        <div class="clubrow" style="--club:${colorOf(c.id)}">
          <div style="display:flex;gap:8px;align-items:center"><span class="dot"></span><input value="${esc(c.name)}" data-club-name="${esc(c.id)}"></div>
          <select data-club-role="${esc(c.id)}" ${c.role === 'home' ? 'disabled' : ''}>
            ${['core', 'third', 'other', ...(c.role === 'home' ? ['home'] : [])].map((r) => `<option value="${r}" ${r === c.role ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}
          </select>
          ${c.role !== 'home' ? `<label class="small quiet" style="grid-column:1/-1;display:flex;gap:6px;align-items:center"><input type="checkbox" style="width:auto;min-height:0" data-club-archive="${esc(c.id)}" ${c.archived ? 'checked' : ''}> 归档（不再显示按钮，历史保留）</label>` : ''}
        </div>`).join('')}
      <form class="form" id="addclub" style="margin-top:10px">
        <label class="f">新门店名称<input name="name" placeholder="例如 Glen Iris" required></label>
        <label class="f">角色<select name="role"><option value="third">第三家</option><option value="other">其他</option></select></label>
        <button class="btn full" type="submit">添加门店</button>
      </form>
    </details>

    <details class="card"><summary>规则参数</summary>
      <form class="form" id="rules">
        <label class="f">周期长度（天）<input type="number" min="7" max="60" name="periodDays" value="${s.periodDays}"></label>
        <label class="f">最大回溯（天） <select name="maxLookbackDays"><option value="90" ${s.maxLookbackDays === 90 ? 'selected' : ''}>90（保守）</option><option value="60" ${s.maxLookbackDays === 60 ? 'selected' : ''}>60</option></select></label>
        <label class="f">Rule A 连续周期<input type="number" min="1" max="6" name="aPeriods" value="${s.ruleA.periods}"></label>
        <label class="f">Rule A 每期最少次数<input type="number" min="1" max="30" name="aMin" value="${s.ruleA.minVisits}"></label>
        <label class="f">Rule A 占比阈值（%）<input type="number" min="1" max="100" name="aShare" value="${Math.round(s.ruleA.share * 100)}"></label>
        <label class="f">Rule B 连续周期<input type="number" min="1" max="6" name="bPeriods" value="${s.ruleB.periods}"></label>
        <label class="f full" style="flex-direction:row;gap:8px;align-items:center"><input type="checkbox" style="width:auto;min-height:0" name="includeToday" ${s.includeToday ? 'checked' : ''}> “最近 30 天”包含今天 <span class="badge assumed">暂定</span></label>
        <div class="btnrow full"><button class="btn ghost" type="button" data-action="reset-rules">恢复默认</button><button class="btn" type="submit">保存并重算</button></div>
      </form>
    </details>

    <details class="card"><summary>会员信息</summary>
      <div class="small">
        <p>Home Club：${esc(m.homeClub)} · 学生会员 · 12 个月合同</p>
        <p class="num">合同 ${esc(m.contractStart)} 至 ${esc(m.contractEnd)} · ${esc(m.freePeriod)}免费 · 之后 AUD $${Number(m.weeklyFee).toFixed(2)}/周</p>
        <p class="quiet num">若转到 Murrumbeena 估计 $${m.transferFeeEstimate}/周（未确认），保留 Carnegie 每周约省 $${(m.transferFeeEstimate - m.weeklyFee).toFixed(2)}，剩余合同约省 $${Math.round(((toDayNum(m.contractEnd) - Math.max(toDayNum(today), toDayNum(addDays(m.contractStart, 61)))) / 7) * (m.transferFeeEstimate - m.weeklyFee))}。</p>
      </div>
    </details>
    <p class="small quiet" style="text-align:center">AF Tracker v${VERSION} · 数据只保存在这台设备上</p>`;
}

// ---------- what-if ----------
function openWhatIf(clubId) {
  const ev = A.recommendation.evals[clubId];
  if (!ev) return;
  const rows = sortedClubs(state.clubs.filter((c) => c.role !== 'home' && !c.archived)).map((c) => {
    const before = A.perClub[c.id].headroom;
    const after = ev.after[c.id];
    return `<tr><td>${esc(c.name)}</td><td class="num">${esc(fmtHeadroom(before))}</td><td class="num ${after < 0 ? 'bad' : ''}">${esc(fmtHeadroom(after))}</td></tr>`;
  }).join('');
  openSheet(`
    <h3>今天去 ${esc(club(clubId).name)} 之后</h3>
    <p class="${ev.safe ? 'ok' : 'bad'}">${ev.safe ? '✓ 不会让任何门店满足转店条件' : `▲ ${esc(ev.reasons.join('；'))}`}</p>
    <table><tr><th>门店</th><th>现在</th><th>去之后</th></tr>${rows}</table>
    <div class="btnrow">
      <button class="btn ghost" data-action="close-sheet">关闭</button>
      <button class="btn" data-action="log-from-sheet" data-club="${esc(clubId)}">记录这次到访</button>
    </div>`);
}

function openEdit(id) {
  const v = state.visits.find((x) => x.id === id);
  if (!v) return;
  const opts = sortedClubs().map((c) => `<option value="${esc(c.id)}" ${c.id === v.clubId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  openSheet(`
    <h3>编辑到访</h3>
    <form class="form" id="editform" data-id="${esc(id)}">
      <label class="f">日期<input type="date" name="date" value="${esc(v.date)}" max="${today}" required></label>
      <label class="f">时间<input type="time" name="time" value="${esc(v.time || '')}"></label>
      <label class="f full">门店<select name="club">${opts}</select></label>
      <label class="f full">备注<input name="notes" value="${esc(v.notes || '')}"></label>
      <div class="btnrow full">
        <button class="btn danger" type="button" data-action="delete" data-id="${esc(id)}">删除</button>
        <button class="btn" type="submit">保存</button>
      </div>
    </form>`);
}

// ---------- import / export ----------
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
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

let pendingImport = null;
async function importCSVText(text) {
  const parsed = csvToVisits(text, state.clubs);
  const short = (name) => name.replace(/^anytime\s+fitness\s*/i, '').trim() || name;
  const newClubs = parsed.unknownClubs.filter(Boolean).map((name) => ({ id: slug(name), name: short(name), role: 'other', archived: false }));
  const drafts = parsed.visits.map((v) => ({
    id: uid(), date: v.date, time: v.time, notes: v.notes, source: 'csv', createdAt: new Date().toISOString(),
    clubId: v.clubId || (v.clubName ? slug(v.clubName) : null),
  })).filter((v) => v.clubId && v.date <= today);
  const allClubs = [...state.clubs, ...newClubs];
  const fresh = [], dups = [];
  for (const d of drafts) {
    if (state.visits.some((x) => isDuplicate(x, d)) || fresh.some((x) => isDuplicate(x, d))) dups.push(d); else fresh.push(d);
  }
  pendingImport = { fresh, newClubs };
  openSheet(`
    <h3>导入预览</h3>
    <p>新记录 <b class="num">${fresh.length}</b> 条，重复跳过 <b class="num">${dups.length}</b> 条${parsed.errors.length ? `，错误 <b class="num">${parsed.errors.length}</b> 行` : ''}。</p>
    ${newClubs.length ? `<p class="small">将新建门店（角色“其他”，可在门店管理里改为第三家）：${newClubs.map((c) => esc(c.name)).join('、')}</p>` : ''}
    ${parsed.errors.length ? `<p class="small bad">${parsed.errors.slice(0, 5).map(esc).join('<br>')}</p>` : ''}
    ${fresh.length ? `<table><tr><th>日期</th><th>时间</th><th>门店</th></tr>${fresh.slice(0, 12).map((v) => `<tr><td class="num">${v.date}</td><td>${esc(v.time || '')}</td><td>${esc(allClubs.find((c) => c.id === v.clubId).name)}</td></tr>`).join('')}${fresh.length > 12 ? `<tr><td colspan="3" class="quiet">……还有 ${fresh.length - 12} 条</td></tr>` : ''}</table>` : ''}
    <div class="btnrow">
      <button class="btn ghost" data-action="close-sheet">取消</button>
      <button class="btn" data-action="confirm-import" ${fresh.length ? '' : 'disabled'}>导入 ${fresh.length} 条</button>
    </div>`);
}

async function restoreJSON(text) {
  let data;
  try { data = JSON.parse(text); } catch { toast('文件不是有效的 JSON'); return; }
  if (!data || !Array.isArray(data.visits) || !Array.isArray(data.clubs)) { toast('不是 AF Tracker 的备份文件'); return; }
  const bad = data.visits.filter((v) => !isValidDate(v.date));
  openSheet(`
    <h3>从备份恢复</h3>
    <p>备份里有 <b class="num">${data.visits.length}</b> 条记录、${data.clubs.length} 家门店${bad.length ? `，其中 ${bad.length} 条日期无效会被跳过` : ''}。</p>
    <p class="bad small">恢复会替换当前设备上的全部数据（当前 ${state.visits.length} 条）。</p>
    <div class="btnrow"><button class="btn ghost" data-action="close-sheet">取消</button><button class="btn danger" data-action="confirm-restore">替换并恢复</button></div>`);
  pendingImport = { restore: { ...DEFAULT_STATE(), ...data, visits: data.visits.filter((v) => isValidDate(v.date)) } };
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
function openSheet(html) {
  $('#sheet').innerHTML = html;
  $('#sheet').classList.add('show');
  $('#scrim').classList.add('show');
}
function closeSheet() {
  $('#sheet').classList.remove('show');
  $('#scrim').classList.remove('show');
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  window.scrollTo({ top: 0 });
}

// ---------- events ----------
function bindGlobal() {
  // log buttons: tap = log, long-press = what-if
  const grid = $('#buttons');
  let timer = null, pressed = null, longFired = false, startX = 0, startY = 0;
  grid.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.clubbtn');
    if (!b) return;
    pressed = b; longFired = false; startX = e.clientX; startY = e.clientY;
    b.classList.add('pressing');
    timer = setTimeout(() => { longFired = true; b.classList.remove('pressing'); openWhatIf(b.dataset.club); }, 450);
  });
  const cancel = () => { clearTimeout(timer); if (pressed) pressed.classList.remove('pressing'); };
  grid.addEventListener('pointermove', (e) => { if (pressed && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) { cancel(); pressed = null; } });
  grid.addEventListener('pointercancel', () => { cancel(); pressed = null; });
  grid.addEventListener('pointerup', (e) => {
    const b = e.target.closest('.clubbtn');
    cancel();
    if (b && b === pressed && !longFired) logVisit(b.dataset.club);
    pressed = null;
  });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('keydown', (e) => {
    const b = e.target.closest('.clubbtn');
    if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); logVisit(b.dataset.club); }
  });

  $('#risk').addEventListener('click', () => { riskOpen = !riskOpen; renderRisk(); });
  $('#scrim').addEventListener('click', closeSheet);
  document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-action]');
    if (!t) return;
    const act = t.dataset.action;
    if (act === 'close-sheet') closeSheet();
    else if (act === 'log-force') { closeSheet(); logVisit(t.dataset.club, t.dataset.source, { force: true }); }
    else if (act === 'log-from-sheet') { closeSheet(); logVisit(t.dataset.club); }
    else if (act === 'window') { analysisWindow = t.dataset.w; renderAnalysis(); }
    else if (act === 'edit') openEdit(t.dataset.id);
    else if (act === 'delete') deleteVisit(t.dataset.id);
    else if (act === 'backup') backup();
    else if (act === 'export-csv') download(`af-visits-${today}.csv`, toCSV(state.visits, state.clubs), 'text/csv');
    else if (act === 'reset-rules') { state.settings = {}; await persist(); render(); toast('已恢复默认规则'); }
    else if (act === 'confirm-import' && pendingImport?.fresh) {
      state.clubs.push(...pendingImport.newClubs.filter((c) => !state.clubs.some((x) => x.id === c.id)));
      state.visits.push(...pendingImport.fresh);
      const n = pendingImport.fresh.length;
      pendingImport = null;
      await persist(); closeSheet(); render(); toast(`已导入 ${n} 条`);
    } else if (act === 'confirm-restore' && pendingImport?.restore) {
      state = pendingImport.restore;
      pendingImport = null;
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
      await logVisit(fd.get('club'), 'backfill', { date, time: fd.get('time') || null, notes: (fd.get('notes') || '').trim() || null });
    } else if (f.id === 'editform') {
      const v = state.visits.find((x) => x.id === f.dataset.id);
      const date = fd.get('date');
      if (!isValidDate(date) || date > today) { toast('日期无效'); return; }
      Object.assign(v, { date, time: fd.get('time') || null, clubId: fd.get('club'), notes: (fd.get('notes') || '').trim() || null });
      await persist(); closeSheet(); render(); toast('已保存');
    } else if (f.id === 'addclub') {
      const name = (fd.get('name') || '').trim();
      if (!name) return;
      let id = slug(name);
      while (state.clubs.some((c) => c.id === id)) id += '-2';
      state.clubs.push({ id, name, role: fd.get('role'), archived: false });
      await persist(); render(); toast(`已添加 ${name}`);
    } else if (f.id === 'rules') {
      const num = (k, lo, hi) => Math.min(hi, Math.max(lo, Number(fd.get(k))));
      state.settings = {
        periodDays: num('periodDays', 7, 60),
        maxLookbackDays: Number(fd.get('maxLookbackDays')),
        includeToday: fd.get('includeToday') === 'on',
        ruleA: { periods: num('aPeriods', 1, 6), minVisits: num('aMin', 1, 30), share: num('aShare', 1, 100) / 100 },
        ruleB: { ...DEFAULT_SETTINGS.ruleB, periods: num('bPeriods', 1, 6) },
      };
      await persist(); render(); toast('规则已更新，统计已重算');
    }
  });

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'filter') { recordsFilter = t.value; renderRecords(); }
    else if (t.id === 'import-csv' && t.files[0]) { importCSVText(await t.files[0].text()); t.value = ''; }
    else if (t.id === 'import-json' && t.files[0]) { restoreJSON(await t.files[0].text()); t.value = ''; }
    else if (t.dataset.clubName) { const c = club(t.dataset.clubName); c.name = t.value.trim() || c.name; await persist(); render(); }
    else if (t.dataset.clubRole) { club(t.dataset.clubRole).role = t.value; await persist(); render(); }
    else if (t.dataset.clubArchive) { club(t.dataset.clubArchive).archived = t.checked; await persist(); render(); }
  });

  // a new day may have started while the app was in the background
  document.addEventListener('visibilitychange', () => { if (!document.hidden && todayIn(TZ) !== today) render(); });
  document.body.classList.add('wide');
}

boot();
