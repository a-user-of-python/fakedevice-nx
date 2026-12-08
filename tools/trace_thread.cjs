// trace_thread.cjs <snap> <bpHex> <steps> : from a breakpoint, follow THAT thread (same 16 KiB kernel
// stack) and log every exit from the driver range [lo,hi) plus the driver PC it came from.
const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(c => { uart += String.fromCharCode(c); }); const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart;
m.addBreakpoint(BigInt('0x' + process.argv[3]));
while (m.status !== 'breakpoint' && m.icount < 1.5e9) m.run(5e6);
m.breakpoints.clear();
const stk = m.sp >> 14n, lo = 0xfffffff0091d0000n, hi = 0xfffffff0091f0000n;
console.log('start ic', m.icount, 'sp', m.sp.toString(16));
let prevIn = null, n = 0, lastDrv = '';
for (let i = 0; i < Number(process.argv[4]); i++) {
  const pc = m.pc, mine = (m.sp >> 14n) === stk;
  m.step(); if (m.status === 'wfi') m.run(1);
  if (!mine) continue;
  const np = m.pc, inD = pc >= lo && pc < hi, npIn = np >= lo && np < hi;
  if (inD) lastDrv = pc.toString(16);
  if (inD && !npIn && np !== pc + 4n && n < 300) { n++; console.log('call', np.toString(16), 'from', pc.toString(16), 'ic', m.icount, 'x0', m.regs[0].toString(16), 'x1', m.regs[1].toString(16)); }
}
console.log('end ic', m.icount, 'last driver pc', lastDrv);
console.log(uart.slice(-200));
