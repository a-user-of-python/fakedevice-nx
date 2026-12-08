// Host tool: run the real kernel and save/restore machine snapshots.
//   node snap.cjs save <icount> <file>          boot from scratch, run to icount, save
//   node snap.cjs run <file|-> <icount> [uart]   resume (or boot fresh with '-') and run to icount
const fs = require('fs'), v8 = require('v8'), zlib = require('zlib');
const E = require('./emu.js'), B = require('./boot.js'), D = require('./devices.js');
const KC = process.env.KC || __dirname + '/../kernelcache/kernelcache.raw';
function machine(onUart) {
  const m = E.createMachine(onUart, () => {});
  B.bootKernel(m, fs.readFileSync(KC), () => {});
  m.dev = process.env.NODEV ? {} : D.attachDevices(m, B.BUILTIN_PACK, () => {}, { overlay: process.env.OVERLAY || (__dirname + '/../rootfs/volumes.overlay') });
  if (process.env.JIT) m.setJit(true);
  return m;
}
function runTo(m, n, tick) { let last = m.icount; while (m.icount < n && m.status === 'ready') { m.run(Math.min(2000000, n - m.icount)); if (tick && m.icount - last >= 50e6) { last = m.icount; tick(m); } } }
function save(m, file, uart) { fs.writeFileSync(file, zlib.gzipSync(v8.serialize({ snap: m.snapshot(), uart }), { level: 1 })); }
function load(file) { return v8.deserialize(zlib.gunzipSync(fs.readFileSync(file))); }
function report(m) {
  if (!m.dev) return;
  if (m.dev && m.dev.iop) console.log('IOP log:\n' + m.dev.iop.log.filter((e, i, a) => !(e[0] === 'r' && i > 0 && a[i - 1][0] === 'r' && a[i - 1][1] === e[1])).slice(0, 80).map(e => e.join(' ')).join('\n'));
  for (const [k, d] of Object.entries(m.dev || {})) {
    if (k === 'iop' || k === 'disk' || !d) continue;
    if (k === 'nvme') { console.log('NVMe log:\n' + d.log.filter((e, i, a) => !(e[0] === 'r' && i > 0 && a[i - 1][0] === 'r' && a[i - 1][1] === e[1])).slice(0, 120).map(e => e.join(' ')).join('\n')); continue; }
    if (d.log && d.log.length) console.log('DEV', k, d.log.length, 'accesses; first:', d.log.slice(0, 12).map(e => e[0] + ' +0x' + e[1].toString(16) + '=' + (e[3] ?? '').toString(16)).join(' '));
    if (d.unknown && d.unknown.size) console.log('DEV', k, 'unmodelled:', [...d.unknown].slice(0, 20).map(e => e.join(':')).join(' '));
  }
  if (m.dev && m.dev.aic) console.log('AIC reads', m.dev.aic.reads, 'writes', m.dev.aic.writes, 'rh', [...(m.dev.aic.rh||[])].map(e=>e.join(':')).join(' '), 'events', [...(m.dev.aic.ev||[])].map(e=>e.join(':')).join(' '), 'wh', [...(m.dev.aic.wh||[])].map(e=>e.join(':')).join(' '), 'wl', (m.dev.aic.wl||[]).join(' '));
  console.log('STUB-MMIO', [...m.mmioLog].sort((a, b) => b[1] - a[1]).slice(0, 40).map(e => e.join(':')).join(' '));
  console.log('IRQ async', m.asyncExceptions, 'daif', m.daif.toString(16), 'idleSkip', m.idleSkip);
}
module.exports = { machine, runTo, save, load, report };
if (require.main === module) {
  const [cmd, a, b, c] = process.argv.slice(2);
  let uart = '';
  const m = machine(ch => { uart += String.fromCharCode(ch); });
  const tick = m2 => { console.log('ic', m2.icount, 'uart', uart.length, 'pc', m2.pc.toString(16), 'exc', m2.exceptions, 'async', m2.asyncExceptions, 'daif', m2.daif.toString(16)); if (process.env.UARTOUT) fs.writeFileSync(process.env.UARTOUT, uart); };
  if (cmd === 'save') { runTo(m, Number(a), tick); save(m, b, uart); console.log('saved', b, 'ic', m.icount, 'pc', m.pc.toString(16), 'uart', uart.length); }
  else if (cmd === 'saverun') {   // saverun <saveAt> <file> <runTo> [uart]
    runTo(m, Number(a), tick); save(m, b, uart); console.log('saved', b, 'ic', m.icount);
    runTo(m, Number(c), tick);
    console.log('END status', m.status, m.trapInfo, 'ic', m.icount, 'pc', m.pc.toString(16), 'uart', uart.length, 'exc', m.exceptions);
    if (process.argv[6]) fs.writeFileSync(process.argv[6], uart);
    report(m);
  }
  else if (cmd === 'run') {
    if (a !== '-') { const s = load(a); m.restore(s.snap); uart = s.uart; }
    runTo(m, Number(b), tick);
    console.log('END status', m.status, m.trapInfo, 'ic', m.icount, 'pc', m.pc.toString(16), 'uart', uart.length, 'exc', m.exceptions);
    if (c) fs.writeFileSync(c, uart);
    report(m);
  }
}
