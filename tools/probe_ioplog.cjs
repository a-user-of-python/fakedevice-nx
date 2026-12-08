// probe_iop.cjs <snap> <runIc> [key=sep]: resume, run, dump an IOP's mailbox log (non-read entries).
const S = require('../build/snap.cjs');
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const end = m.icount + Number(process.argv[3]); while (m.status === 'ready' && m.icount < end) m.run(1e6);
const d = m.dev[process.argv[4] || 'sep']; console.log('log', d.log.length);
console.log(d.log.filter(e => e[0] !== 'r').slice(-60).map(e => e.map(x => typeof x === 'bigint' ? '0x' + x.toString(16) : x).join(' ')).join('\n'));
const pcs = new Map(); for (let i = 0; i < 2000; i++) { m.run(5000); const k = m.pc.toString(16); pcs.set(k, (pcs.get(k) || 0) + 1); }
console.log('hot pcs', [...pcs].sort((a, b) => b[1] - a[1]).slice(0, 8));
