// bp_regs.cjs <snap> <pcHex> [maxIc]: stop at pc, dump x0..x30.
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); const s = S.load(process.argv[2]); m.restore(s.snap);
m.addBreakpoint(BigInt('0x' + process.argv[3]));
while (m.status !== 'breakpoint' && m.icount < Number(process.argv[4] || 3e9)) m.run(5e6);
console.log('ic', m.icount, 'pc', m.pc.toString(16), m.status);
let o = ''; for (let i = 0; i < 31; i++) o += `x${i}=${m.regs[i].toString(16)} `; console.log(o);
