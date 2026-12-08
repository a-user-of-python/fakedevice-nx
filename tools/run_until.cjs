// run_until.cjs <snap> <maxIc> [jit 0|1]: run, print UART tail and undef log when 'panic(' or maxIc.
const S = require('../build/snap.cjs');
let u = ''; const m = S.machine(c => { u += String.fromCharCode(c); });
m.restore(S.load(process.argv[2]).snap); if (process.env.RELOAD_OVERLAY) m.dev.disk.loadOverlay(process.env.RELOAD_OVERLAY); m.setJit(process.argv[4] !== '0');
const t0 = Date.now(), ic0 = m.icount;
const every = Number(process.env.SAVE_EVERY || 0), tag = process.env.TAG || 'it'; let nextSave = every ? Math.ceil(m.icount / every) * every : Infinity;
while (m.status === 'ready' && m.icount < Number(process.argv[3]) && !u.includes('panic(')) {
  m.run(1e6);
  if (m.icount >= nextSave) { S.save(m, `snap-${tag}-${Math.round(m.icount / 1e6)}m.gz`, u); nextSave += every; }
}
console.log('ic', m.icount, 'Mips', ((m.icount - ic0) / (Date.now() - t0) / 1e3).toFixed(2), m.status, m.trapInfo || '');
console.log(u.slice(-(Number(process.env.TAIL) || 1500))); for (const e of m.undefLog) console.log('undef', e.join(' '));
