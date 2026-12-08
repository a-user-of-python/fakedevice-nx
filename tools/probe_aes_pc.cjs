const S = require('../build/snap.cjs');
const m = S.machine(() => {});
const a = m.dev.aes, R = a.read, W = a.write, pcs = [];
a.read = (o, s) => { const v = R(o, s); pcs.push(['r', Number(o).toString(16), v.toString(16), m.pc.toString(16), m.regs[30].toString(16)]); return v; };
a.write = (o, v, s) => { pcs.push(['w', Number(o).toString(16), v.toString(16), m.pc.toString(16), m.regs[30].toString(16)]); W(o, v, s); };
S.runTo(m, Number(process.argv[2]));
for (const p of pcs) console.log(p.join(' '));
