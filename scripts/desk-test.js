'use strict';
// Trade Desk rules on made-up data: charges, plan refusals, sizing, the risk check, the Time Machine and paper-trade evaluation.
const D = require('../tradedesk');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

// charges: 100 shares bought at 1000, sold at 1010
{ const c = D.charges('BUY', 1000, 1010, 100); ok(Math.abs(c.total - 82.73) < 0.2 && c.brokerage === 40 && Math.abs(c.stt - 25.25) < 0.01 && c.stamp === 3, 'charges: round trip of 100 x 1000 -> 1010 is about Rs 82.7 (' + c.total + ')'); }
{ const b = D.charges('SELL', 1000, 990, 100); ok(b.stt > 0 && b.stamp > 0, 'charges: a short pays STT on its sell leg and stamp on its buy leg'); }
{ const be = D.breakeven('BUY', 1000, 100); ok(be > 1000 && D.netRs('BUY', 1000, be, 100) >= -0.5 && D.netRs('BUY', 1000, be - 0.1, 100) < 0, 'breakeven sits just above the entry and covers the charges (' + be + ')'); }

// plan
{ const p = D.plan({ side: 'BUY', entry: 1000, stopPct: 1, targetPct: 3 }); ok(p.ok && p.stop === 990 && p.target === 1030 && p.rr === 3, 'plan: 1% stop, 3% target gives 990 / 1030, R:R 3'); }
ok(!D.plan({ side: 'BUY', entry: 1000, stop: 1005 }).ok, 'plan: a BUY stop above the entry is refused');
ok(!D.plan({ side: 'SELL', entry: 1000, stop: 995, target: 1010 }).ok, 'plan: a SELL stop below the entry and a target above it are refused');
ok(!D.plan({ side: 'BUY', entry: 1000, stop: 999.95 }).ok, 'plan: a stop under 2 ticks away is refused');
{ const p = D.plan({ side: 'SELL', entry: 500, stopPct: 1, targetR: 2 }); ok(p.ok && p.stop === 505 && p.target === 490, 'plan: a short rounds the stop up and uses R multiples (' + p.stop + ' / ' + p.target + ')'); }

// size
const rules = { capital: 200000, maxLoss: 1000, leverage: 1, cashBufferPct: 10, minRR: 1.2, dailyLoss: 3000, maxTradesPerDay: 5, entryFrom: '09:30', entryTo: '14:45', flatBy: '15:10', maxDriftPct: 0.5 };
const P = D.plan({ side: 'BUY', entry: 1000, stopPct: 1, targetPct: 3 });
const Z = D.size(P, rules);
ok(Z.ok && Z.limit === 'max loss per trade' && Z.lossAtStop <= 1000 && D.netRs('BUY', 1000, 990, Z.qty + 1) * -1 > 1000, 'size: the max loss decides the quantity and one more share would break it (' + Z.qty + ' shares, loss Rs ' + Z.lossAtStop + ')');
ok(Z.gainAtTarget > 0 && Z.breakeven > 1000 && Z.netRR > 2, 'size: shows the gain at the target after charges, the breakeven and the net reward:risk');
{ const w = D.size(D.plan({ side: 'BUY', entry: 1000, stopPct: 40 }), { ...rules, maxLoss: 100 }); ok(!w.ok && /refused/.test(w.error), 'size: a stop too far for the max loss is refused, not shrunk'); }
ok(!D.size(P, { capital: 0, maxLoss: 0 }).ok, 'size: asks for the rules first');

// risk
const WED_1000 = { dow: 3, mins: 10 * 60, holiday: false, day: '2026-12-09' };
const base = { now: WED_1000, price: 1001, rules, openTrades: [], todayTrades: [], symbol: 'RELIANCE' };
ok(D.risk(P, Z, base).verdict === 'PASS', 'risk: a clean trade inside the window passes');
ok(D.risk(P, Z, { ...base, now: { ...WED_1000, mins: 9 * 60 + 20 } }).verdict === 'BLOCK', 'risk: before 09:30 is outside the entry window');
ok(D.risk(P, Z, { ...base, now: { ...WED_1000, mins: 15 * 60 } }).reasons.some(r => /entry window/.test(r)), 'risk: after 14:45 is outside the entry window');
ok(D.risk(P, Z, { ...base, now: { dow: 6, mins: 600, holiday: false } }).verdict === 'BLOCK', 'risk: weekends block');
ok(D.risk(P, Z, { ...base, now: { dow: 0, mins: 600, holiday: true } }).reasons.some(r => /holiday/.test(r)), 'risk: an NSE holiday blocks');
ok(D.risk(P, Z, { ...base, price: 1010 }).reasons.some(r => /stale entry/.test(r)), 'risk: a live price 1% from the entry blocks as stale');
ok(D.risk(P, Z, { ...base, price: 0 }).verdict === 'BLOCK', 'risk: no fresh price blocks');
ok(D.risk(P, Z, { ...base, todayTrades: [{ status: 'CLOSED', netRs: -2500 }] }).reasons.some(r => /daily loss/.test(r)), 'risk: a day already down Rs 2,500 cannot add a Rs 1,000 risk (limit 3,000)');
ok(D.risk(P, Z, { ...base, todayTrades: new Array(5).fill({ status: 'CLOSED', netRs: 10 }) }).reasons.some(r => /trades today/.test(r)), 'risk: the trades-per-day limit blocks');
ok(D.risk(P, Z, { ...base, openTrades: [{ symbol: 'RELIANCE', riskRs: 500 }] }).reasons.some(r => /already has an open/.test(r)), 'risk: a second open trade in the same stock is blocked');
ok(D.risk(D.plan({ side: 'BUY', entry: 1000, stopPct: 1, targetPct: 1.1 }), D.size(D.plan({ side: 'BUY', entry: 1000, stopPct: 1, targetPct: 1.1 }), rules), base).reasons.some(r => /reward:risk/.test(r)), 'risk: a net reward:risk under the minimum blocks');
ok(D.risk(P, Z, { ...base, price: 989 }).reasons.some(r => /beyond your stop/.test(r)), 'risk: a live price already past the stop blocks');

// Time Machine on made-up candles: 60 sessions of 5-minute bars, mild random walk
function fakeBars(sessionsN, drift) {
  let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; const out = []; let px = 1000;
  for (let d = 0; d < sessionsN; d++) { const day = Date.UTC(2026, 8, 1 + d + Math.floor(d / 5) * 2, 3, 45) / 1000; // 09:15 IST
    for (let i = 0; i < 75; i++) { const o = px, c = o * (1 + (rnd() - 0.5) * 0.004 + drift), h = Math.max(o, c) * (1 + rnd() * 0.0015), l = Math.min(o, c) * (1 - rnd() * 0.0015); out.push({ t: day + i * 300, o, h, l, c }); px = c; } }
  return out;
}
const bars = fakeBars(60, 0);
const tm = D.timeMachine(bars, { side: 'BUY', stopPct: 1, targetPct: 3, startSlot: 570, flatSlot: 910, sims: 4000, seed: 1, costPct: 0.1 });
ok(tm.ok && Math.abs(tm.sim.target + tm.sim.stop + tm.sim.neither - 100) < 0.3, 'time machine: target + stop + neither add to 100% (' + tm.sim.target + ' / ' + tm.sim.stop + ' / ' + tm.sim.neither + ')');
ok(tm.history.sessions > 40 && tm.history.from && tm.history.to && tm.history.target + tm.history.stop + tm.history.neither === tm.history.sessions, 'time machine: history counts every session with its dates (' + tm.history.sessions + ' sessions, ' + tm.history.from + ' to ' + tm.history.to + ')');
ok(JSON.stringify(D.timeMachine(bars, { side: 'BUY', stopPct: 1, targetPct: 3, sims: 4000, seed: 1, costPct: 0.1 })) === JSON.stringify(tm), 'time machine: the same seed gives the same answer');
ok(D.timeMachine(bars.slice(0, 75 * 5), { side: 'BUY', stopPct: 1, targetPct: 3 }).ok === false, 'time machine: refuses with too little history');
{ const wide = D.timeMachine(bars, { side: 'BUY', stopPct: 0.3, targetPct: 6, sims: 3000, seed: 2 }); ok(wide.sim.stop > tm.sim.stop, 'time machine: a much tighter stop is hit more often'); }
{ const up = D.timeMachine(fakeBars(60, 0.0004), { side: 'BUY', stopPct: 1, targetPct: 2, sims: 3000, seed: 3 }), dn = D.timeMachine(fakeBars(60, 0.0004), { side: 'SELL', stopPct: 1, targetPct: 2, sims: 3000, seed: 3 }); ok(up.sim.target > dn.sim.target, 'time machine: in an uptrend the long wins its target more often than the short'); }

// paper trade evaluation
const T = { side: 'BUY', entry: 100, stop: 99, target: 103, qty: 10, t: 1000000 };
ok(D.evalTrade(T, [{ t: 1000000, o: 100, h: 101, l: 99.5, c: 100.5 }, { t: 1000300, o: 100.5, h: 103.2, l: 100, c: 103 }], 1001000, 1020000).reason === 'TARGET', 'paper: a candle reaching the target closes the trade at the target');
ok(D.evalTrade(T, [{ t: 1000000, o: 100, h: 103.5, l: 98.5, c: 100 }], 1001000, 1020000).reason === 'STOP', 'paper: when stop and target sit in one candle the stop is assumed first');
ok(D.evalTrade(T, [{ t: 1000000, o: 100, h: 101, l: 99.5, c: 100.5 }], 1001000, 1020000).closed === false, 'paper: nothing hit leaves the trade open');
ok(D.evalTrade(T, [{ t: 1000000, o: 100, h: 101, l: 99.5, c: 100.5 }], 1020500, 1020000).reason === 'FLAT-BY', 'paper: at flat-by the trade closes at the last close');
{ const c = D.closeTrade({ ...T, symbol: 'X' }, 103, 1000600, 'TARGET'); ok(c.status === 'CLOSED' && c.grossRs === 30 && c.netRs < 30 && c.chargesRs > 0, 'paper: a closed trade books the gain after charges (gross 30, net ' + c.netRs + ')'); }

console.log(fails ? '\n' + fails + ' check(s) FAILED' : '\nAll Trade Desk checks passed');
process.exit(fails ? 1 : 0);
