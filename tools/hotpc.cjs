// hotpc.cjs <snap> [samples=3000]: PC histogram (function starts found by walking back to PACIBSP) + EL split.
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const h = new Map(); let user = 0; const N = Number(process.argv[3] || 3000);
for (let i = 0; i < N; i++) { m.run(9973); const pc = m.pc; if (pc < 0xffff000000000000n) { user++; continue; }
  let f = pc; for (let k = 0; k < 4096; k++, f -= 4n) { let w; try { w = Number(m.readMem(f, 4)); } catch (e) { break; } if (w === 0xd503237f) break; }
  const key = f.toString(16); h.set(key, (h.get(key) || 0) + 1); }
console.log('user', user, '/', N, 'status', m.status);
console.log([...h].sort((a, b) => b[1] - a[1]).slice(0, 15).map(e => e.join(' ')).join('\n'));
