// Lockstep: JIT machine vs interpreter machine, compared after every JIT step (block or single step).
const SN = require('./snap.cjs'); const h = v => v.toString(16);
const A = SN.machine(() => {}); const B = SN.machine(() => {}); B.setJit(true);
const lim = Number(process.argv[2] || 200e6); let steps = 0;
const state = m => [h(m.pc), h(m.sp), m.nzcv, ...m.regs.map(h)].join(',');
while (B.icount < lim) {
  const pc0 = B.pc, ic0 = B.icount;
  B.run(1);
  const k = B.icount - ic0;
  A.run(k);
  steps++;
  if (A.icount !== B.icount || state(A) !== state(B)) {
    console.log('DIVERGED after block at', h(pc0), 'k', k, 'icount A', A.icount, 'B', B.icount);
    console.log('A pc', h(A.pc), 'B pc', h(B.pc), 'nzcv', A.nzcv, B.nzcv, 'sp', h(A.sp), h(B.sp));
    A.regs.forEach((v, i) => { if (v !== B.regs[i]) console.log('  x' + i, h(v), h(B.regs[i])); });
    for (const [key, slot] of B.jitCache) for (const e of slot) if (e.va === pc0 && e.fn) console.log(e.fn.src.slice(0, 3000));
    const first = [...B.jitCache.values()].find(f => f && f.src && f.src.includes('c.pc'));
    process.exit(1);
  }
}
console.log('lockstep OK to', B.icount, 'steps', steps);
