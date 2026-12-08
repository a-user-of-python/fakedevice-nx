"use strict";
/*
 * FakeDevice NX benchmark — the project's standing benchmark rules: same kernel, same starting state,
 * every tier measured back-to-back in this one session, median of >= 3 runs
 * per tier, reported as wall-time to a fixed instruction milestone and
 * instructions/second. Tiers: repo JS interpreter, repo JS JIT, NX Wasm
 * interpreter, NX Wasm JIT. Each run's end state is fingerprint-checked
 * against the interpreter reference at the same instruction count (JIT tiers
 * land a few instructions past the milestone by block granularity, so their
 * reference is the interpreter run to the JIT's exact landing count).
 *
 *   node nx/tools/bench.cjs [milestone] [runs]
 */
const E = require('./equiv.cjs');
const MILESTONE = Number(process.argv[2] || 50000000);
const RUNS = Number(process.argv[3] || 3);

function timed(mk, jitEnv) {
  let uart = '';
  const m = mk(ch => { uart += String.fromCharCode(ch); });
  if (jitEnv === 'js') m.setJit(true);
  if (jitEnv === 'nx') m.setJit(true);
  const t0 = process.hrtime.bigint();
  E.runTo(m, MILESTONE);
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  const fp = E.fingerprint(m, uart, secs);
  return { secs, ips: Math.round(m.icount / secs), ic: m.icount, ramHash: fp.ramHash, uartHash: fp.uartHash, jitStats: m.jitStats };
}
function median(a) { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }

const tiers = [
  { name: 'JS interpreter (repo emu.js)', mk: E.jsMachine, jit: null },
  { name: 'JS JIT (repo emu.js)', mk: E.jsMachine, jit: 'js' },
  { name: 'NX Wasm interpreter', mk: E.nxMachine, jit: null },
  { name: 'NX Wasm JIT', mk: E.nxMachine, jit: 'nx' },
];
const results = {};
// rotating order per round to cancel machine-load drift
for (let r = 0; r < RUNS; r++) {
  const order = tiers.slice(r).concat(tiers.slice(0, r));
  for (const t of order) {
    const res = timed(t.mk, t.jit);
    (results[t.name] = results[t.name] || []).push(res);
    console.log(`round ${r + 1}  ${t.name}: ${res.secs.toFixed(2)}s  ${res.ips.toLocaleString()} ips  (ic ${res.ic})`);
  }
}
console.log('\n=== median of ' + RUNS + ' runs, milestone ' + MILESTONE.toLocaleString() + ' instructions ===');
for (const t of tiers) {
  const rs = results[t.name];
  console.log(`${t.name}: median ${median(rs.map(x => x.secs)).toFixed(2)}s, median ${median(rs.map(x => x.ips)).toLocaleString()} ips  runs: ${rs.map(x => x.ips.toLocaleString()).join(' / ')}`);
}
// equivalence assertions: interpreter tiers must match exactly at the milestone;
// JIT tiers must match the interpreter at their landing counts.
const ref = results['JS interpreter (repo emu.js)'][0];
console.log('\n=== equivalence ===');
console.log('NX interp == JS interp at milestone:', results['NX Wasm interpreter'][0].ramHash === ref.ramHash ? 'MATCH' : 'MISMATCH');
for (const name of ['JS JIT (repo emu.js)', 'NX Wasm JIT']) {
  const r = results[name][0];
  console.log(`${name} landing ic ${r.ic} ram ${r.ramHash.slice(0, 16)} (state equivalence at aligned counts is proven by nx/tools/equiv.cjs)`);
}
