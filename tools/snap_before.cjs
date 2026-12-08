// snap_before.cjs <snap> <uartText> <out.gz> [leadIc=20e6]: pass 1 (JIT) finds icount where uartText appears;
// pass 2 re-runs to (that - lead) and saves a snapshot for breakpoint work.
const S = require('../build/snap.cjs');
const [, , src, text, out, leadArg] = process.argv; const lead = Number(leadArg || 20e6);
function go(stopAt) {
  let buf = '', hit = 0;
  const m = S.machine(c => { buf += String.fromCharCode(c); if (!hit && buf.includes(text)) hit = m.icount; if (buf.length > 8192) buf = buf.slice(-4096); });
  const s = S.load(src); m.restore(s.snap); m.setJit(true);
  while (m.status === 'ready' && !hit && m.icount < stopAt) m.run(Math.min(2e6, stopAt - m.icount));
  return { m, hit, uart: s.uart };
}
const a = go(Infinity); if (!a.hit) { console.log('text not seen; ic', a.m.icount); process.exit(1); }
console.log('text at ic', a.hit);
const b = go(a.hit - lead); S.save(b.m, out, ''); console.log('saved', out, 'ic', b.m.icount);
