const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(ch => { uart += String.fromCharCode(ch); });
const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart;
const start = uart.length;
while (m.icount < Number(process.argv[3]) && m.status === 'ready' && !/panic\(/.test(uart.slice(start))) m.run(1e6);
console.log('ic', m.icount, uart.slice(start).slice(-600));
for (const k of ['smc', 'pmp', 'sio', 'iop', 'sep']) console.log('==', k, m.dev[k].log.filter(e => e[0] !== 'r' || e[1] !== '810c').slice(0, 60).map(e => e.join(' ')).join(' | '));
