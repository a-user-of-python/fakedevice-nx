// bp_mem.cjs <snap> <pcHex> <maxIc> <reg> <off,off,...>: stop at pc, dump regs + u64 at [reg+off].
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); const s = S.load(process.argv[2]); m.restore(s.snap);
m.addBreakpoint(BigInt('0x' + process.argv[3]));
while (m.status !== 'breakpoint' && m.status === 'ready' && m.icount < Number(process.argv[4])) m.run(5e6);
console.log('ic', m.icount, 'pc', m.pc.toString(16), m.status);
let o = ''; for (let i = 0; i < 31; i++) o += `x${i}=${m.regs[i].toString(16)} `; console.log(o);
const base = m.regs[Number(process.argv[5])];
for (const off of (process.argv[6] || '').split(',').filter(Boolean)) console.log('+' + off, m.readMem(base + BigInt(off), 8).toString(16));
