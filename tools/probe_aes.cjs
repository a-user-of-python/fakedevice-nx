// Run from the start (AES is touched early) to an icount; dump the AES window traffic and IRQ state.
const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(ch => { uart += String.fromCharCode(ch); });
if (process.argv[2] !== '-') { const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart; }
S.runTo(m, Number(process.argv[3]));
const a = m.dev.aes; console.log('aes accesses', a.log.length);
console.log(a.log.slice(0, 400).map(e => e[0] + e[1].toString(16) + '=' + e[3].toString(16)).join(' '));
const w2 = m.dev['aes#1']; if (w2) console.log('aes#1', w2.log.length, w2.log.slice(0, 100).map(e => e[0] + e[1].toString(16) + '=' + e[3].toString(16)).join(' '));
console.log('aic events', JSON.stringify([...(m.dev.aic.ev || [])]));
