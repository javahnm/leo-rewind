// ==MIND== Leo's mind: learns his routine from his memory every time a page loads.
// Shared by the forecast card and the brain page (inlined by build_page.py).
//
// Memory = every trip out (start, end) and every one-tap tag (meals etc.), from two places:
//   F.memory    the corrected history published with forecast.json (your notes applied)
//   board       the scanner's own memory message on the live channel, sent after every
//               out/home change, so a trip that ended five minutes ago is already learned
// plus today's live status. Nothing is stored here: it is re-learned from scratch on each load.
//
// The model: his day is a run of chapters (morning trip, lunch visit, afternoon trip, evening,
// evening stroll). To answer "how much longer will this chapter last?", it looks at every past
// chapter of the same kind that had already lasted this long, weights recent days more (each
// day counts half as much every HALF_LIFE days), and reads off the middle (median) and the
// "almost certainly by" (85%) answers. A referee re-tests this against the older hazard model on
// the last two weeks, chapter by chapter, and uses whichever predicted better.
const HALF_LIFE = 10, DAY = 86400, MIND = {};  // MIND: the referee's verdict, cached per memory size
const TZF = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/London', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
const ukAt = ts => { const p = Object.fromEntries(TZF.formatToParts(new Date(ts * 1000)).map(x => [x.type, x.value]));
  return {date:`${p.year}-${p.month}-${p.day}`, h:+p.hour + (+p.minute) / 60}; };
const midnightAfter = ts => { const u = ukAt(ts); return ts + Math.round((24 - u.h) * 3600); };
const dayIndex = date => Math.floor(Date.parse(date + 'T12:00:00Z') / 864e5);

function parseBoardMem(m) {
  if (!m || m.v !== 2 || m.k !== 'mem' || typeof m.t0 !== 'number') return null;
  const base = m.b || 16, n = s => parseInt(s, base) * 60 + m.t0, trips = [], tags = [];
  for (const p of (m.tr || '').split(' ').filter(Boolean)) { const [a, b] = p.split(','); if (a && b) trips.push([n(a), n(b)]); }
  for (const p of (m.tg || '').split(' ').filter(Boolean)) { const k = p.match(/^([0-9a-f]+?)([A-Z][a-z]?)$/); if (k) tags.push([n(k[1]), k[2]]); }
  return {trips, tags, ts: m.ts / 1000};
}

// One memory: published history first, then anything newer from the board, then today's live status.
function mergeMemory(F, board, liveHist) {
  const pub = F && F.memory ? F.memory : {trips: [], tags: []};
  const trips = pub.trips.map(x => [x[0], x[1]]), tags = pub.tags.map(x => [x[0], x[1]]);
  const lastEnd = trips.length ? trips[trips.length - 1][1] : 0, lastTag = tags.length ? tags[tags.length - 1][0] : 0;
  if (board) {
    board.trips.forEach(t => { if (t[0] > lastEnd + 60) trips.push(t); });
    board.tags.forEach(t => { if (t[0] > lastTag + 30) tags.push(t); });
  }
  // the live channel's own history (last ~12 h) fills any gap before the board's memory arrives
  let end = trips.length ? trips[trips.length - 1][1] : 0;
  (liveHist || []).forEach(t => { if (t[0] > end + 60) { trips.push(t); end = t[1]; } });
  trips.sort((a, b) => a[0] - b[0]);
  return {trips, tags: tags.sort((a, b) => a[0] - b[0])};
}

// Clean the live status history before anyone uses it.
// After a restart the board says "home, since unknown" by default (it has forgotten). Unless it can
// actually hear him, keep the last known state instead. And while he's out, a later "out" (e.g. your
// "He's outside" tag after a restart) doesn't move the time he left.
function cleanLive(msgs) {
  const out = []; let cur = null;
  for (const m0 of msgs) { const m = {...m0};
    if (!(m.since > 0)) {
      const hears = m.heard_ago_s >= 0 && m.heard_ago_s < 600;
      if (cur && cur.away !== m.away && !(m.away === false && hears)) { out.push({...m, away: cur.away, since: cur.since, assumed: true}); continue; }
      if (cur && cur.away === m.away) m.since = cur.since;
    } else if (cur && cur.away && m.away && m.since > cur.since) m.since = cur.since;
    out.push(m); cur = {away: m.away, since: m.since > 0 ? m.since : m.ts};
  }
  return out;
}

// Completed out-spells from live status messages (each has away + since): out at since, home at the next home since.
function tripsFromLive(msgs) {
  const out = []; let o = null;
  for (const m of msgs) { if (!(m.since > 0)) continue;
    if (m.away && o == null) o = m.since / 1000;
    else if (!m.away && o != null) { if (m.since / 1000 > o) out.push([o, m.since / 1000]); o = null; } }
  return out;
}

function lunchDoneBy(trips, ts) {
  const u = ukAt(ts);
  return trips.some(t => t[1] < ts && ukAt(t[1]).date === u.date && ukAt(t[1]).h >= 11 && ukAt(t[1]).h < 16);
}
function stageOf(out, startTs, trips) {
  const h = ukAt(startTs).h;
  if (out) return h >= 17 ? 'stroll' : lunchDoneBy(trips, startTs) ? 'afternoon' : 'morning';
  return h < 11 ? 'morningVisit' : h < 16 ? 'lunchVisit' : 'evening';
}
const STAGE_NAME = {morning:'morning trip', afternoon:'afternoon trip', stroll:'evening stroll', morningVisit:'morning visit', lunchVisit:'lunch visit', evening:'evening at home'};

// every chapter in memory: trips (out) and the gaps between them (home; "stays in" if it reaches midnight)
// What his day had looked like up to a moment: when he came in for lunch (if he had), how long he'd
// been out so far, and how many trips. Days that went the same way so far tend to carry on the same way:
// a later lunch means a later evening; an early evening homecoming means another trip out (backtested).
function dayContext(trips, ts) {
  const u = ukAt(ts), d0 = ts - u.h * 3600;
  let lunch = null, outMin = 0, n = 0;
  for (const t of trips) { if (t[1] <= d0 || t[0] >= ts) continue;
    outMin += (Math.min(t[1], ts) - Math.max(t[0], d0)) / 60; if (t[0] >= d0) n++;
    if (t[1] <= ts && lunch == null) { const h = ukAt(t[1]).h; if (h >= 11 && h < 16) lunch = h; } }
  return {lunch, outMin, n};
}
const CTX_SCALE = {lunch: 1.25, outMin: 150, n: 1.5};
function ctxDist(a, b) {
  const dl = a.lunch == null && b.lunch == null ? 0 : a.lunch == null || b.lunch == null ? 1.6 : (a.lunch - b.lunch) / CTX_SCALE.lunch;
  return dl * dl + ((a.outMin - b.outMin) / CTX_SCALE.outMin) ** 2 + ((a.n - b.n) / CTX_SCALE.n) ** 2;
}

function chaptersOf(trips) {
  const ch = [];
  trips.forEach((t, i) => {
    ch.push({out: true, start: t[0], dur: (t[1] - t[0]) / 60, stage: stageOf(true, t[0], trips), date: ukAt(t[0]).date, ctx: dayContext(trips, t[0])});
    if (i + 1 < trips.length) {
      const mid = midnightAfter(t[1]), end = Math.min(trips[i + 1][0], mid);
      ch.push({out: false, start: t[1], dur: (end - t[1]) / 60, staysIn: trips[i + 1][0] >= mid, stage: stageOf(false, t[1], trips), date: ukAt(t[1]).date, ctx: dayContext(trips, t[1])});
    }
  });
  return ch;
}

function wQuant(vals, w, q) { const o = vals.map((v, i) => [v, w[i]]).sort((a, b) => a[0] - b[0]); const tot = o.reduce((s, x) => s + x[1], 0);
  let c = 0; for (const [v, ww] of o) { c += ww; if (c / tot >= q) return v; } return o.length ? o[o.length - 1][0] : null; }

// "how much longer?" by the chapters method. cap = minutes to midnight for home chapters.
function stagesRemaining(chs, out, stage, elapsed, refDate, cap, beforeDate) {
  const ref = dayIndex(refDate), pool0 = chs.filter(c => (!beforeDate || c.date < beforeDate) && c.out === out && c.dur > elapsed);
  let pool = pool0.filter(c => c.stage === stage), W = x => Math.pow(.5, Math.max(0, ref - dayIndex(x.date)) / HALF_LIFE);
  if (pool.reduce((s, c) => s + W(c), 0) < 2.5) pool = pool0;
  if (!pool.length) return null;
  const rem = pool.map(c => Math.min(c.dur - elapsed, out ? 18 * 60 : cap)), w = pool.map(W);
  return {med: wQuant(rem, w, .5), hi: wQuant(rem, w, .85), n: pool.length, stage};
}

// Weighted quantile with interpolation, so answers come out to the minute, not in steps.
function wQuantI(vals, w, q) { const o = vals.map((v, i) => [v, w[i]]).sort((a, b) => a[0] - b[0]); const tot = o.reduce((s, x) => s + x[1], 0);
  if (!o.length || !tot) return null; let c = 0, pv = o[0][0], pc = 0;
  for (const [v, ww] of o) { const nc = c + ww; if (nc / tot >= q) { const f = ww ? (q * tot - c) / ww : 0; return pc === 0 && c === 0 ? v : pv + (v - pv) * Math.max(0, Math.min(1, f)); } pv = v; pc = c = nc; }
  return o[o.length - 1][0]; }

// "how much longer?" v2: chapters that were still going at this point AND at this time of day.
// Leo tends to come home at similar clock times (around 3:45pm, 7pm, 8pm), not after similar durations, so each
// past chapter counts more the closer its clock time at the same elapsed point was to now (Gaussian, CLOCK_SIGMA h).
// Also returns how sure it is: the share of similar past chapters that ended within 30 min of the answer.
const CLOCK_SIGMA = 1.5, STAGE_W = .35;
function clockRemaining(chs, out, stage, elapsed, nowH, refDate, cap, beforeDate, opt) {
  const sig = (opt && opt.sigma) ?? CLOCK_SIGMA, sw = (opt && opt.stageW) ?? STAGE_W, ref = dayIndex(refDate);
  const pool = chs.filter(c => (!beforeDate || c.date < beforeDate) && c.out === out && c.dur > elapsed);
  if (!pool.length) return null;
  const w = pool.map(c => { const at = ukAt(c.start).h + elapsed / 60, d = Math.abs(((at - nowH) + 36) % 24 - 12);
    const k = (opt && opt.ctx && c.ctx && opt.ctxW) ? Math.exp(-.5 * opt.ctxW * ctxDist(c.ctx, opt.ctx)) : 1;
    return Math.pow(.5, Math.max(0, ref - dayIndex(c.date)) / HALF_LIFE) * (c.stage === stage ? 1 : sw) * (sig ? Math.exp(-.5 * (d / sig) ** 2) : 1) * k; });
  const tot = w.reduce((a, b) => a + b, 0); if (tot < 1e-6) return null;
  const lim = out ? 18 * 60 : cap, rem = pool.map(c => Math.min(c.dur - elapsed, lim));
  const med = wQuantI(rem, w, .5), hi = wQuantI(rem, w, .9);  // .9: held ~85% of the time in the backtest (small samples run narrow)
  const ctr = (opt && opt.center != null) ? opt.center : med;
  const p30 = rem.reduce((s, r, i) => s + (Math.abs(r - ctr) <= 30 ? w[i] : 0), 0) / tot;
  const pStay = out ? 0 : rem.reduce((s, r, i) => s + (r >= cap - 1 ? w[i] : 0), 0) / tot;
  return {med, hi, p30, pStay, n: pool.length, eff: tot * tot / w.reduce((a, b) => a + b * b, 0), stage};
}

// ---------------------------------------------------------------- the clock model, retrained here every day
// Engine search (analysis/engine_search.py, rolling origin 24 Nov - 9 Dec) picked: logistic hazards on
// time of day + how his day has gone so far (lunch visit yet, hours out, trips), recent days weighted
// (half-life 7 days), refitted every day. It's fitted right here in the page from his memory, once a day,
// so it keeps learning without the Mac. (Weather and boosted trees overfit, so they're out.)
let LR_HALF_LIFE = 7, LR_C = .5, LR_FEATS = 'lunch';  // fair test 2-9 Dec vs the 1 Dec model: log 4.61 -> 4.46, CRPS 84 -> 73 min
function slotsFrom(trips, untilTs) {
  // 15-min slots from the first remembered day to untilTs: state, next state, time of day, day so far
  if (!trips.length) return [];
  const first = trips[0][0], d0 = first - ukAt(first).h * 3600, out = [];
  let ti = 0;
  for (let t = Math.ceil(d0 / 900) * 900; t + 900 <= untilTs; t += 900) {
    while (ti < trips.length && trips[ti][1] <= t) ti++;
    const isOut = ti < trips.length && trips[ti][0] <= t, nxtOut = trips.some(x => x[0] <= t + 900 && x[1] > t + 900);
    const u = ukAt(t);
    // overnight hours stay in: some homecomings happen after midnight, and the model needs to see them
    const c = dayContext(trips, t);
    out.push({t, out: isOut, flip: isOut !== nxtOut, h: u.h, date: u.date, lunch: c.lunch == null ? 0 : 1, outh: c.outMin / 60, ntr: c.n});
  }
  return out;
}
function xOf(h, lunch, outh, ntr) { const a = h * 2 * Math.PI / 24, base = [Math.cos(a), Math.sin(a), Math.cos(2 * a), Math.sin(2 * a)];
  return LR_FEATS === 'time' ? base : LR_FEATS === 'lunch' ? base.concat([lunch]) : base.concat([lunch, outh, ntr]); }
function fitLogistic(X, y, w) {
  // L2 logistic regression by Newton steps on standardised features (as sklearn, C = LR_C)
  const n = X.length, k = X[0].length, mean = Array(k).fill(0), sc = Array(k).fill(0), W = w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) mean[j] += w[i] * X[i][j] / W;
  for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) sc[j] += w[i] * (X[i][j] - mean[j]) ** 2 / W;
  for (let j = 0; j < k; j++) sc[j] = Math.sqrt(sc[j]) || 1;
  const Z = X.map(r => [1, ...r.map((v, j) => (v - mean[j]) / sc[j])]), b = Array(k + 1).fill(0);
  for (let it = 0; it < 25; it++) {
    const g = Array(k + 1).fill(0), Hm = Array.from({length: k + 1}, () => Array(k + 1).fill(0));
    for (let i = 0; i < n; i++) { let z = 0; for (let j = 0; j <= k; j++) z += b[j] * Z[i][j];
      const p = 1 / (1 + Math.exp(-z)), r = w[i] * (p - y[i]), v = w[i] * p * (1 - p);
      for (let j = 0; j <= k; j++) { g[j] += r * Z[i][j]; for (let l = 0; l <= k; l++) Hm[j][l] += v * Z[i][j] * Z[i][l]; } }
    for (let j = 1; j <= k; j++) { g[j] += b[j] / LR_C; Hm[j][j] += 1 / LR_C; }
    const A = Hm.map((r, i) => [...r, g[i]]);              // solve H d = g (Gauss-Jordan)
    for (let c = 0; c <= k; c++) { let piv = c; for (let r = c + 1; r <= k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      [A[c], A[piv]] = [A[piv], A[c]]; const d = A[c][c] || 1e-9; for (let l = c; l <= k + 1; l++) A[c][l] /= d;
      for (let r = 0; r <= k; r++) if (r !== c) { const f = A[r][c]; for (let l = c; l <= k + 1; l++) A[r][l] -= f * A[c][l]; } }
    let step = 0; for (let j = 0; j <= k; j++) { b[j] -= A[j][k + 1]; step = Math.max(step, Math.abs(A[j][k + 1])); }
    if (step < 1e-6) break;
  }
  return {mean, sc, b};
}
function clockModels(trips, todayDate) {
  // refitted once per day, on everything remembered before today
  const dd = Date.parse(todayDate + 'T12:00:00Z') / 1000, cut = dd - ukAt(dd).h * 3600;
  const key = todayDate + '|' + trips.filter(x => x[1] <= cut).length; MIND.lrc = MIND.lrc || {};
  if (MIND.lrc[key] !== undefined) return MIND.lrc[key];
  const d0 = Date.parse(todayDate + 'T12:00:00Z') / 1000, start = d0 - ukAt(d0).h * 3600;
  const S = slotsFrom(trips.filter(x => x[1] <= start), start), ref = dayIndex(todayDate), M = {};
  for (const st of [false, true]) {
    const R = S.filter(r => r.out === st); if (R.length < 60 || R.every(r => !r.flip) || R.every(r => r.flip)) { M[st ? 'return' : 'leave'] = null; continue; }
    M[st ? 'return' : 'leave'] = fitLogistic(R.map(r => xOf(r.h, r.lunch, r.outh, r.ntr)), R.map(r => r.flip ? 1 : 0), R.map(r => LR_HALF_LIFE ? Math.pow(.5, (ref - dayIndex(r.date)) / LR_HALF_LIFE) : 1));
  }
  return MIND.lrc[key] = M;
}
function ctxAt(trips, ts, state) { const T = state && state.out && state.since ? trips.concat([[state.since, ts]]) : trips, c = dayContext(T, ts); return {lunch: c.lunch == null ? 0 : 1, outh: c.outMin / 60, ntr: c.n}; }
function lrP(m, x) { let z = m.b[0]; for (let j = 0; j < x.length; j++) z += m.b[j + 1] * (x[j] - m.mean[j]) / m.sc[j]; return 1 / (1 + Math.exp(-z)); }

// "how much longer?" by the older hazard model (time-of-day logistic hazards in forecast.json), worked out exactly
function hazardRemaining(F, out, startH, elapsed, date, sunsetH, cap, lr, ctx) {
  const Mo = F && F.model, mdl = lr && (out ? lr.return : lr.leave); if (!Mo && !mdl) return null;
  const we = [0, 6].includes(new Date(date + 'T12:00:00Z').getUTCDay()) ? 1 : 0;
  let surv = 1, d = elapsed; const S = [[0, 1]];
  const now = startH + elapsed / 60;
  for (let k = 0; k < 72; k++) { const s = now + k * .25; if (!out && s >= 24) break;
    const tt = s * 2 * Math.PI / 24, x = {c1: Math.cos(tt), s1: Math.sin(tt), c2: Math.cos(2 * tt), s2: Math.sin(2 * tt), weekend: we, sunset: sunsetH - s, dur: Math.log1p(d)};
    surv *= 1 - (mdl ? lrP(mdl, xOf(s % 24, ctx.lunch, ctx.outh, ctx.ntr)) : hazP(out ? Mo.return : Mo.leave, x)); d += 15; S.push([(k + 1) * 15, surv]); }
  const lim = out ? 18 * 60 : cap;
  const at = q => { for (let i = 1; i < S.length; i++) if (S[i][1] <= q) { const [m0, s0] = S[i - 1], [m1, s1] = S[i]; return m0 + (m1 - m0) * (s0 - q) / Math.max(1e-9, s0 - s1); } return lim; };
  const sv = m => { if (m <= 0) return 1; for (let i = 1; i < S.length; i++) if (S[i][0] >= m) { const [m0, s0] = S[i - 1], [m1, s1] = S[i]; return s0 + (s1 - s0) * (m - m0) / (m1 - m0); } return S[S.length - 1][1]; };
  const med = at(.5), hi = at(.15);
  return {med, hi, p30: sv(med - 30) - sv(med + 30), pStay: out ? 0 : S[S.length - 1][1]};
}

// the referee: on the last 14 days, which of the three methods called each kind of chapter best?
// (each past chapter is predicted using only the days before it). Also: who's best at "stays in or goes out?"
const METHODS3 = ['clock', 'duration', 'hazard'];
function remainingBy(method, F, chs, out, stage, el, nowH, date, cap, sunsetH, startH, before, extra) {
  if (method === 'clock') return clockRemaining(chs, out, stage, el, nowH, date, cap, before, {sigma: 2});
  if (method === 'duration') return stagesRemaining(chs, out, stage, el, date, cap, before);
  return hazardRemaining(F, out, startH, el, date, sunsetH, cap, extra && extra.lr, extra && extra.ctx);
}
function referee(chs, F, sunsetH, todayDate) {
  const score = {}, stay = {};
  const recent = chs.filter(c => dayIndex(todayDate) - dayIndex(c.date) <= 14 && c.date < todayDate);
  for (const c of recent) {
    const cap0 = c.out ? 18 * 60 : (midnightAfter(c.start) - c.start) / 60, sH = ukAt(c.start).h;
    for (const el of [0, 30, 60, 120, 240]) { if (el >= c.dur) break;
      const truth = Math.min(c.dur - el, 360), s = score[c.stage] || (score[c.stage] = {clock: [], duration: [], hazard: []});
      const R = METHODS3.map(m => remainingBy(m, F, chs, c.out, c.stage, el, sH + el / 60, c.date, cap0 - el, sunsetH, sH, c.date));
      if (R.every(Boolean)) {
        METHODS3.forEach((m, i) => s[m].push(Math.abs(Math.min(R[i].med, 360) - truth)));
        if (!c.out && sH + el / 60 >= 16) { const st = stay[c.stage] || (stay[c.stage] = {clock: [], duration: [], hazard: []});
          METHODS3.forEach((m, i) => st[m].push(((R[i].pStay ?? (R[i].med >= cap0 - el - 1 ? 1 : 0)) >= .5) === !!c.staysIn ? 1 : 0)); }
      } }
  }
  const m = x => x.reduce((p, q) => p + q, 0) / x.length, pick = {};
  for (const k in score) { const s = score[k], n = s.clock.length;
    const best = n < 5 ? (k === 'lunchVisit' || k === 'morningVisit' || k === 'evening' ? 'duration' : 'clock') : METHODS3.reduce((a, b) => m(s[a]) <= m(s[b]) ? a : b);
    pick[k] = {use: best, n, err: Object.fromEntries(METHODS3.map(x => [x, n ? Math.round(m(s[x])) : null]))}; }
  for (const k in stay) { const s = stay[k], n = s.clock.length;
    (pick[k] || (pick[k] = {})).stayUse = n < 5 ? 'hazard' : METHODS3.reduce((a, b) => m(s[a]) >= m(s[b]) ? a : b);
    pick[k].stayRight = n ? Math.round(100 * m(s[pick[k].stayUse])) : null; }
  return pick;
}

// eat & run: after a daytime meal tag, minutes until he next went out
function eatAndGo(mem) {
  const v = [];
  for (const [ts, code] of mem.tags) { if (!/^F[lsb]$/.test(code)) continue; const h = ukAt(ts).h; if (h < 10 || h >= 17) continue;
    const nx = mem.trips.find(t => t[0] >= ts - 120); if (nx && nx[0] - ts < 3 * 3600) v.push(Math.max(0, (nx[0] - ts) / 60)); }
  if (v.length < 3) return null;
  v.sort((a, b) => a - b); return {med: v[Math.floor(v.length / 2)], n: v.length};
}

// habits from the last 7 days: lunch visits, first exit, evening (dinner) homecoming, bedtime
function habitsOf(trips, todayDate) {
  const days = []; for (let i = 1; i <= 7; i++) days.push(new Date(Date.parse(todayDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10));
  const by = d => trips.filter(t => ukAt(t[0]).date === d || ukAt(t[1]).date === d);
  let lunch = [], exits = [], dinners = [];
  days.forEach(d => { const T = by(d);
    const l = T.find(t => ukAt(t[1]).date === d && ukAt(t[1]).h >= 11 && ukAt(t[1]).h < 16); if (l) lunch.push(ukAt(l[1]).h);
    const e = T.find(t => ukAt(t[0]).date === d && ukAt(t[0]).h >= 5); if (e) exits.push(ukAt(e[0]).h);
    const ev = T.filter(t => ukAt(t[1]).date === d && ukAt(t[1]).h >= 16.5);
    for (const t of ev) { const nx = trips.find(x => x[0] > t[1]); if (!nx || nx[0] - t[1] >= 1200) { dinners.push(ukAt(t[1]).h); break; } } });
  const med = a => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null;
  return {lunch: med(lunch), lunchDays: lunch.length, exit: med(exits), dinner: med(dinners), dinnerDays: dinners.length, of: days.length};
}

// Everything the pages need for "now" (or any past moment, for the report card): state, chapter, prediction.
// A meal tag tapped while he's out (or later) belongs to his most recent time at home: move it there,
// a few minutes after he came in (he usually eats soon after arriving). Other tags stay where they are.
function placeMeals(mem, state, nowTs) {
  const T = mem.trips.slice(); if (state && state.out && state.since) T.push([state.since, nowTs + 1]);
  T.sort((a, b) => a[0] - b[0]);
  const placed = [];
  const tags = mem.tags.map(([ts, code]) => {
    if (!/^F|^N$/.test(code)) return [ts, code];
    const i = T.findIndex(t => t[0] <= ts && ts < t[1]);          // tapped during a trip?
    if (i < 0) return [ts, code];
    const homeFrom = i > 0 ? T[i - 1][1] : null, homeTo = T[i][0];
    if (homeFrom == null || homeTo - homeFrom < 120) return [ts, code];
    const at = homeFrom + Math.min(600, (homeTo - homeFrom) / 2);
    placed.push({code, tapped: ts, at, from: homeFrom, to: homeTo});
    return [at, code];
  }).sort((a, b) => a[0] - b[0]);
  return {mem: {trips: mem.trips, tags}, placed};
}
function think(F, mem0, nowTs, state, sunsetH) {
  const PM = placeMeals(mem0, state, nowTs), mem = PM.mem;
  // state: {out, since(ts)} from the live channel; mem: merged memory (trips completed before now)
  const u = ukAt(nowTs), trips = mem.trips.filter(t => t[1] <= nowTs);
  const chs = chaptersOf(trips);
  const sinceTs = state.since || nowTs, elapsed = Math.max(0, (nowTs - sinceTs) / 60);
  const stage = stageOf(state.out, sinceTs, trips.concat(state.out ? [] : []));
  const cap = (midnightAfter(nowTs) - nowTs) / 60;
  const ref = MIND.ref && MIND.refKey === trips.length ? MIND.ref : (MIND.refKey = trips.length, MIND.ref = referee(chs, F, sunsetH, u.date));
  // Which method answers what was fixed by the 14-day backtest (analysis/mind_backtest.js, 18 Nov - 1 Dec):
  // out -> time-of-day model (29% within 30 min vs 19% before); home -> hazard (39% within 30 vs 30%); stays in tonight? -> hazard (72% vs 64%).
  // The referee's live scores are still worked out and shown, but with 2 weeks of data they pick worse than this.
  const pk = {use: state.out ? 'clock' : 'hazard', stayUse: 'hazard'}, use = pk.use;
  const LR = clockModels(trips, u.date), CTX = ctxAt(trips, nowTs, state);
  const all = Object.fromEntries(METHODS3.map(m => [m, remainingBy(m, F, chs, state.out, stage, elapsed, u.h, u.date, cap, sunsetH, ukAt(sinceTs).h, null, {lr: LR, ctx: CTX})]));
  const r = all[use] || all.clock || all.duration || all.hazard;
  // stays in tonight? from whichever method has been right most often about that
  const sr = all[pk.stayUse || 'hazard'] || r, pStayRaw = state.out ? 0 : (sr ? (sr.pStay ?? (sr.med >= cap - 1 ? 1 : 0)) : 0);
  // how sure: the share of similar past chapters that ended within 30 min of the answer, shrunk for small samples
  // (backtested 18 Nov - 1 Dec on every 15-min moment: says 35% on average, right 35% of the time)
  const cp = r ? clockRemaining(chs, state.out, stage, elapsed, u.h, u.date, cap, null, {sigma: 2, center: r.med}) : null;
  const cal = selfCheck(F, mem, u.date, sunsetH);
  const cv = leocast(F, chs, state.out, stage, elapsed, u.h, u.date, cap, sunsetH, ukAt(sinceTs).h, {...LEOCAST, lr: LR, ctx: CTX});
  const LC = cv ? (() => { const raw = readCurve(cv, null, u.h, state.out, 60), hc = readCurve(cv, cal.pit, u.h, state.out, 60);
    let hi = null; for (let i = 0; i < hc.cdf.length; i++) if (hc.cdf[i] >= .9) { hi = u.h + i * BIN / 60; break; }
    return {win: {...raw.win, p: winHonest(raw.win.p)}, alt: hc.alt, by: hc.by, hi, stayCurve: hc.pStay}; })() : null;
  const sure = cp ? cal.sure(shrinkP(cp)) : null;
  const hab = habitsOf(mem.trips.filter(t => t[1] <= nowTs), u.date);
  const meals = mem.tags.filter(t => /^F/.test(t[1]) && t[0] <= nowTs && t[0] > nowTs - 14 * 3600 && ukAt(t[0]).date === u.date);
  const todayTags = mem.tags.filter(t => t[0] <= nowTs && ukAt(t[0]).date === u.date);
  const today = trips.filter(t => ukAt(t[1]).date === u.date), pStay = state.out ? 0 : selfCheck(F, mem, u.date, sunsetH).stay(pStayRaw);
  // he's had his evening at home today if he came in after 4:30pm and stayed 20+ min (or you tagged dinner)
  const eveHome = trips.some((t, i) => ukAt(t[1]).date === u.date && ukAt(t[1]).h >= 16.5 && ((trips[i + 1] ? trips[i + 1][0] : (state.out ? sinceTs : nowTs)) - t[1]) >= 1200);
  const dinnerHomeToday = (!state.out && ukAt(sinceTs).h >= 16.5) || eveHome || meals.some(m => m[1] === 'Fd');
  return {u, h: u.h, out: state.out, since: sinceTs, sinceH: ukAt(sinceTs).h, elapsed, stage, method: use, ref,
    med: r ? r.med : null, hi: r ? r.hi : null, staysIn: !state.out && pStay >= .5, pStay, sure: LC ? LC.win.p : sure, cap, check: selfCheck(F, mem, u.date, sunsetH), todayTags, placed: PM.placed.filter(p => nowTs - p.tapped < 12 * 3600),
    at: LC ? (LC.win.from + LC.win.to) / 2 : r ? u.h + r.med / 60 : null, atHi: LC && LC.hi != null ? LC.hi : r ? u.h + r.hi / 60 : null,
    win: LC && LC.win, alt: LC && LC.alt, by: LC && LC.by, cv, cal, readyAt: LC ? Math.max(u.h, LC.win.from - 10 / 60) : r ? u.h + r.med / 60 - 10 / 60 : null,
    hab, eatGo: eatAndGo(mem), lastMeal: meals.length ? meals[meals.length - 1] : null, lunchDone: lunchDoneBy(trips, nowTs) || (!state.out && stage === 'lunchVisit'),
    tripsToday: today.length, dinnerHomeToday, chapters: chs};
}

// ---------------------------------------------------------------- LeoCast: a full forecast curve
// Instead of one time, predict the probability that his next move lands in each 5-minute slot ahead
// (out: up to 18 h; home: until midnight, plus "stays in"). Two members, blended:
//   analog: past chapters like this one (same part of his day, similar clock time, recent days more,
//           and only ones that had already lasted this long), each spread with a small time kernel
//   hazard: the clock-time logistic hazards from forecast.json
// Then an honesty map (PIT recalibration, Kuleshov et al. 2018) learned from the self-check makes every
// number read off the curve calibrated: the most likely hour, a second possibility, "home by" times.
const BIN = 5;
// chosen by analysis/leocast_backtest.js (log score + CRPS, rolling origin, 18 Nov - 1 Dec): 25% analog, 75% hazard
const LEOCAST = {alpha: .25, sigma: 1.5};
// "X% in this hour" was honest up to ~60% as it comes; above that it came true only ~60% of the time
const winHonest = p => p <= .6 ? p : .6 + (p - .6) * .15;
function analogCurve(chs, out, stage, el, nowH, date, nb, sig) {
  const ref = dayIndex(date), p = new Float64Array(nb + 1);
  const pool = chs.filter(c => c.out === out && c.dur > el); let tot = 0;
  for (const c of pool) {
    const at = ukAt(c.start).h + el / 60, d = Math.abs(((at - nowH) + 36) % 24 - 12);
    const w = Math.pow(.5, Math.max(0, ref - dayIndex(c.date)) / HALF_LIFE) * (c.stage === stage ? 1 : STAGE_W) * Math.exp(-.5 * (d / sig) ** 2);
    if (w < 1e-6) continue; tot += w;
    const rem = c.dur - el;
    if (!out && c.staysIn && rem >= nb * BIN - 1) { p[nb] += w; continue; }
    if (rem >= nb * BIN) { p[nb] += w; continue; }
    const bw = Math.max(10, .12 * rem), lo = Math.max(0, Math.floor((rem - 3 * bw) / BIN)), hi = Math.min(nb - 1, Math.ceil((rem + 3 * bw) / BIN));
    let z = 0; const k = []; for (let i = lo; i <= hi; i++) { const v = Math.exp(-.5 * (((i + .5) * BIN - rem) / bw) ** 2); k.push(v); z += v; }
    for (let i = lo; i <= hi; i++) p[i] += w * k[i - lo] / z;
  }
  if (tot < 1e-9) return null;
  for (let i = 0; i <= nb; i++) p[i] /= tot;
  return p;
}
function hazardCurve(F, out, startH, el, date, sunsetH, nb, lr, ctx) {
  const Mo = F && F.model, mdl = lr && (out ? lr.return : lr.leave); if (!Mo && !mdl) return null;
  const we = [0, 6].includes(new Date(date + 'T12:00:00Z').getUTCDay()) ? 1 : 0, p = new Float64Array(nb + 1), now = startH + el / 60;
  let surv = 1, d = el;
  for (let i = 0; i < nb; i += 3) { const s = now + i * BIN / 60, tt = s * 2 * Math.PI / 24;
    const x = {c1: Math.cos(tt), s1: Math.sin(tt), c2: Math.cos(2 * tt), s2: Math.sin(2 * tt), weekend: we, sunset: sunsetH - s, dur: Math.log1p(d)};
    const q = mdl ? lrP(mdl, xOf(s % 24, ctx.lunch, ctx.outh, ctx.ntr)) : hazP(out ? Mo.return : Mo.leave, x), m = surv * q; surv -= m; d += 15;
    for (let j = 0; j < 3 && i + j < nb; j++) p[i + j] = m / 3; }
  p[nb] = Math.max(0, surv); return p;
}
function leocast(F, chs, out, stage, el, nowH, date, cap, sunsetH, startH, opt) {
  const nb = Math.max(1, Math.floor((out ? 18 * 60 : cap) / BIN)), a = (opt && opt.alpha) ?? .5, sig = (opt && opt.sigma) ?? 2;
  const A = analogCurve(chs, out, stage, el, nowH, date, nb, sig), H = hazardCurve(F, out, startH, el, date, sunsetH, nb, opt && opt.lr, opt && opt.ctx);
  if (!A && !H) return null;
  const p = new Float64Array(nb + 1); for (let i = 0; i <= nb; i++) p[i] = A && H ? a * A[i] + (1 - a) * H[i] : (A || H)[i];
  return {p, nb};
}
// CDF on the grid (cdf[i] = P(move within the first i slots)); cal = honesty map applied to it
function curveCdf(p, nb, cal) { const c = new Float64Array(nb + 2); for (let i = 0; i <= nb; i++) c[i + 1] = c[i] + p[i]; if (cal) for (let i = 0; i <= nb + 1; i++) c[i] = cal(c[i]); return c; }
// what the card needs from a curve: the most likely window, a second possibility, "by" times, stays in
function readCurve(cv, cal, nowH, out, win) {
  const W = Math.round((win || 60) / BIN), {p, nb} = cv, c = curveCdf(p, nb, cal), P = (i, j) => c[Math.min(j, nb)] - c[Math.max(0, i)];
  let best = 0, bi = 0; for (let i = 0; i + W <= nb; i++) { const v = P(i, i + W); if (v > best) { best = v; bi = i; } }
  let alt = null; for (let i = 0; i + W <= nb; i++) { if (Math.abs(i - bi) < 2 * W) continue; const v = P(i, i + W); if (v >= .15 && (!alt || v > alt.p)) alt = {from: nowH + i * BIN / 60, to: nowH + (i + W) * BIN / 60, p: v}; }
  // a real second group only if there's a dip between them
  if (alt) { const a0 = Math.min(bi, (alt.from - nowH) * 60 / BIN), a1 = Math.max(bi, (alt.from - nowH) * 60 / BIN); let dip = 1;
    for (let i = a0 + W; i + W <= a1; i++) dip = Math.min(dip, P(i, i + W)); if (dip > .5 * Math.min(best, alt.p)) alt = null; }
  let med = null; for (let i = 0; i <= nb; i++) if (c[i + 1] >= .5) { med = i * BIN + BIN / 2; break; }
  const by = h => { const k = Math.round((h - nowH) * 60 / BIN); return k <= 0 ? 0 : P(0, k); };
  return {win: {from: nowH + bi * BIN / 60, to: nowH + (bi + W) * BIN / 60, p: best}, alt, by, med, pStay: out ? 0 : 1 - c[nb], cdf: c};
}

// ---------------------------------------------------------------- committed forecasts
// The page commits to a window when he goes out (or comes in) and holds it: no drifting.
// While it stands, its chance is re-worked live from the latest curve (it rises or falls as he
// does or doesn't turn up). Only once the window has passed without him does it set a new one.
// Every window is what the model would have said at the moment it was set, so every phone
// works out the same ones without storing anything.
function chanceIn(M, fromTs, toTs, nowTs) {
  if (!M.cv) return null; const a = Math.max(0, (Math.max(fromTs, nowTs) - nowTs) / 60 / BIN), b = (toTs - nowTs) / 60 / BIN;
  if (b <= 0) return 0; let p = 0; for (let i = Math.floor(a); i < Math.min(M.cv.nb, Math.ceil(b)); i++) { const lo = Math.max(i, a), hi = Math.min(i + 1, b); if (hi > lo) p += M.cv.p[i] * (hi - lo); }
  return winHonest(p);
}
function committed(F, mem, nowTs, state, sunsetH, Mnow) {
  if (!state || !state.since) return null;
  const at = t => think(F, {trips: mem.trips.filter(x => x[1] <= t), tags: mem.tags.filter(x => x[0] <= t)}, t, state, sunsetH);
  let t = Math.max(state.since, nowTs - 18 * 3600) + 60, missed = [], lock = null;
  for (let k = 0; k < 24; k++) {
    const M = at(t); if (!M.win) return null;
    const from = t + (M.win.from - M.h) * 3600, to = t + (M.win.to - M.h) * 3600;
    if (to > nowTs) { lock = {setAt: t, from, to, pSet: M.win.p}; break; }
    missed.push({from, to, p: M.win.p}); t = to;      // passed without him: re-forecast from that moment
  }
  if (!lock) return null;
  const pNow = chanceIn(Mnow, lock.from, lock.to, nowTs);
  // how its chance has moved since it was set (every 10 min), for "rising" / "falling"
  const trail = [];
  for (let u = lock.setAt; u < nowTs - 300 && trail.length < 40; u += 600) { const Mu = at(u); trail.push([u, chanceIn(Mu, lock.from, lock.to, u)]); }
  trail.push([nowTs, pNow]);
  const prev = trail.length > 1 ? trail[Math.max(0, trail.length - 7)][1] : lock.pSet;   // about an hour ago
  return {...lock, pNow, trail, was: prev, wasAt: trail.length > 1 ? trail[Math.max(0, trail.length - 7)][0] : lock.setAt, missed, inside: nowTs >= lock.from};
}

// ---------------------------------------------------------------- the feedback loop
// Every time a page loads, the mind replays the last 21 days (every 30 min, using only what it knew at
// each moment) and compares what it would have said with what Leo actually did. From that it learns:
//   * how to turn its raw "share of similar past days" into an honest %: when it says 10%, it should be
//     right about 1 time in 10 (isotonic calibration, pooled with a little prior so a few days can't swing it)
//   * its recent hit rate, this week vs last week, shown on the brain page
function isoMap(pairs, prior) {
  // pairs [raw, 0/1] -> monotone function raw -> rate (pool-adjacent-violators), lightly smoothed
  if (pairs.length < 80) return null;  // too little history to calibrate: caller falls back
  const P = pairs.slice().sort((a, b) => a[0] - b[0]), B = [];
  const K = 12;  // pseudo-observations at the overall rate in each block (keeps a few days from swinging it)
  for (const [x, y] of P) { B.push({x0: x, x1: x, s: y, n: 1}); while (B.length > 1) { const b = B[B.length - 1], a = B[B.length - 2];
      if ((a.s + K * prior) / (a.n + K) <= (b.s + K * prior) / (b.n + K)) break; B.splice(B.length - 2, 2, {x0: a.x0, x1: b.x1, s: a.s + b.s, n: a.n + b.n}); } }
  const pts = B.map(b => [(b.x0 + b.x1) / 2, (b.s + K * prior) / (b.n + K)]);
  return x => { if (x <= pts[0][0]) return pts[0][1]; for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [a, fa] = pts[i - 1], [b, fb] = pts[i]; return fa + (fb - fa) * (x - a) / Math.max(1e-9, b - a); } return pts[pts.length - 1][1]; };
}
// first step: shrink the raw share for small samples (few similar past days = less sure)
const shrinkP = cp => (cp.p30 * cp.eff + .32 * 6) / (cp.eff + 6);
function selfCheck(F, mem, todayDate, sunsetH) {
  const dd = Date.parse(todayDate + 'T12:00:00Z') / 1000, cut = dd - ukAt(dd).h * 3600;
  const key = mem.trips.filter(x => x[1] <= cut).length + '|' + todayDate;
  if (MIND.check && MIND.checkKey === key) return MIND.check;
  const T = mem.trips, out = [], st = [], pits = [], wins = [];
  const days = []; for (let i = 21; i >= 1; i--) days.push(new Date(Date.parse(todayDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10));
  for (const date of days) {
    const noon = Date.parse(date + 'T12:00:00Z') / 1000, d0 = noon - ukAt(noon).h * 3600;
    const before = T.filter(x => x[1] <= d0), chs = chaptersOf(before);
    if (before.length < 8) continue;
    for (let t = d0 + 6 * 3600; t <= d0 + 23 * 3600; t += 1800) {
      const cur = T.find(x => x[0] <= t && x[1] > t), prev = T.filter(x => x[1] <= t).pop(), nxt = T.find(x => x[0] > t);
      if (!prev && !cur) continue; if (!cur && !nxt && T[T.length - 1][1] < t) break;
      const isOut = !!cur, since = isOut ? cur[0] : prev[1], el = (t - since) / 60, h = ukAt(t).h, cap = (midnightAfter(t) - t) / 60;
      const memT = T.filter(x => x[1] <= t), stage = stageOf(isOut, since, memT);
      const truth = isOut ? (cur[1] - t) / 60 : Math.min(cap, nxt ? (nxt[0] - t) / 60 : cap);
      const LRd = clockModels(T.filter(x => x[1] <= d0), date), CX = ctxAt(memT, t, {out: isOut, since});
      const r = isOut ? clockRemaining(chs, true, stage, el, h, date, cap, null, {sigma: 2}) : hazardRemaining(F, false, ukAt(since).h, el, date, sunsetH, cap, LRd, CX);
      if (!r || r.med == null) continue;
      const cp = clockRemaining(chs, isOut, stage, el, h, date, cap, null, {sigma: 2, center: r.med});
      if (cp) out.push([shrinkP(cp), Math.abs(Math.min(r.med, 360) - Math.min(truth, 360)) <= 30 ? 1 : 0, date, stage]);
      if (!isOut && h >= 16 && r.pStay != null) st.push([r.pStay, truth >= cap - 1 ? 1 : 0, date]);
      const cv = leocast(F, chs, isOut, stage, el, h, date, cap, sunsetH, ukAt(since).h, {...LEOCAST, lr: LRd, ctx: CX});
      if (cv) { const {p, nb} = cv, k = (!isOut && truth >= cap - 1) || truth >= nb * BIN ? nb : Math.min(nb - 1, Math.floor(truth / BIN)), c = curveCdf(p, nb, null);
        pits.push(c[k] + p[k] / 2);
        if (isOut || truth < cap - 1) { const rr = readCurve(cv, null, h, isOut, 60), at = h + truth / 60; wins.push([at >= rr.win.from && at < rr.win.to ? 1 : 0, date]); } }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const base = mean(out.map(x => x[1])) ?? .3, sbase = mean(st.map(x => x[1])) ?? .5;
  const fS = isoMap(out.map(x => [x[0], x[1]]), base) || (x => x), fT = isoMap(st.map(x => [x[0], x[1]]), sbase) || (x => x);
  const wk = (a, b) => mean(out.filter(x => dayIndex(todayDate) - dayIndex(x[2]) > a && dayIndex(todayDate) - dayIndex(x[2]) <= b).map(x => x[1]));
  const U = pits.slice().sort((a, b) => a - b), pit = x => { let lo = 0, hi = U.length; while (lo < hi) { const m = (lo + hi) >> 1; if (U[m] <= x) lo = m + 1; else hi = m; } return (lo + 20 * x) / (U.length + 20); };
  const wk2 = (a, b) => mean(wins.filter(x => dayIndex(todayDate) - dayIndex(x[1]) > a && dayIndex(todayDate) - dayIndex(x[1]) <= b).map(x => x[0]));
  MIND.checkKey = key;
  return MIND.check = {sure: x => Math.max(.02, Math.min(.98, fS(x))), stay: x => Math.max(.02, Math.min(.98, fT(x))),
    n: out.length, pit, hourThisWeek: wk2(0, 7), hourLastWeek: wk2(7, 14), thisWeek: wk(0, 7), lastWeek: wk(7, 14), stayRight: mean(st.map(x => (x[0] >= .5 ? 1 : 0) === x[1] ? 1 : 0)),
    byStage: Object.fromEntries([...new Set(out.map(x => x[3]))].map(k => { const g = out.filter(x => x[3] === k); return [k, {hit: mean(g.map(x => x[1])), n: g.length}]; }))};
}

// ---------------------------------------------------------------- asking you
// When it isn't sure, the mind asks the one question that would change its answer most.
// Your answer goes out on the live channel as a tag (the same codes as the board's buttons).
function askWhat(M, liveQuietMin, answered) {
  const todayTags = (M.todayTags || []).map(t => t[1]), was = c => todayTags.includes(c) || (answered || []).includes(c);
  const unsure = M.out ? M.sure != null && M.sure < .3 : (M.pStay > .3 && M.pStay < .7) || (M.sure != null && M.sure < .3);
  if (!M.out && liveQuietMin >= 10 && !was('U') && !was('O'))
    return {id: 'where', q: 'Is he still in?', why: `The tracker hasn't heard him for ${Math.round(liveQuietMin)} minutes.`, a: [['Yes, he\'s in', 'U'], ['No, he\'s gone out', 'O']]};
  if (!unsure) return null;
  if (!M.out && M.stage === 'lunchVisit' && M.h < 16.5 && !was('Fl') && !was('N'))
    return {id: 'lunch', q: 'Has he eaten?', why: 'If he has, he usually heads straight back out.', a: [['Yes', 'Fl'], ['Not yet', 'N']]};
  if (!M.out && M.h >= 16.5 && M.h < 22 && !was('Fd') && !was('N'))
    return {id: 'dinner', q: 'Has he had his dinner?', why: 'After dinner he usually settles in for the night.', a: [['Yes', 'Fd'], ['Not yet', 'N']]};
  return null;
}

// Answers you gave on the page (live channel v3, plus this device's own copy): add them to the memory as
// tags, and let "he's in" / "he's gone out" override the tracker until the tracker next changes its mind.
const ANSWER_URL = 'https://ntfy.sh/leo-live-8texlivbayux3f4mkn9d';
const ANSWER_CODES = ['Fl', 'Fd', 'Fb', 'Fs', 'N', 'U', 'O', 'I', 'X'];
function parseAnswer(m) { return m && m.v === 3 && m.k === 'ans' && ANSWER_CODES.includes(m.code) && typeof m.ts === 'number' ? {ts: m.ts / 1000, code: m.code} : null; }
function loadMine() { try { return JSON.parse(localStorage.getItem('leo-answers') || '[]').filter(a => ANSWER_CODES.includes(a.code)); } catch (_) { return []; } }
function saveMine(a) { try { const all = loadMine().concat([a]).filter(x => Date.now() / 1000 - x.ts < 60 * 86400); localStorage.setItem('leo-answers', JSON.stringify(all)); } catch (_) {} }
function isOwner() { try { if (/[?&]owner=1/.test(location.search)) localStorage.setItem('leo-owner', '1'); return localStorage.getItem('leo-owner') === '1'; } catch (_) { return false; } }
function withAnswers(mem, L, answers) {
  const seen = new Set(mem.tags.map(t => Math.round(t[0] / 60) + t[1]));
  const tags = mem.tags.concat(answers.filter(a => !seen.has(Math.round(a.ts / 60) + a.code)).map(a => [a.ts, a.code])).sort((a, b) => a[0] - b[0]);
  let st = L ? {out: L.away, since: L.since > 0 ? L.since / 1000 : null} : null;
  const lastChange = L && L.since > 0 ? L.since / 1000 : 0;
  for (const a of answers.slice().sort((x, y) => x.ts - y.ts)) { if (!st || a.ts < lastChange) continue;
    if ((a.code === 'O' || a.code === 'X') && !st.out) st = {out: true, since: a.ts, byYou: true};
    if ((a.code === 'U' || a.code === 'I') && st.out) st = {out: false, since: a.code === 'I' ? a.ts : (st.since || a.ts), byYou: true}; }
  return {mem: {trips: mem.trips, tags}, state: st};
}
async function sendAnswer(code, qid) {
  const a = {v: 3, k: 'ans', code, q: qid, ts: Date.now()};
  saveMine({ts: a.ts / 1000, code});
  try { await fetch(ANSWER_URL, {method: 'POST', body: JSON.stringify(a)}); } catch (_) {}
  return {ts: a.ts / 1000, code};
}

// What it needs from you: worked out from its own weak spots (the self-check) and what's missing from memory.
// Each item says what to do, why, and how much evidence it has so far.
function needs(M, mem, todayDate) {
  const C = M.check || {}, B = C.byStage || {}, wk = t => Date.parse(todayDate + 'T12:00:00Z') / 1000 - t[0] < 7 * 86400;
  const count = re => mem.tags.filter(t => re.test(t[1]) && wk(t)).length;
  const pct = x => x == null ? '?' : Math.round(100 * x) + '%';
  const out = [];
  const meals = count(/^F|^N$/), eg = M.eatGo;
  out.push({prio: (B.lunchVisit ? 1 - B.lunchVisit.hit : .7) + (meals < 5 ? .5 : 0), icon: '🍽️', do: 'Tap “Fed: lunch / dinner” when he eats (or “Didn’t eat”)',
    why: `When he's home at lunch I'm within 30 min only ${pct(B.lunchVisit && B.lunchVisit.hit)} of the time. After a tagged meal he's usually out again in ~${eg ? Math.round(eg.med) : 11} min, but I only had ${meals} meal tag${meals === 1 ? '' : 's'} this week${eg ? ` (${eg.n} to learn from in total)` : ''}. Aim for every meal.`});
  const doors = count(/^[IX]$/);
  out.push({prio: (B.afternoon ? 1 - B.afternoon.hit : .7) * .8 + (doors < 3 ? .3 : 0), icon: '🔑', do: 'Tap “Let him in” / “Let him out” at the door',
    why: `He has no cat flap, so “home” really means “let in”. My calls on his trips are within 30 min ${pct(B.afternoon && B.afternoon.hit)} of the time; door tags (${doors} this week) teach me his real arrival times instead of when the tracker first hears him.`});
  const where = count(/^[UO]$/);
  out.push({prio: (B.evening ? 1 - B.evening.hit : .6) * .7 + (where < 2 ? .25 : 0), icon: '🌳', do: 'Tap “He’s outside” when he leaves, “He’s upstairs” if I say he’s out but he isn’t',
    why: `The tracker takes 30 minutes to be sure he's gone, and upstairs can look like “out”. ${C.stayRight != null ? `I call “stays in tonight” right ${pct(C.stayRight)} of the time. ` : ''}${where} where-is-he tag${where === 1 ? '' : 's'} this week.`});
  const days = new Set(mem.trips.map(t => ukAt(t[0]).date)).size;
  if (days < 42) out.push({prio: .2, icon: '📅', do: 'Nothing, just time', why: `I have ${days} days of memory. Around 6 weeks I can switch on the “how his day has gone so far” patterns (they don't beat the simple model yet).`});
  return out.sort((a, b) => b.prio - a.prio);
}

// what Leo's mind learned: chapter medians now vs a week ago (for the brain page)
function learned(mem, todayDate) {
  const now = chaptersOf(mem.trips), wk = now.filter(c => c.date < new Date(Date.parse(todayDate + 'T12:00:00Z') - 7 * 864e5).toISOString().slice(0, 10));
  const typical = (chs, st, ref) => { const r = stagesRemaining(chs, !/Visit|evening/.test(st), st, 0, ref, 24 * 60); return r ? r.med : null; };
  const out = {};
  for (const st of ['morning', 'lunchVisit', 'afternoon', 'evening', 'stroll']) out[st] = {now: typical(now, st, todayDate), weekAgo: typical(wk, st, todayDate)};
  return {stages: out, trips: mem.trips.length, days: new Set(mem.trips.map(t => ukAt(t[0]).date)).size};
}
// The forecast card's "next up" item, shared so the card and the brain always say the same thing.
function winText(M,what){ if(!M.win) return '';
  if(M.lock){ const L=M.lock,f=ts=>fmt(ukAt(ts).h); const miss=L.missed.length?`Missed my ${f(L.missed[L.missed.length-1].from)}–${f(L.missed[L.missed.length-1].to)} window, so new guess: `:''; return `${miss}${what==='home'?'Home':'Out again'} between ${f(L.from)} and ${f(L.to)}.`; }
  const w=M.win, t=`Most likely ${what==='home'?'home':'out again'} between ${fmt(w.from)} and ${fmt(w.to)}.`;
  return M.alt?`${t} If not, probably ${fmt(M.alt.from)}–${fmt(M.alt.to)} (${Math.round(100*M.alt.p)}%).`:t; }
function cardCore(M){
  const h=M.h, B=M.at, hi=M.atHi, hab=M.hab, dinnerH=hab.dinner??19.25;
  const lunchOn=hab.lunch!=null&&hab.lunchDays>=Math.ceil(hab.of/2);
  const bfast=x=>({label:'Breakfast',what:`Have it down by <em>${fmt((x-10/60))}</em>`,why:`He usually heads out around ${fmt((x))}.`,at:(x-10/60)});
  const by=x=>hi!=null&&hi-B>.4?`, almost certainly by ${fmt((hi))}`:'';
  const late=(label)=>h<hi?{label,what:'He\'s due home <em>any minute</em>',why:`He's almost always back by ${fmt((hi))}.`}
    :{label,what:'Running late',why:`Later than usual: he's normally back by ${fmt((hi))}. Worth a look outside.`,warn:true};
  const leftToday=M.out||M.chapters.some(c=>c.out&&c.date===M.u.date);
  if(h<5||(!leftToday&&h<(hab.exit??7.5)+1.5)) return bfast(hab.exit??7.5);
  if(M.out){
    if(h>=22.5) return {label:'Bedtime',what:'Time to call him in',why:'He\'s still out, and it\'s past 10:30pm.',warn:true};
    if(B==null) return {label:'Next up',what:'He\'s out exploring',why:'Not enough history for this time of day yet.'};
    if(M.stage==='morning'&&!M.lunchDone){
      if(B<10.75) return h<B?{label:'Snack',what:`He'll pop in around <em>${fmt((B))}</em>`,why:'Probably for a quick bite before heading out again.',at:(B)}:late('Snack');
      if(lunchOn&&B<16.5) return h<B?{label:'Lunch',what:`Get lunch ready for <em>${fmt(M.readyAt)}</em>`,why:`${winText(M,'home')} He's come in for lunch on ${hab.lunchDays} of the last ${hab.of} days.`,at:M.readyAt}:late('Lunch');
    }
    if(M.stage==='stroll'&&M.dinnerHomeToday) return h<hi?{label:'Bedtime',what:`Check he's back by <em>${fmt((hi))}</em>`,why:`He's on an evening stroll. ${winText(M,'home')}`,at:(hi)}:late('Bedtime');
    return h<B?{label:'Dinner',what:`Get it ready for <em>${fmt(M.readyAt)}</em>`,why:winText(M,'home'),at:M.readyAt}:late('Dinner');
  }
  // home
  const justIn=h-M.sinceH<.75, goesAt=M.staysIn?null:B;
  if(h>=22.5) { const x=hab.exit??7.5; return {...bfast(x),label:'Tomorrow\'s breakfast',at:null}; }
  if(M.stage==='morningVisit') return {label:'Snack',what:'He\'s popped in',why:goesAt?`Probably after a snack. He'll likely head out again around ${fmt((goesAt))}.`:'He might be settling in for a while.'};
  if(M.stage==='lunchVisit'&&h<16.5){
    const meal=M.lastMeal&&/^F/.test(M.lastMeal[1])&&(Date.now()/1000-M.lastMeal[0])<2700?M.lastMeal:null;
    if(meal&&M.eatGo){const go=Math.max(h,ukAt(meal[0]).h+M.eatGo.med/60);
      return {label:'Lunch',what:'He\'s eaten',why:`He usually heads back out within ${Math.round(M.eatGo.med)} min of eating, so around ${fmt((go))}.`};}
    if(justIn&&goesAt) return {label:'Lunch',what:'He\'s in for lunch',why:`He'll probably head back out around ${fmt((goesAt))}.`};
    if(goesAt) return {label:'Dinner',what:`Dinner around <em>${fmt((Math.max(dinnerH,goesAt+1)))}</em>`,why:`He'll probably head out again around ${fmt((goesAt))} first.`,at:(Math.max(dinnerH,goesAt+1)-10/60)};
  }
  // evening at home (or home since the afternoon): dinner, then bedtime
  const ateDinner=(M.lastMeal&&M.lastMeal[1]==='Fd')||h>dinnerH+.75||(M.stage==='evening'&&!justIn);
  if(!ateDinner){
    if(M.stage==='evening') return {label:'Dinner',what:'He\'s home for dinner',why:goesAt&&goesAt<22.5?`He might pop out again around ${fmt((goesAt))}.`:'He\'ll probably stay in tonight.'};
    const d=(Math.max(h,dinnerH-10/60));
    return {label:'Dinner',what:d<=h+.1?'Dinner time':`Dinner at <em>${fmt(d)}</em>`,why:goesAt&&goesAt<22.5?`He's home. He might pop out around ${fmt((goesAt))} after.`:'He\'s home and will probably stay in.',at:d};
  }
  if(goesAt&&goesAt<22.5) return {label:'Bedtime',what:`He may pop out around <em>${fmt((goesAt))}</em>`,why:'If he does, check he\'s back by 10:30pm.',at:(goesAt)};
  return {label:'Bedtime',what:'He\'s in for the night',why:'If he pops out again, check on him at 10:30pm.'};
}
// ...plus how sure it is (calibrated, see think()): about the time, or about him staying in.
function cardFrom(M){
  const c0=cardCore(M), pl=(M.placed||[]).filter(p=>Date.now()/1000-p.tapped<3600).pop();
  const MEAL={Fb:'Breakfast',Fl:'Lunch',Fd:'Dinner',Fs:'Snack',N:'"Didn\'t eat"'};
  const c=pl?{...c0,note:`${MEAL[pl.code]||'Meal'} noted for his ${fmt(ukAt(pl.from).h)}–${fmt(ukAt(pl.to).h)} visit home.`}:c0; if(/breakfast/i.test(c.label)) return c;
  const stays=!M.out&&M.staysIn&&/in for the night|stay in/.test((c.what||'')+(c.why||'')); if(/Bedtime/.test(c.label)&&!M.out&&!stays) return c;
  const p=stays?M.pStay:M.sure; if(p==null) return c;
  if(!stays&&M.lock){ const L=M.lock,d=Math.round(100*(L.pNow-L.was)),arrow=d>=3?'↑':d<=-3?'↓':'→';
    return {...c,conf:Math.round(100*L.pNow),confText:M.out?'chance he\'s home in that window':'chance he heads out in that window',trend:d,trail:L.trail}; }
  return {...c,conf:Math.round(100*p),confText:stays?'sure he stays in':M.out?'chance he\'s home in that hour':'chance he heads out in that hour'};
}
// ==/MIND==
