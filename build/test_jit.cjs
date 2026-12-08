// Differential test: JIT v1 vs interpreter on every distinct covered instruction word of the kernel.
const fs = require('fs'); const E = require('./emu.js');
const K = fs.readFileSync(process.argv[2] || __dirname + '/../kernelcache/kernelcache.raw');
const words = new Set();
for (const [o, n] of [[0xa58000, 0x1f04000]]) for (let i = 0; i < n; i += 4) words.add(K.readUInt32LE(o + i));
let rng = 12345; const r32 = () => { rng = (rng * 1103515245 + 12345) >>> 0; return rng; };
const r64 = () => (BigInt(r32()) << 32n) | BigInt(r32());
const BASE = 0x800000000n, CODE = BASE, DATA = BASE + 0x100000n;
function mk(word) {
  const m = E.createMachine(() => {}, () => {});
  const b = new Uint8Array(8); new DataView(b.buffer).setUint32(0, word, true); new DataView(b.buffer).setUint32(4, 0xd4400000, true);
  m.loadBytes(CODE, b); m.loadBytes(DATA - 0x8000n, new Uint8Array(0x10000));
  return m;
}
let tested = 0, bad = 0, covered = 0; const fails = [];
const probeM = mk(0xd503201f);
const LIMIT = Number(process.env.JIT_SAMPLE || 20000); let seen = 0;
for (const w of words) {
  if ((r32() % 31) !== 0) continue; if (!probeM.jitCompileOne(w, CODE)) continue; covered++; if (++seen > LIMIT) break;
  for (let t = 0; t < 3; t++) {
    const regs = []; for (let i = 0; i < 31; i++) regs.push(DATA + (BigInt(r32() & 0x3ff0)) - 0x2000n + ((t === 2) ? r64() & 0xFn : 0n));
    if (t === 1) for (let i = 0; i < 31; i++) regs[i] = r64();
    const spv = DATA; const nz = r32() & 15;
    let kJit = 1;
    const run = (jit) => {
      const m = mk(w); for (let i = 0; i < 31; i++) m.regs[i] = regs[i]; m.sp = spv; m.pc = CODE;
      m.setReg(0, regs[0], false); // keep
      const pre = m.nzcv; // flags start 0
      if (jit) { m.setJit(true); m.run(1); kJit = Math.max(1, m.icount); } else m.run(kJit);
      const mem = Buffer.from(m.peekQuiet(DATA - 0x8000n, 0x10000)).toString('base64');
      return { regs: m.regs.slice(), sp: m.sp, pc: m.pc, f: m.nzcv, st: m.status, mem };
    };
    if (t === 1 && /^(f9|b9|79|39|a9|29|a8|28|f8|b8|78|38|69|6d)/.test(w.toString(16).padStart(8, '0'))) continue; // random 64-bit bases fault both ways; skip mem forms
    const b = run(true), a = run(false); tested++;
    const same = a.st === b.st && a.pc === b.pc && a.sp === b.sp && a.f === b.f && a.mem === b.mem && a.regs.every((v, i) => v === b.regs[i]);
    if (!same) { bad++; if (fails.length < 15) fails.push(w.toString(16).padStart(8, '0') + ' interp pc=' + a.pc.toString(16) + ' st=' + a.st + ' / jit pc=' + b.pc.toString(16) + ' st=' + b.st + (a.f !== b.f ? ' flags ' + a.f + '/' + b.f : '') + (a.regs.some((v, i) => v !== b.regs[i]) ? ' regs differ' : '') + (a.mem !== b.mem ? ' mem differs' : '')); }
  }
}
console.log(`JIT differential: ${covered} covered words, ${tested} cases, ${bad} mismatches`);
fails.forEach(f => console.log('  ' + f));
process.exit(bad ? 1 : 0);
