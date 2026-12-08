// Replay from a snapshot to an icount and dump distinct AP->IOP message types per IOP.
const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(ch => { uart += String.fromCharCode(ch); });
const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart;
S.runTo(m, Number(process.argv[3]));
for (const k of ['iop', 'smc', 'pmp', 'sio', 'sep']) {
  const a2i = m.dev[k].log.filter(e => e[0] === 'a2i' || e[0] === 'i2a');
  console.log('==', k, a2i.length, a2i.slice(0, 80).map(e => e[0] + ':' + e[1] + '@' + e[2]).join(' '));
}
console.log('smc app', JSON.stringify((m.dev.smc && m.dev.smc.appLog) || []).slice(0, 500));
console.log(uart.slice(-300));
