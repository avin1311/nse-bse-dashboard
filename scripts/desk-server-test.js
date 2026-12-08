'use strict';
// Trade Desk end to end on the real server code with a stubbed live price and clock (test hooks): preview -> yes -> booked -> blocked duplicate -> close with charges.
const { spawn } = require('child_process'); const path = require('path');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms)); const port = 3933, base = 'http://localhost:' + port;
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(port), DASHBOARD_PASSCODE: '', CALLS_TEST_HOOKS: '1', DESK_TEST_PRICE: '1000', DESK_TEST_MINS: '600', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '' }, stdio: 'ignore' });
const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { s: r.status, j: await r.json() }; };
(async () => {
  let up = false; for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch(base + '/healthz')).ok; } catch (e) { await sleep(250); } } ok(up, 'server starts with the test hooks');
  await post('/api/desk/rules', { capital: 200000, maxLoss: 1000, dailyLoss: 3000, entryFrom: '09:30', entryTo: '14:45', flatBy: '15:10' });
  const pv = await post('/api/desk/preview', { symbol: 'TCS', side: 'BUY', stopPct: 1, targetPct: 3 });
  ok(pv.j.ok && pv.j.risk.verdict === 'PASS' && pv.j.size.qty > 0 && pv.j.plan.stop === 990 && pv.j.plan.target === 1030, 'preview: plan 990 / 1030, a size and a PASS (' + (pv.j.size && pv.j.size.qty) + ' shares)');
  const no = await post('/api/desk/approve', { ticket: pv.j.ticket.id, words: 'maybe' }); ok(no.s === 400, 'approve: anything but a clear yes is refused');
  const yes = await post('/api/desk/approve', { ticket: pv.j.ticket.id, words: 'yes' }); ok(yes.j.ok && yes.j.trade.status === 'OPEN' && /Nothing was sent to a broker/.test(yes.j.confirmation) && yes.j.trade.approval.words === 'yes', 'approve: a yes books an open paper trade and says nothing went to a broker');
  const again = await post('/api/desk/approve', { ticket: pv.j.ticket.id, words: 'yes' }); ok(again.s === 400 && /already used/.test(again.j.error), 'approve: a yes works only once');
  const dup = await post('/api/desk/preview', { symbol: 'TCS', side: 'BUY', stopPct: 1, targetPct: 3 }); ok(dup.j.risk.verdict === 'BLOCK' && dup.j.risk.reasons.some(r => /already has an open/.test(r)), 'preview: a second trade in the same stock is blocked');
  const dp = await post('/api/desk/approve', { ticket: dup.j.ticket.id, words: 'yes' }); ok(dp.s === 409, 'approve: the risk check runs again at approval and refuses the duplicate');
  const d1 = await (await fetch(base + '/api/desk')).json(); ok(d1.open.length === 1 && d1.today.trades === 1 && d1.today.openRisk > 0 && d1.today.openRisk <= 1000, 'blotter: one open trade with its risk counted (Rs ' + d1.today.openRisk + ')');
  const cl = await post('/api/desk/close', { id: d1.open[0].id }); ok(cl.j.ok && cl.j.trade.status === 'CLOSED' && cl.j.trade.reason === 'MANUAL' && cl.j.trade.chargesRs > 0 && cl.j.trade.netRs < 0, 'close: closing at the same price books a small loss equal to the charges (Rs ' + (cl.j.trade && cl.j.trade.netRs) + ')');
  const d2 = await (await fetch(base + '/api/desk')).json(); ok(d2.open.length === 0 && d2.closed.length === 1 && d2.today.net === cl.j.trade.netRs, 'blotter: the closed trade moves to the closed list and the day total follows');
  // daily loss limit: an open trade risking about Rs 1,000 plus a closed Rs 80 loss leaves no room for another under a Rs 1,500 limit
  await post('/api/desk/rules', { dailyLoss: 1500, maxTradesPerDay: 10 });
  for (const sym of ['INFY', 'HDFCBANK']) { const p = await post('/api/desk/preview', { symbol: sym, side: 'BUY', stopPct: 1, targetPct: 3 }); await post('/api/desk/approve', { ticket: p.j.ticket.id, words: 'yes' }); }
  const lim = await post('/api/desk/preview', { symbol: 'WIPRO', side: 'BUY', stopPct: 1, targetPct: 3 }); ok(lim.j.risk.verdict === 'BLOCK' && lim.j.risk.reasons.some(r => /daily loss/.test(r)), 'risk: one open trade risking about Rs 1,000 plus the Rs 80 already lost leaves no room under a Rs 1,500 daily limit');
  srv.kill(); console.log(fails ? '\n' + fails + ' check(s) FAILED' : '\nAll Trade Desk server checks passed'); process.exit(fails ? 1 : 0);
})().catch(e => { console.log('TEST ERROR', e.message); srv.kill(); process.exit(1); });
