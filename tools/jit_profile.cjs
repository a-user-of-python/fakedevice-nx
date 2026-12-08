// jit_profile.cjs <snap> <runIc>: JIT coverage + top instruction classes the JIT refuses (fallback to interpreter).
const S = require('../build/snap.cjs'); const E = require('../build/emu.js');
const miss = new Map(); (E.createMachine || globalThis.createMachine).jitMiss = w => { const k = (w >>> 21).toString(16).padStart(3, '0'); miss.set(k, (miss.get(k) || 0) + 1); };
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const ic0 = m.icount, t0 = Date.now(), end = ic0 + Number(process.argv[3]);
while (m.status === 'ready' && m.icount < end) m.run(1e6);
const st = m.jitStats, n = m.icount - ic0;
console.log('Mips', (n / (Date.now() - t0) / 1e3).toFixed(2), 'jit insns', st.insns, 'of', n, ((100 * st.insns) / n).toFixed(1) + '%', 'blocks', st.blocks, 'avg', (st.insns / st.blocks).toFixed(1), 'fallbacks', st.fallbacks, 'compiled', st.compiled);
console.log('top refused (insn>>21):', [...miss].sort((a, b) => b[1] - a[1]).slice(0, 25).map(e => e.join(':')).join(' '));
