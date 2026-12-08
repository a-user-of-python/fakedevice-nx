const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(c => { uart += String.fromCharCode(c); });
const s = S.load('snap-b1-500m.gz'); m.restore(s.snap); uart = s.uart;
const a = m.dev.aes, W = a.write; let lastAt = 0;
a.write = (o, v, sz) => { if (Number(o) === 0x1c) lastAt = m.icount; W(o, v, sz); };
while (!lastAt && m.icount < 700e6) m.run(1e5);
console.log('AES irq handled at', lastAt, 'now', m.icount);
const seen = new Map(), order = [];
for (let i = 0; i < Number(process.argv[2] || 20e6); i++) {
  const pc = m.pc;
  if (pc >= 0xfffffff0091d0000n && pc < 0xfffffff0091f0000n) { const k = pc.toString(16); if (!seen.has(k)) { seen.set(k, m.icount); order.push(k); } }
  m.step(); if (m.status !== 'ready') { if (m.status === 'wfi') { m.run(1); continue; } break; }
}
console.log('distinct driver PCs', order.length);
console.log(order.slice(0, 400).join(' '));
console.log('uart tail', uart.slice(-300));
