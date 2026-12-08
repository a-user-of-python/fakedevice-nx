// Host runner: boot (or resume a snapshot) and run to an instruction cap, streaming UART,
// saving a snapshot every SNAPEVERY instructions.  node run.cjs <tag> <cap> [resume.gz]
const fs = require('fs'), S = require('./snap.cjs');
const [tag, cap, resume] = process.argv.slice(2);
const dir = __dirname + '/../runs/'; let uart = '';
const m = S.machine(ch => { uart += String.fromCharCode(ch); });
if (resume) { const s = S.load(resume); m.restore(s.snap); uart = s.uart; }
const every = Number(process.env.SNAPEVERY || 500e6); let nextSnap = Math.ceil((m.icount + 1) / every) * every;
const t0 = Date.now();
S.runTo(m, Number(cap), m2 => {
  fs.writeFileSync(dir + tag + '-uart.log', uart);
  console.log('ic', m2.icount, 'uart', uart.length, 'pc', m2.pc.toString(16), 'async', m2.asyncExceptions, 'daif', m2.daif.toString(16), 'ips', Math.round(m2.icount / ((Date.now() - t0) / 1000)));
  if (m2.icount >= nextSnap) { S.save(m2, dir + 'snap-' + tag + '-' + Math.round(m2.icount / 1e6) + 'm.gz', uart); nextSnap += every; }
});
fs.writeFileSync(dir + tag + '-uart.log', uart);
console.log('END status', m.status, m.trapInfo, 'ic', m.icount, 'pc', m.pc.toString(16));
S.report(m);
for (const k of ['sio', 'pmp', 'smc', 'sep']) if (m.dev[k]) console.log('IOP', k, m.dev[k].log.slice(0, 40).map(e => e.join(' ')).join(' | '));
if (m.dev.disk) console.log('DISK', JSON.stringify(m.dev.disk.stats), 'overlay blocks', m.dev.disk.ov.size);
