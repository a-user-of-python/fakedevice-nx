// trace_fn.cjs <snap> <entryHex> <maxSteps>: break at a function entry, then single-step that
// invocation, logging every BL/BLR target and return, until it returns to its caller (or blocks).
const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(c => { uart += String.fromCharCode(c); });
const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart;
const entry = BigInt('0x' + process.argv[3]); m.addBreakpoint(entry);
while (m.status !== 'breakpoint' && m.icount < 1.2e9) { m.run(5e6); if (m.status !== 'ready' && m.status !== 'breakpoint') { console.log('stopped', m.status); process.exit(); } }
m.breakpoints.clear();
const ret = m.regs[30] & ((1n << 48n) - 1n) | 0xffff000000000000n, sp0 = m.sp;
console.log('hit', entry.toString(16), 'at', m.icount, 'lr', m.regs[30].toString(16));
const lo = entry, hi = entry + BigInt(process.argv[5] || '0x1000'); const max = Number(process.argv[4] || 5e6);
const retPc = m.regs[30] & 0xFFFFFFFFFFFFn | 0xFFFF000000000000n;
let lastIn = 0n;
for (let i = 0; i < max; i++) {
  const pc = m.pc;
  if (pc === retPc && m.sp > sp0 - 1n) { console.log('RETURN x0', m.regs[0].toString(16), 'ic', m.icount); break; }
  m.step(); if (m.status === 'wfi') m.run(1);
  const np = m.pc;
  if (pc >= lo && pc < hi && !(np >= lo && np < hi) && np !== pc + 4n) console.log(' call', np.toString(16), 'from', pc.toString(16), 'ic', m.icount);
  if (pc >= lo && pc < hi) lastIn = pc;
}
console.log('end ic', m.icount, 'pc', m.pc.toString(16), 'last pc in fn', lastIn.toString(16));
