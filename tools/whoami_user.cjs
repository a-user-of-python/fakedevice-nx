// whoami_user.cjs <snap> [samples=12]: sample user-mode moments; for each, read the main Mach-O at its image base
// (0x100000000 + slide guess via pc page walk-back) and print its code-signature identifier + pc.
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const rd = (a, n) => { try { return m.readMem(a, n); } catch (e) { return null; } };
const r32 = a => Number(rd(a, 4)), r64 = a => rd(a, 8);
function ident(pc) {
  let base = pc & ~0xFFFn; for (let i = 0; i < 20000 && base > 0n; i++, base -= 0x1000n) { const v = rd(base, 4); if (v === 0xFEEDFACFn) break; }
  if (rd(base, 4) !== 0xFEEDFACFn) return '?';
  const ncmds = r32(base + 16n); let p = base + 32n, linkVm = 0n, linkOff = 0n, csOff = -1n, name = '';
  for (let i = 0; i < ncmds; i++) { const cmd = r32(p), sz = r32(p + 4n);
    if (cmd === 0x19) { let s = ''; for (let j = 0; j < 16; j++) { const c = Number(rd(p + 8n + BigInt(j), 1)); if (!c) break; s += String.fromCharCode(c); } if (s === '__LINKEDIT') { linkVm = r64(p + 24n); linkOff = r64(p + 40n); } }
    if (cmd === 0x1d) csOff = BigInt(r32(p + 8n));
    p += BigInt(sz); }
  if (csOff < 0n) return 'base ' + base.toString(16);
  const sb = linkVm + (csOff - linkOff) + (base - 0x100000000n) * 0n; // linkVm already slid? try both
  for (const cand of [linkVm + (csOff - linkOff), linkVm + (csOff - linkOff) + (base - 0x100000000n)]) {
    const be32 = a => { const v = rd(a, 4); if (v === null) return null; const x = Number(v); return ((x & 0xff) << 24 | (x >> 8 & 0xff) << 16 | (x >> 16 & 0xff) << 8 | x >>> 24) >>> 0; };
    if (be32(cand) !== 0xfade0cc0) continue;
    const cnt = be32(cand + 8n);
    for (let i = 0; i < cnt; i++) { const typ = be32(cand + 12n + BigInt(i * 8)), off = be32(cand + 16n + BigInt(i * 8));
      if (typ === 0) { const cd = cand + BigInt(off), io = be32(cd + 20n); let s = ''; for (let j = 0; j < 100; j++) { const c = Number(rd(cd + BigInt(io + j), 1)); if (!c) break; s += String.fromCharCode(c); } return s + ' (base ' + base.toString(16) + ')'; } } }
  return 'nosig base ' + base.toString(16);
}
const seen = new Map();
for (let k = 0; k < Number(process.argv[3] || 12); k++) {
  m.run(3e6 + k * 7919); let g = 0; while (m.pc >= 0xffff000000000000n && g++ < 400) m.run(997);
  if (m.pc < 0xffff000000000000n) { const id = ident(m.pc); seen.set(id, (seen.get(id) || 0) + 1); console.log('pc', m.pc.toString(16), id); }
}
console.log([...seen]);
