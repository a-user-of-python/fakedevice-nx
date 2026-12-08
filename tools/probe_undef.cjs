// probe_undef.cjs <snap> <uartText>: run (JIT) until uartText, then print undefined-instruction log.
const S = require('../build/snap.cjs');
let buf = '', hit = 0;
const m = S.machine(c => { buf += String.fromCharCode(c); if (!hit && buf.includes(process.argv[3])) hit = m.icount; if (buf.length > 8192) buf = buf.slice(-4096); });
m.restore(S.load(process.argv[2]).snap); m.setJit(true);
while (m.status === 'ready' && !hit) m.run(2e6);
console.log('hit', hit, m.status, m.trapInfo || '');
for (const e of m.undefLog) console.log(e.join(' '));
