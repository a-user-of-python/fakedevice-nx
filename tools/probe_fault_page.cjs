// probe_fault_page.cjs <snap> <ic> <va> <out.bin>: run (JIT) to just before ic, then step until an undef is logged; dump 2 pages around va.
const S = require('../build/snap.cjs'); const fs = require('fs');
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const ic = Number(process.argv[3]), va = BigInt(process.argv[4]);
const n0 = m.undefLog.length;
while (m.status === 'ready' && m.undefLog.length === n0 && m.icount < ic + 300e6) m.run(m.icount < ic - 3e6 ? 2e6 : 2000);
m.setJit(false);
console.log('undef', JSON.stringify(m.undefLog[m.undefLog.length - 1]), 'x30', m.regs[30].toString(16));
const buf = Buffer.alloc(0x8000);
for (let i = 0; i < 0x8000; i += 8) { try { buf.writeBigUInt64LE(m.readMem(va - 0x4000n + BigInt(i), 8), i); } catch (e) { buf.write('UNMAPPED', i); } }
fs.writeFileSync(process.argv[5], buf);
const s = []; for (let i = 0; i < 31; i++) s.push('x' + i + '=' + m.regs[i].toString(16)); console.log(s.join(' '));
