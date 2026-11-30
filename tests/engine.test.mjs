import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS as S, toDayNum, fromDayNum, addDays, todayIn, isValidDate,
  headroom, meetsRule, buildIndex, evaluateRule, stressTest, analyze, evaluateCandidate,
  csvToVisits, toCSV, isDuplicate,
} from '../engine.js';

const CLUBS = [
  { id: 'carnegie', name: 'Carnegie', role: 'home' },
  { id: 'murrumbeena', name: 'Murrumbeena', role: 'core' },
  { id: 'caulfield', name: 'Caulfield', role: 'core' },
];
const WITH_THIRD = [...CLUBS, { id: 'third', name: 'Third', role: 'third' }];
const v = (date, clubId) => ({ date, clubId });
// n visits to clubId, one per day, going backwards from `end`
const run = (end, clubId, n, step = 1) => Array.from({ length: n }, (_, i) => v(addDays(end, -i * step), clubId));

test('day numbers round-trip across Melbourne DST changes', () => {
  for (const d of ['2026-04-05', '2026-10-04', '2026-10-05', '2027-02-28', '2028-02-29']) {
    assert.equal(fromDayNum(toDayNum(d)), d);
  }
  assert.equal(addDays('2026-10-03', 2), '2026-10-05');
  assert.equal(toDayNum('2026-12-01') - toDayNum('2026-11-01'), 30);
  assert.ok(isValidDate('2028-02-29'));
  assert.ok(!isValidDate('2027-02-29'));
});

test('today is computed in Melbourne time, not device time', () => {
  // 00:30 Dec 1 in Melbourne (AEDT, UTC+11) is still Nov 30 in Brisbane (UTC+10)
  const now = new Date('2026-11-30T13:30:00Z');
  assert.equal(todayIn('Australia/Melbourne', now), '2026-12-01');
  assert.equal(todayIn('Australia/Brisbane', now), '2026-11-30');
});

test('Rule A single period: 50% is inclusive, needs at least 4 visits', () => {
  assert.ok(meetsRule(4, 8, S.ruleA));
  assert.ok(!meetsRule(4, 9, S.ruleA));
  assert.ok(!meetsRule(3, 3, S.ruleA)); // 100% but only 3 visits
  assert.ok(meetsRule(1, 1, S.ruleB));
  assert.ok(!meetsRule(3, 4, S.ruleB));
});

test('headroom formula', () => {
  assert.equal(headroom(4, 10, S.ruleA), 1);  // 5/11 ok, 6/12 = 50% hits
  assert.equal(headroom(5, 12, S.ruleA), 1);
  assert.equal(headroom(0, 0, S.ruleA), 3);   // 3 visits alone is still < 4
  assert.equal(headroom(2, 6, S.ruleA), 1);
  assert.equal(headroom(3, 7, S.ruleA), 0);   // 4/8 = 50% hits
  assert.equal(headroom(4, 8, S.ruleA), -1);  // already met
  // brute-force check against the definition
  for (let N = 0; N <= 30; N++) for (let n = 0; n <= N; n++) {
    if (meetsRule(n, N, S.ruleA)) continue;
    let k = 0;
    while (!meetsRule(n + k + 1, N + k + 1, S.ruleA)) k++;
    assert.equal(headroom(n, N, S.ruleA), k, `n=${n} N=${N}`);
  }
});

test('Rule A triggers only when two consecutive periods are met', () => {
  const t = '2027-03-01';
  const p1End = addDays(t, -30);
  const visits = [
    ...run(t, 'murrumbeena', 4, 3), ...run(addDays(t, -1), 'caulfield', 3, 3),   // period 0: 4/7
    ...run(p1End, 'murrumbeena', 4, 3), ...run(addDays(p1End, -1), 'caulfield', 4, 3), // period 1: 4/8
  ];
  const idx = buildIndex(visits);
  const r = evaluateRule(idx, 'murrumbeena', toDayNum(t), S.ruleA, S);
  assert.deepEqual(r.periods.map((p) => [p.n, p.N, p.met]), [[4, 7, true], [4, 8, true]]);
  assert.ok(r.triggered);

  const safer = [...visits, v(addDays(p1End, -2), 'carnegie')]; // period 1 becomes 4/9
  assert.ok(!evaluateRule(buildIndex(safer), 'murrumbeena', toDayNum(t), S.ruleA, S).triggered);
});

test('Rule B: three consecutive 100% periods; one visit elsewhere breaks it', () => {
  const t = '2027-03-01';
  const visits = [v(t, 'caulfield'), v(addDays(t, -35), 'caulfield'), v(addDays(t, -70), 'caulfield')];
  assert.ok(evaluateRule(buildIndex(visits), 'caulfield', toDayNum(t), S.ruleB, S).triggered);
  const broken = [...visits, v(addDays(t, -40), 'murrumbeena')];
  assert.ok(!evaluateRule(buildIndex(broken), 'caulfield', toDayNum(t), S.ruleB, S).triggered);
  // with a 60-day lookback Rule B is checked over 2 periods (more conservative)
  const s60 = { ...S, maxLookbackDays: 60 };
  const two = [v(t, 'caulfield'), v(addDays(t, -35), 'caulfield')];
  assert.ok(evaluateRule(buildIndex(two), 'caulfield', toDayNum(t), S.ruleB, s60).triggered);
});

test('all clubs count in the denominator, including unknown ones', () => {
  const t = '2027-01-10';
  const visits = [...run(t, 'murrumbeena', 4), v(addDays(t, -5), 'carnegie'), v(addDays(t, -6), 'some-other-af'),
    v(addDays(t, -7), 'caulfield'), v(addDays(t, -8), 'caulfield'), v(addDays(t, -9), 'caulfield')];
  const a = analyze(visits, CLUBS, {}, t);
  assert.equal(a.windows.w30.total, 9);
  assert.equal(a.perClub.murrumbeena.headroom, 0); // 4/9, one more => 5/10
});

test('stress test: stopping can push a club over 50%', () => {
  const t = '2027-02-01';
  // third-club visits are the oldest; Murrumbeena 4, Caulfield 3 more recent
  const visits = [
    ...run(addDays(t, -20), 'third', 3), ...run(t, 'murrumbeena', 4, 2), ...run(addDays(t, -1), 'caulfield', 3, 2),
  ];
  const idx = buildIndex(visits);
  assert.equal(evaluateRule(idx, 'murrumbeena', toDayNum(t), S.ruleA, S).periods[0].met, false); // 4/10
  const st = stressTest(idx, ['murrumbeena', 'caulfield', 'third'], toDayNum(t), S, 30);
  assert.ok(st.singleA.murrumbeena, 'Murrumbeena should cross 50% once the third-club visits roll out');
  assert.equal(st.singleA.murrumbeena.n, 4);
});

test('recommendation balances the two core clubs', () => {
  const t = '2027-02-01';
  const visits = [...run(addDays(t, -1), 'murrumbeena', 3, 4), ...run(addDays(t, -3), 'caulfield', 2, 4)];
  const a = analyze(visits, CLUBS, {}, t);
  assert.equal(a.recommendation.clubId, 'caulfield');
});

test('recommendation never picks a club that would meet Rule A today', () => {
  const t = '2027-02-01';
  // Murrumbeena 4, Caulfield 4, third 2 => going M gives 5/11 (ok), going C gives 5/11
  // add more M so that M is at headroom 0: M 5, C 4, third 2 => M next = 6/12 = 50%
  const visits = [...run(t, 'murrumbeena', 5, 3), ...run(addDays(t, -1), 'caulfield', 4, 3), ...run(addDays(t, -2), 'third', 2, 5)];
  const a = analyze(visits, WITH_THIRD, {}, t);
  assert.equal(a.perClub.murrumbeena.headroom, 0);
  assert.equal(a.recommendation.clubId, 'caulfield');
  assert.equal(a.recommendation.evals.murrumbeena.safe, false);
});

test('falls back to third club, then Home Club', () => {
  const t = '2027-02-01';
  // M 4, C 4 => both at headroom 0 (4/8 each... already met). Use M 3, C 3: going either => 4/7 = 57%
  const visits = [...run(t, 'murrumbeena', 3, 3), ...run(addDays(t, -1), 'caulfield', 3, 3)];
  const withThird = analyze(visits, WITH_THIRD, {}, t);
  assert.equal(withThird.recommendation.clubId, 'third');
  const noThird = analyze(visits, CLUBS, {}, t);
  assert.equal(noThird.recommendation.clubId, 'carnegie');
});

test('candidate check is about its own club only', () => {
  const t = '2027-02-01';
  const visits = [...run(t, 'murrumbeena', 3, 3), ...run(addDays(t, -1), 'caulfield', 3, 3)];
  const e = evaluateCandidate(visits, CLUBS, S, t, 'carnegie', 'carnegie');
  assert.ok(e.safe);
  assert.equal(e.after.murrumbeena, 0); // 3/7 -> one more = 4/8
});

test('risk status: accumulating at the start, then safe', () => {
  const t = '2026-12-05';
  const visits = [v('2026-11-21', 'murrumbeena'), v('2026-11-24', 'caulfield'), v('2026-11-27', 'murrumbeena')];
  const a = analyze(visits, CLUBS, { trackingStart: '2026-11-20' }, t);
  assert.equal(a.risk.level, 'accumulating');
  assert.equal(a.risk.progress.days, 16);
});

test('CSV round-trip and duplicate detection', () => {
  const visits = [{ date: '2026-11-21', time: '07:10', clubId: 'murrumbeena', notes: 'legs, "heavy"', source: 'manual' }];
  const csv = toCSV(visits, CLUBS);
  const back = csvToVisits(csv, CLUBS);
  assert.equal(back.errors.length, 0);
  assert.equal(back.visits[0].clubId, 'murrumbeena');
  assert.equal(back.visits[0].notes, 'legs, "heavy"');
  const named = csvToVisits('date,club\n2026-11-22,Anytime Fitness Caulfield\n2026-11-23,Glen Iris\n', CLUBS);
  assert.equal(named.visits[0].clubId, 'caulfield');
  assert.deepEqual(named.unknownClubs, ['Glen Iris']);
  assert.ok(isDuplicate({ date: 'd', clubId: 'a', time: '07:00' }, { date: 'd', clubId: 'a', time: '07:40' }));
  assert.ok(!isDuplicate({ date: 'd', clubId: 'a', time: '07:00' }, { date: 'd', clubId: 'a', time: '18:00' }));
});

// ---------- one-year simulation ----------
function simulate({ clubs, weekdays, breaks = [], days = 365, start = '2026-11-21' }) {
  const visits = [];
  const counts = {};
  let triggered = null;
  for (let d = 0; d < days; d++) {
    const date = addDays(start, d);
    const dow = new Date(toDayNum(date) * 864e5).getUTCDay();
    const onBreak = breaks.some(([a, b]) => d >= a && d <= b);
    if (!onBreak && weekdays.includes(dow)) {
      const a = analyze(visits, clubs, {}, date);
      visits.push({ date, clubId: a.recommendation.clubId });
      counts[a.recommendation.clubId] = (counts[a.recommendation.clubId] || 0) + 1;
    }
    const check = analyze(visits, clubs, {}, date);
    for (const c of clubs) {
      const r = check.perClub[c.id];
      if (r.ruleA && (r.ruleA.triggered || r.ruleB.triggered) && !triggered) triggered = { date, club: c.id };
    }
  }
  return { counts, triggered, total: visits.length };
}

test('simulation: following the recommendation for a year never triggers (4x/week, 3x/week, with breaks)', () => {
  const scenarios = [
    { name: '4x/week, third club', clubs: WITH_THIRD, weekdays: [1, 3, 5, 6] },
    { name: '3x/week, third club', clubs: WITH_THIRD, weekdays: [1, 3, 5] },
    { name: '4x/week, no third club', clubs: CLUBS, weekdays: [1, 3, 5, 6] },
    { name: '4x/week with 2 breaks', clubs: WITH_THIRD, weekdays: [1, 2, 4, 6], breaks: [[60, 80], [200, 215]] },
    { name: '2x/week', clubs: WITH_THIRD, weekdays: [2, 6] },
  ];
  for (const sc of scenarios) {
    const r = simulate(sc);
    const share = Object.fromEntries(Object.entries(r.counts).map(([k, n]) => [k, `${n} (${Math.round((n / r.total) * 100)}%)`]));
    console.log(`  ${sc.name}:`, JSON.stringify(share), r.triggered ? `TRIGGERED ${JSON.stringify(r.triggered)}` : 'no trigger');
    assert.equal(r.triggered, null, sc.name);
  }
});
