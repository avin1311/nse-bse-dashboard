'use strict';
// Trade Desk: the paper-trading flow (plan -> Time Machine -> size -> risk check -> your yes -> paper blotter) for NSE stocks.
// Pure functions only (no network, no storage), so every rule can be tested on made-up data. Everything here is PAPER: no order ever leaves the server.
// Intraday (MIS) equity, long or short. Rupees. Charges follow Upstox's published intraday equity schedule; the rates are constants you can override with env vars.

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== null ? n : d; };
const RATE = {
  brokerageFlat: num(process.env.TD_BROKERAGE_FLAT, 20), brokeragePct: num(process.env.TD_BROKERAGE_PCT, 0.1), // per executed order: the LOWER of flat rupees or this % of the order value
  sttSellPct: num(process.env.TD_STT_PCT, 0.025), // on the sell side only
  exchangePct: num(process.env.TD_EXCHANGE_PCT, 0.00297), // NSE transaction charge, both sides
  sebiPct: num(process.env.TD_SEBI_PCT, 0.0001), // Rs 10 per crore, both sides
  stampBuyPct: num(process.env.TD_STAMP_PCT, 0.003), // buy side only
  gstPct: num(process.env.TD_GST_PCT, 18) // on brokerage + exchange + SEBI
};
const r2 = x => Math.round(x * 100) / 100, r4 = x => Math.round(x * 10000) / 10000;
const TICK = 0.05;
const roundTick = (p, dir) => { const t = Math.round(p / TICK * 1e6) / 1e6; return r2((dir === 'up' ? Math.ceil(t - 1e-9) : dir === 'down' ? Math.floor(t + 1e-9) : Math.round(t)) * TICK); };

// All-in charges in rupees for one round trip. side = the ENTRY side ('BUY' = buy then sell, 'SELL' = short: sell then buy).
function charges(side, entry, exit, qty) {
  const buyV = (side === 'BUY' ? entry : exit) * qty, sellV = (side === 'BUY' ? exit : entry) * qty;
  const brk = v => Math.min(RATE.brokerageFlat, v * RATE.brokeragePct / 100);
  const brokerage = brk(buyV) + brk(sellV), stt = sellV * RATE.sttSellPct / 100, exch = (buyV + sellV) * RATE.exchangePct / 100, sebi = (buyV + sellV) * RATE.sebiPct / 100, stamp = buyV * RATE.stampBuyPct / 100;
  const gst = (brokerage + exch + sebi) * RATE.gstPct / 100, total = brokerage + stt + exch + sebi + stamp + gst;
  return { brokerage: r2(brokerage), stt: r2(stt), exchange: r2(exch), sebi: r2(sebi), stamp: r2(stamp), gst: r2(gst), total: r2(total) };
}
const grossRs = (side, entry, exit, qty) => (side === 'BUY' ? exit - entry : entry - exit) * qty;
const netRs = (side, entry, exit, qty) => grossRs(side, entry, exit, qty) - charges(side, entry, exit, qty).total;
// The exit price at which the trade makes exactly zero after charges.
function breakeven(side, entry, qty) {
  const sg = side === 'BUY' ? 1 : -1; let p = entry;
  for (let i = 0; i < 60; i++) { const need = charges(side, entry, p, qty).total / qty; const np = entry + sg * need; if (Math.abs(np - p) < 1e-6) { p = np; break; } p = np; }
  return roundTick(p, side === 'BUY' ? 'up' : 'down');
}

// Plan: stop and target from percents, rupees or R multiples. Refuses a stop on the wrong side, a target on the wrong side, or a stop too tight for the tick/spread.
// opts: { side, entry, stopPct | stop, targetPct | target | targetR }
function plan(o) {
  const side = o.side === 'SELL' ? 'SELL' : 'BUY', sg = side === 'BUY' ? 1 : -1, entry = roundTick(num(o.entry, NaN));
  if (!(entry > 0)) return { ok: false, error: 'entry price needed' };
  let stop = o.stop != null && o.stop !== '' ? num(o.stop, NaN) : o.stopPct != null && o.stopPct !== '' ? entry * (1 - sg * num(o.stopPct, NaN) / 100) : NaN;
  if (!(stop > 0)) return { ok: false, error: 'stop needed (a price or a percent)' };
  stop = roundTick(stop, side === 'BUY' ? 'down' : 'up');
  if (sg * (entry - stop) <= 0) return { ok: false, error: 'the stop must be ' + (side === 'BUY' ? 'below' : 'above') + ' the entry for a ' + side };
  const risk = Math.abs(entry - stop);
  if (risk < 2 * TICK) return { ok: false, error: 'the stop is too tight (under 2 ticks of Rs ' + TICK + '): the spread alone would stop it out' };
  let target = o.target != null && o.target !== '' ? num(o.target, NaN) : o.targetPct != null && o.targetPct !== '' ? entry * (1 + sg * num(o.targetPct, NaN) / 100) : o.targetR != null && o.targetR !== '' ? entry + sg * num(o.targetR, NaN) * risk : entry + sg * 2 * risk;
  if (!(target > 0)) return { ok: false, error: 'target needed' };
  target = roundTick(target, side === 'BUY' ? 'down' : 'up');
  if (sg * (target - entry) <= 0) return { ok: false, error: 'the target must be ' + (side === 'BUY' ? 'above' : 'below') + ' the entry for a ' + side };
  const reward = Math.abs(target - entry);
  return { ok: true, side, entry, stop, target, riskPerShare: r2(risk), rewardPerShare: r2(reward), rr: r2(reward / risk), stopPct: r2(risk / entry * 100), targetPct: r2(reward / entry * 100) };
}

// Size: whole shares that fit every limit; says which limit decided. A stop too far away for the max loss is a refusal, not a smaller order.
// rules: { capital, maxLoss, positionCapPct (of capital x leverage), leverage, cashBufferPct, maxOrderValue }
function size(p, rules) {
  const cap = num(rules.capital, 0), maxLoss = num(rules.maxLoss, 0), lev = Math.max(1, num(rules.leverage, 1)), buf = num(rules.cashBufferPct, 10), posCapPct = num(rules.positionCapPct, 100);
  if (!(cap > 0) || !(maxLoss > 0)) return { ok: false, error: 'set your capital and max loss per trade first' };
  const usable = cap * lev * (1 - buf / 100), posCap = cap * lev * posCapPct / 100, maxOrder = num(rules.maxOrderValue, 0) > 0 ? num(rules.maxOrderValue, 0) : Infinity;
  const byValue = Math.floor(Math.min(usable, posCap, maxOrder) / p.entry);
  let q = Math.min(byValue, 1e7); const lossAt = n => -netRs(p.side, p.entry, p.stop, n);
  let limit = q === Math.floor(maxOrder / p.entry) && maxOrder !== Infinity ? 'max order value' : q === Math.floor(posCap / p.entry) && posCap <= usable ? 'position cap' : 'cash after buffer';
  if (lossAt(q) > maxLoss) { // largest quantity whose loss at the stop (incl. charges) fits
    let lo = 0, hi = q; while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (lossAt(mid) <= maxLoss) lo = mid; else hi = mid - 1; }
    q = lo; limit = 'max loss per trade';
  }
  if (q < 1) return { ok: false, error: 'refused: the stop is too far for your max loss. One share risks Rs ' + r2(lossAt(1)) + ' at the stop (incl. charges) against your limit of Rs ' + maxLoss + '. Use a tighter stop or a higher limit.' };
  const be = breakeven(p.side, p.entry, q);
  return { ok: true, qty: q, limit, value: r2(q * p.entry), margin: r2(q * p.entry / lev), lossAtStop: r2(lossAt(q)), gainAtTarget: r2(netRs(p.side, p.entry, p.target, q)), chargesAtStop: charges(p.side, p.entry, p.stop, q).total, chargesAtTarget: charges(p.side, p.entry, p.target, q).total, breakeven: be, netRR: r2(netRs(p.side, p.entry, p.target, q) / lossAt(q)) };
}

// Risk check: PASS or BLOCK with every reason. ctx: { now: {day,mins,dow,holiday}, price (fresh), openTrades[], todayTrades[], rules }
function risk(p, sz, ctx) {
  const R = ctx.rules || {}, reasons = [], notes = [], now = ctx.now || {};
  const winFrom = hm(R.entryFrom || '09:30'), winTo = hm(R.entryTo || '14:45'), flat = hm(R.flatBy || '15:10');
  if (!p || !p.ok) reasons.push('no valid plan (stop and target needed)');
  if (!sz || !sz.ok) reasons.push('no valid size: ' + ((sz && sz.error) || 'size the trade first'));
  if (p && p.ok && sz && sz.ok) {
    if (sz.lossAtStop > num(R.maxLoss, Infinity)) reasons.push('loss at the stop Rs ' + sz.lossAtStop + ' is over your max loss Rs ' + R.maxLoss);
    if (sz.netRR < num(R.minRR, 1.2)) reasons.push('net reward:risk ' + sz.netRR + ' is under your minimum ' + num(R.minRR, 1.2) + ' (after charges)');
    const dayLoss = (ctx.todayTrades || []).reduce((s, t) => s + (t.status === 'CLOSED' ? Math.min(0, t.netRs || 0) : 0), 0), openRisk = (ctx.openTrades || []).reduce((s, t) => s + (t.riskRs || 0), 0);
    const lim = num(R.dailyLoss, 0);
    if (lim > 0 && -dayLoss + openRisk + sz.lossAtStop > lim) reasons.push('daily loss limit: Rs ' + r2(-dayLoss) + ' already lost + Rs ' + r2(openRisk) + ' at risk in open trades + Rs ' + sz.lossAtStop + ' here would pass your Rs ' + lim + ' limit');
    const maxT = num(R.maxTradesPerDay, 5); if ((ctx.todayTrades || []).length >= maxT) reasons.push('already ' + (ctx.todayTrades || []).length + ' trades today (limit ' + maxT + ')');
    if ((ctx.openTrades || []).some(t => t.symbol === ctx.symbol)) reasons.push(ctx.symbol + ' already has an open paper trade');
    if (ctx.price > 0) { const drift = Math.abs(ctx.price - p.entry) / p.entry * 100; if (drift > num(R.maxDriftPct, 0.5)) reasons.push('stale entry: the live price Rs ' + ctx.price + ' is ' + r2(drift) + '% from your entry Rs ' + p.entry + ' (limit ' + num(R.maxDriftPct, 0.5) + '%)'); else notes.push('live price Rs ' + ctx.price + ' is within ' + num(R.maxDriftPct, 0.5) + '% of your entry');
      const sg = p.side === 'BUY' ? 1 : -1; if (sg * (ctx.price - p.stop) <= 0) reasons.push('the live price is already beyond your stop'); if (sg * (p.target - ctx.price) <= 0) reasons.push('the live price is already beyond your target'); }
    else reasons.push('no fresh live price: cannot confirm the entry is still valid');
  }
  if (now.holiday) reasons.push('NSE holiday today'); else if (now.dow === 0 || now.dow === 6) reasons.push('NSE is closed on weekends');
  else if (now.mins < 555 || now.mins > 930) reasons.push('NSE is closed now (09:15 to 15:30 IST)');
  else if (now.mins < winFrom || now.mins > winTo) reasons.push('outside your entry window ' + (R.entryFrom || '09:30') + ' to ' + (R.entryTo || '14:45') + ' IST');
  else if (now.mins >= flat) reasons.push('past your flat-by time ' + (R.flatBy || '15:10'));
  return { verdict: reasons.length ? 'BLOCK' : 'PASS', reasons, notes };
}
function hm(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s)); return m ? +m[1] * 60 + +m[2] : 0; }

// ---- Time Machine -------------------------------------------------------------------------------------------------------------------------------
// bars: 5-minute candles [{t(sec), o, h, l, c}] for several sessions. Groups them into IST sessions keyed by time-of-day slot.
function sessions(bars) {
  const by = {}; (bars || []).forEach(b => { const d = new Date((b.t + 19800) * 1000), day = d.toISOString().slice(0, 10), slot = d.getUTCHours() * 60 + d.getUTCMinutes(); if (slot < 555 || slot > 925) return; (by[day] = by[day] || {})[slot] = b; });
  return Object.keys(by).sort().map(day => ({ day, slots: by[day] })).filter(s => Object.keys(s.slots).length >= 50);
}
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// opts: { side, stopPct, targetPct, startSlot (minutes of day, e.g. 570 = 09:30), flatSlot (e.g. 910 = 15:10), sims, seed, costPct }
// Part 1 rebuilds the rest of the day `sims` times: every 5-minute step takes the candle shape (open-to-close, open-to-high, open-to-low, in %) of a randomly chosen
// real session at the same time of day. Part 2 re-runs the same plan from the same time of day on every real session. Stop assumed first when both fall in one candle.
function timeMachine(bars, o) {
  const S = sessions(bars); if (S.length < 20) return { ok: false, error: 'not enough 5-minute history: ' + S.length + ' sessions (need 20 or more)' };
  const side = o.side === 'SELL' ? 'SELL' : 'BUY', sg = side === 'BUY' ? 1 : -1, stopPct = num(o.stopPct, NaN), targetPct = num(o.targetPct, NaN), start = o.startSlot || 570, flat = o.flatSlot || 910, sims = Math.min(20000, o.sims || 10000), cost = num(o.costPct, 0.1);
  if (!(stopPct > 0) || !(targetPct > 0)) return { ok: false, error: 'stop % and target % needed' };
  const slots = []; for (let s = start; s <= flat; s += 5) slots.push(s);
  const shape = {}; slots.forEach(s => { shape[s] = S.map(se => { const b = se.slots[s]; return b && b.o > 0 ? { c: (b.c / b.o - 1) * 100, h: (b.h / b.o - 1) * 100, l: (b.l / b.o - 1) * 100 } : null; }).filter(Boolean); });
  const usable = slots.filter(s => shape[s].length >= 15); if (usable.length < 8) return { ok: false, error: 'too few candles at those times of day' };
  const R = rng(o.seed || 12345); let tgt = 0, stp = 0, none = 0, sumR = 0, sumPct = 0; const endPcts = [];
  const costPctAdj = cost; // round-trip % of the entry
  for (let n = 0; n < sims; n++) {
    let px = 100, out = 'N', pct = 0;
    for (let i = 0; i < usable.length; i++) {
      const sh = shape[usable[i]], c = sh[Math.floor(R() * sh.length)], open = px, hi = open * (1 + Math.max(c.h, c.c) / 100), lo = open * (1 + Math.min(c.l, c.c) / 100), stopPx = 100 * (1 - sg * stopPct / 100), tgtPx = 100 * (1 + sg * targetPct / 100);
      const hitStop = sg > 0 ? lo <= stopPx : hi >= stopPx, hitTgt = sg > 0 ? hi >= tgtPx : lo <= tgtPx;
      if (hitStop) { out = 'S'; pct = -stopPct; break; } if (hitTgt) { out = 'T'; pct = targetPct; break; }
      px = open * (1 + c.c / 100);
    }
    if (out === 'N') pct = sg * (px - 100);
    pct -= costPctAdj; if (out === 'T') tgt++; else if (out === 'S') stp++; else none++; sumPct += pct; sumR += pct / stopPct; if (out === 'N') endPcts.push(pct);
  }
  // history: same plan on each real session, entering at the open of the start candle
  let hT = 0, hS = 0, hN = 0, hSum = 0, fired = 0, hR = 0; const dates = [];
  S.forEach(se => {
    const first = se.slots[start]; if (!first) return; fired++; dates.push(se.day); const e = first.o; let out = 'N', pct = 0, last = e;
    for (const s of slots) { const b = se.slots[s]; if (!b) continue; const stopPx = e * (1 - sg * stopPct / 100), tgtPx = e * (1 + sg * targetPct / 100); const hs = sg > 0 ? b.l <= stopPx : b.h >= stopPx, ht = sg > 0 ? b.h >= tgtPx : b.l <= tgtPx; last = b.c; if (hs) { out = 'S'; pct = -stopPct; break; } if (ht) { out = 'T'; pct = targetPct; break; } }
    if (out === 'N') pct = sg * (last / e - 1) * 100; pct -= costPctAdj; if (out === 'T') hT++; else if (out === 'S') hS++; else hN++; hSum += pct; hR += pct / stopPct;
  });
  const pc = x => Math.round(x * 1000) / 10;
  const sim = { n: sims, target: pc(tgt / sims), stop: pc(stp / sims), neither: pc(none / sims), avgPct: r4(sumPct / sims), avgR: r2(sumR / sims) };
  const hist = { sessions: fired, from: dates[0] || null, to: dates[dates.length - 1] || null, target: hT, stop: hS, neither: hN, avgPct: fired ? r4(hSum / fired) : null, avgR: fired ? r2(hR / fired) : null };
  const be = stopPct / (stopPct + targetPct) * 100; // target-first odds needed to break even before costs
  let verdict;
  if (sim.avgR > 0.1 && hist.avgR > 0) verdict = 'Positive on both the simulation and the real sessions (after costs). Still a small sample of ' + fired + ' sessions, ' + hist.from + ' to ' + hist.to + '.';
  else if (sim.avgR > 0.1 || hist.avgR > 0.1) verdict = 'Mixed: the simulation and the real sessions disagree. Treat it as a coin flip.';
  else if (sim.avgR <= 0 && hist.avgR <= 0) verdict = 'Negative on both after costs. The plan does not have an edge as drawn.';
  else verdict = 'About break-even after costs. No clear edge.';
  return { ok: true, side, stopPct, targetPct, entrySlot: start, flatSlot: flat, sessionsAvailable: S.length, period: { from: S[0].day, to: S[S.length - 1].day }, sim, history: hist, breakEvenTargetOdds: r2(be), verdict };
}

// ---- Paper trade evaluation ----------------------------------------------------------------------------------------------------------------------
// Replays candles after the trade opened: stop first when both fall inside one candle; at flat-by the trade closes at that candle's close.
function evalTrade(t, bars, nowSec, flatSec) {
  const sg = t.side === 'BUY' ? 1 : -1;
  for (const b of (bars || [])) {
    if (b.t < t.t) continue; // candles that start after the entry only: the entry candle holds prices from before the trade existed
    const hs = sg > 0 ? b.l <= t.stop : b.h >= t.stop, ht = sg > 0 ? b.h >= t.target : b.l <= t.target;
    if (hs) return { closed: true, reason: 'STOP', exit: t.stop, exitT: b.t + 300 };
    if (ht) return { closed: true, reason: 'TARGET', exit: t.target, exitT: b.t + 300 };
    if (flatSec && b.t + 300 >= flatSec) return { closed: true, reason: 'FLAT-BY', exit: b.c, exitT: flatSec };
  }
  if (flatSec && nowSec >= flatSec && bars && bars.length) return { closed: true, reason: 'FLAT-BY', exit: bars[bars.length - 1].c, exitT: flatSec };
  return { closed: false };
}
function closeTrade(t, exit, exitT, reason) {
  const g = r2(grossRs(t.side, t.entry, exit, t.qty)), ch = charges(t.side, t.entry, exit, t.qty).total;
  return { ...t, status: 'CLOSED', exit: r2(exit), exitT, reason, grossRs: g, chargesRs: ch, netRs: r2(g - ch), netPct: r2((g - ch) / (t.entry * t.qty) * 100) };
}

module.exports = { RATE, charges, grossRs, netRs, breakeven, plan, size, risk, sessions, timeMachine, evalTrade, closeTrade, roundTick, hm };
