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
  const n = s => parseInt(s, 36) * 60 + m.t0, trips = [], tags = [];
  for (const p of (m.tr || '').split(' ').filter(Boolean)) { const [a, b] = p.split(','); if (a && b) trips.push([n(a), n(b)]); }
  for (const p of (m.tg || '').split(' ').filter(Boolean)) { const k = p.match(/^([0-9a-z]+?)([A-Z][a-z]?)$/); if (k) tags.push([n(k[1]), k[2]]); }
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
function chaptersOf(trips) {
  const ch = [];
  trips.forEach((t, i) => {
    ch.push({out: true, start: t[0], dur: (t[1] - t[0]) / 60, stage: stageOf(true, t[0], trips), date: ukAt(t[0]).date});
    if (i + 1 < trips.length) {
      const mid = midnightAfter(t[1]), end = Math.min(trips[i + 1][0], mid);
      ch.push({out: false, start: t[1], dur: (end - t[1]) / 60, staysIn: trips[i + 1][0] >= mid, stage: stageOf(false, t[1], trips), date: ukAt(t[1]).date});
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

// "how much longer?" by the older hazard model (time-of-day logistic hazards in forecast.json), worked out exactly
function hazardRemaining(F, out, startH, elapsed, date, sunsetH, cap) {
  const Mo = F && F.model; if (!Mo) return null;
  const we = [0, 6].includes(new Date(date + 'T12:00:00Z').getUTCDay()) ? 1 : 0;
  let surv = 1, med = null, hi = null, d = elapsed;
  const now = startH + elapsed / 60;
  for (let k = 0; k < 72; k++) { const s = now + k * .25; if (!out && s >= 24) break;
    const tt = s * 2 * Math.PI / 24, x = {c1: Math.cos(tt), s1: Math.sin(tt), c2: Math.cos(2 * tt), s2: Math.sin(2 * tt), weekend: we, sunset: sunsetH - s, dur: Math.log1p(d)};
    surv *= 1 - hazP(out ? Mo.return : Mo.leave, x); d += 15;
    if (med == null && surv <= .5) med = (k + 1) * 15; if (hi == null && surv <= .15) { hi = (k + 1) * 15; break; } }
  const lim = out ? 18 * 60 : cap;
  return {med: med ?? lim, hi: hi ?? lim};
}

// the referee: on the last 14 days, which method called each kind of chapter better?
function referee(chs, F, sunsetH, todayDate) {
  const score = {};
  const recent = chs.filter(c => dayIndex(todayDate) - dayIndex(c.date) <= 14 && c.date < todayDate);
  for (const c of recent) {
    const cap = c.out ? 18 * 60 : (midnightAfter(c.start) - c.start) / 60, sH = ukAt(c.start).h;
    for (const el of [0, 30, 60, 120, 240]) { if (el >= c.dur) break;
      const truth = Math.min(c.dur - el, 360), s = score[c.stage] || (score[c.stage] = {stages: [], hazard: []});
      const a = stagesRemaining(chs, c.out, c.stage, el, c.date, cap - el, c.date), b = hazardRemaining(F, c.out, sH, el, c.date, sunsetH, cap - el);
      if (a && b) { s.stages.push(Math.abs(Math.min(a.med, 360) - truth)); s.hazard.push(Math.abs(Math.min(b.med, 360) - truth)); } }
  }
  const pick = {};
  for (const k in score) { const m = x => x.reduce((p, q) => p + q, 0) / x.length, s = score[k];
    pick[k] = {use: s.stages.length < 5 ? 'stages' : m(s.stages) <= m(s.hazard) ? 'stages' : 'hazard', stages: Math.round(m(s.stages)), hazard: Math.round(m(s.hazard)), n: s.stages.length}; }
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
function think(F, mem, nowTs, state, sunsetH) {
  // state: {out, since(ts)} from the live channel; mem: merged memory (trips completed before now)
  const u = ukAt(nowTs), trips = mem.trips.filter(t => t[1] <= nowTs);
  const chs = chaptersOf(trips);
  const sinceTs = state.since || nowTs, elapsed = Math.max(0, (nowTs - sinceTs) / 60);
  const stage = stageOf(state.out, sinceTs, trips.concat(state.out ? [] : []));
  const cap = (midnightAfter(nowTs) - nowTs) / 60;
  const ref = MIND.ref && MIND.refKey === trips.length ? MIND.ref : (MIND.refKey = trips.length, MIND.ref = referee(chs, F, sunsetH, u.date));
  const use = (ref[stage] || {}).use || 'stages';
  const a = stagesRemaining(chs, state.out, stage, elapsed, u.date, cap), b = hazardRemaining(F, state.out, ukAt(sinceTs).h, elapsed, u.date, sunsetH, cap);
  const r = (use === 'hazard' ? b : a) || a || b;
  const hab = habitsOf(mem.trips.filter(t => t[1] <= nowTs), u.date);
  const meals = mem.tags.filter(t => /^F/.test(t[1]) && t[0] <= nowTs && t[0] > nowTs - 14 * 3600 && ukAt(t[0]).date === u.date);
  const today = trips.filter(t => ukAt(t[1]).date === u.date);
  const dinnerHomeToday = !state.out && ukAt(sinceTs).h >= 16.5 || meals.some(m => m[1] === 'Fd');
  return {u, h: u.h, out: state.out, since: sinceTs, sinceH: ukAt(sinceTs).h, elapsed, stage, method: use, ref,
    med: r ? r.med : null, hi: r ? r.hi : null, staysIn: !state.out && r && r.med >= cap - 1, cap,
    at: r ? u.h + r.med / 60 : null, atHi: r ? u.h + r.hi / 60 : null,
    hab, eatGo: eatAndGo(mem), lastMeal: meals.length ? meals[meals.length - 1] : null, lunchDone: lunchDoneBy(trips, nowTs) || (!state.out && stage === 'lunchVisit'),
    tripsToday: today.length, dinnerHomeToday, chapters: chs};
}

// what Leo's mind learned: chapter medians now vs a week ago (for the brain page)
function learned(mem, todayDate) {
  const now = chaptersOf(mem.trips), wk = now.filter(c => c.date < new Date(Date.parse(todayDate + 'T12:00:00Z') - 7 * 864e5).toISOString().slice(0, 10));
  const typical = (chs, st, ref) => { const r = stagesRemaining(chs, !/Visit|evening/.test(st), st, 0, ref, 24 * 60); return r ? r.med : null; };
  const out = {};
  for (const st of ['morning', 'lunchVisit', 'afternoon', 'evening', 'stroll']) out[st] = {now: typical(now, st, todayDate), weekAgo: typical(wk, st, todayDate)};
  return {stages: out, trips: mem.trips.length, days: new Set(mem.trips.map(t => ukAt(t[0]).date)).size};
}
// ==/MIND==
