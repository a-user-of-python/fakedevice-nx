// probe_nvme.cjs <snap> <toIc>: run, then dump NVMe command log + disk stats.
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); const s = S.load(process.argv[2]); m.restore(s.snap);
if (process.env.JIT) m.setJit(true);
S.runTo(m, Number(process.argv[3]));
const d = m.dev.nvme; console.log('log', d.log.length);
console.log(d.log.filter(e => e[0] !== 'r' && e[0] !== 'w').slice(0, 300).map(e => e.join(' ')).join('\n'));
if (m.dev.disk) console.log('disk', JSON.stringify(m.dev.disk.stats));
