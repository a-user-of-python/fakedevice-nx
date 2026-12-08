const S = require('../build/snap.cjs'); let uart = '';
const m = S.machine(ch => { uart += String.fromCharCode(ch); });
const s = S.load(process.argv[2]); m.restore(s.snap); uart = s.uart; const start = uart.length;
const bps = { 'fffffff0083a89e4': 'setIopStatus', 'fffffff0083a55c8': 'st=1a', 'fffffff0083a56dc': 'st=1b', 'fffffff0083a5914': 'st=[208]', 'fffffff0083a9d7c': 'st=ret', 'fffffff0083b3dd0': 'rollcall-check', 'fffffff0083a9de4': 'fn-a9de4' };
for (const k of Object.keys(bps)) m.addBreakpoint(BigInt('0x' + k));
let last = 0;
while (m.icount < Number(process.argv[3]) && !/panic\(/.test(uart.slice(start))) {
  m.run(5e6);
  if (m.status === 'breakpoint') {
    const pc = m.pc.toString(16), x = m.regs;
    console.log(m.icount, bps[pc], 'x0', x[0].toString(16), 'x1', x[1].toString(16), 'w8', (x[8] & 0xffffffffn).toString(16), 'x19', x[19].toString(16), 'x20', x[20].toString(16), 'lr', x[30].toString(16), 'smclog', m.dev.smc.log.length, JSON.stringify(m.dev.smc.log.slice(-10)));
    m.breakpoints.delete(pc); m.run(1); m.breakpoints.add(pc);
  } else if (m.status !== 'ready') break;
}
console.log('END', m.icount, m.status, uart.slice(start).slice(-200));
