// dump_user.cjs <snap> <runIc> <vaHex> <len>: resume, run until pc is in [va, va+len), dump words there + regs.
const S = require('../build/snap.cjs'); const fs = require('fs');
const m = S.machine(() => {}); m.restore(S.load(process.argv[2]).snap); m.setJit(true);
const end = m.icount + Number(process.argv[3]); while (m.status === 'ready' && m.icount < end) m.run(1e6);
const va = BigInt('0x' + process.argv[4]), len = BigInt(process.argv[5]);
m.setJit(false); let n = 0; while (!(m.pc >= va && m.pc < va + len) && n++ < 5e7) m.run(1);
const words = []; for (let a = va; a < va + len; a += 4n) words.push(Number(m.readMem(a, 4)));
fs.writeFileSync('/tmp/claude-0/s/601043415249/scratchpad/words.txt', words.map(w => '0x' + w.toString(16).padStart(8, '0')).join(' '));
let o = 'pc=' + m.pc.toString(16) + ' '; for (let i = 0; i < 31; i++) o += `x${i}=${m.regs[i].toString(16)} `; console.log(o);
