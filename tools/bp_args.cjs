// bp_args.cjs <snap> <pcHex> [maxIc]: stop at pc, print x0..x3 and C strings they point to.
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); const s = S.load(process.argv[2]); m.restore(s.snap);
m.addBreakpoint(BigInt('0x' + process.argv[3]));
while (m.status !== 'breakpoint' && m.icount < Number(process.argv[4] || 1.5e9)) m.run(5e6);
const str = a => { let o = ''; try { for (let i = 0; i < 120; i++) { const c = Number(m.readMem(a + BigInt(i), 1)); if (!c) break; o += String.fromCharCode(c); } } catch (e) { return '?'; } return o; };
console.log('ic', m.icount, 'pc', m.pc.toString(16));
for (let i = 0; i < 4; i++) console.log('x' + i, m.regs[i].toString(16), JSON.stringify(str(m.regs[i])));
