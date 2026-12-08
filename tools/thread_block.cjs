// thread_block.cjs <snap> <bpHex> <steps>: follow the thread that hits bp; print where it last
// ran and its frame-pointer backtrace from that point (the stack stays intact while it is blocked).
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); const s = S.load(process.argv[2]); m.restore(s.snap);
m.addBreakpoint(BigInt('0x' + process.argv[3]));
while (m.status !== 'breakpoint' && m.icount < 1.5e9) m.run(5e6);
m.breakpoints.clear();
const stk = m.sp >> 14n; let ran = 0, lpc = 0n, lfp = 0n, llr = 0n, lic = 0;
const K0 = v => (v & 0xFFFFFFFFFFFFn | 0xFFFF000000000000n);
for (let i = 0; i < Number(process.argv[4]); i++) {
  if ((m.sp >> 14n) === stk) { ran++; const p = m.pc; if ((p >= 0xfffffff0083a0000n && p < 0xfffffff0083e0000n) || (p >= 0xfffffff0091d0000n && p < 0xfffffff0091f0000n)) { lpc = p; lfp = m.regs[29]; llr = m.regs[30]; lic = m.icount; } }
  m.step(); if (m.status === 'wfi') m.run(1);
}
const K = v => (v & 0xFFFFFFFFFFFFn | 0xFFFF000000000000n).toString(16);
const out = [lpc.toString(16), 'lr ' + K(llr)]; let fp = lfp; const bts = [];
for (let i = 0; i < 20 && fp; i++) { try { out.push(K(m.readMem(fp + 8n, 8))); fp = m.readMem(fp, 8); } catch (e) { break; } }
console.log('thread ran', ran, 'last ic', lic, 'now', m.icount); console.log('bt', out.join(' <- '));
