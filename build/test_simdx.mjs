// H-SIMDX unit test: each instruction assembled by LLVM, expected values computed by hand.
import { readFileSync } from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createMachine } = require('./emu.js');
const cases = JSON.parse(readFileSync(new URL('./simdx_cases.json', import.meta.url)));
let pass = 0, fail = 0;
for (const c of cases) {
  const m = createMachine(() => {}, () => {});
  const b = new Uint8Array(8); const dv = new DataView(b.buffer); dv.setUint32(0, c.word, true); dv.setUint32(4, 0xd4400000, true);
  m.loadBytes(0x800000000n, b);
  for (const [k, val] of Object.entries(c.setup)) {
    if (k === 'mem') m.loadBytes(0x800001000n, new Uint8Array([Number(BigInt(val))]));
    else if (k[0] === 'v') m.vregs[+k.slice(1)] = BigInt(val);
    else m.regs[+k.slice(1)] = BigInt(val);
  }
  m.pc = 0x800000000n; m.run(1);
  let ok = m.status === 'ready' && m.icount === 1;
  const got = {};
  for (const [k, val] of Object.entries(c.expect)) {
    const g = k[0] === 'v' ? m.vregs[+k.slice(1)] : m.regs[+k.slice(1)];
    got[k] = '0x' + g.toString(16);
    if (g !== BigInt(val)) ok = false;
  }
  if (ok) pass++; else { fail++; console.log('FAIL', c.asm, m.status, m.trapInfo || '', JSON.stringify(got), 'want', JSON.stringify(c.expect)); }
}
console.log(`SIMDX test: ${pass} passed, ${fail} failed`);
