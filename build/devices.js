"use strict";
/*
 * Fake hardware blocks for FakeDevice, attached to a machine by the boot chain.
 * Every address comes from the translator pack. The models are behaviour-level
 * references written from mainline Linux drivers (irq-apple-aic.c,
 * apple-mailbox.c, apple-rtkit, apple nvme) and qemu-t8030; no Apple code.
 *
 * Each device: { name, base, size, read(off, size), write(off, val, size),
 *                snapshot(), restore(s) }.
 */

// ---------------- AIC (Apple Interrupt Controller) ----------------
// Layout (AIC1, as on t8103/t8030):
//   0x0004 INFO (bits 15:0 = number of HW IRQs)   0x2000 WHOAMI
//   0x2004 EVENT: read returns (type << 16 | irq) and auto-masks it; 0 = none.
//          type 1 = HW, type 4 = IPI (irq 1 = other, 2 = self)
//   0x2008 IPI_SEND  0x200C IPI_ACK  0x2024 IPI_MASK_SET  0x2028 IPI_MASK_CLR
//   0x3000 + 4n TARGET_CPU[n]
//   0x4000 SW_SET  0x4080 SW_CLR  0x4100 MASK_SET  0x4180 MASK_CLR  0x4200 HW_STATE
//          (one bit per IRQ, 32 IRQs per word)
function makeAIC(m, base, size, nIrq, log) {
  const words = Math.ceil(nIrq / 32);
  const st = {
    mask: new Uint32Array(words).fill(0xFFFFFFFF),   // every IRQ masked at reset
    sw: new Uint32Array(words), hw: new Uint32Array(words),
    target: new Uint32Array(nIrq),
    ipiPending: 0, ipiMask: 3,                        // bit0 other, bit1 self
  };
  const unknown = new Map();
  function pendingHw() {
    for (let w = 0; w < words; w++) {
      const p = (st.sw[w] | st.hw[w]) & ~st.mask[w];
      if (p) return w * 32 + (31 - Math.clz32(p & -p));
    }
    return -1;
  }
  function update() { m.setIrqPin(pendingHw() >= 0 || (st.ipiPending & ~st.ipiMask) !== 0); }
  const dev = {
    name: "aic", base, size, st,
    unknown,
    raise(irq, level) {                                // device models drive HW lines
      const w = irq >> 5, b = 1 << (irq & 31);
      if (level) st.hw[w] |= b; else st.hw[w] &= ~b;
      update();
    },
    reads: 0, writes: 0,
    read(off) {
      off = Number(off); dev.reads++; dev.rh = dev.rh || new Map(); dev.rh.set(off.toString(16), (dev.rh.get(off.toString(16)) || 0) + 1);
      if (off === 0x0004) return BigInt(nIrq);
      if (off === 0x2000) return 0n;                    // WHOAMI: cpu 0
      if (off === 0x2004) {                             // EVENT (+ auto-mask)
        const ipi = st.ipiPending & ~st.ipiMask;
        if (ipi) { const which = ipi & 1 ? 1 : 2; st.ipiMask |= which; update(); return BigInt((4 << 16) | which); }
        const irq = pendingHw();
        if (irq < 0) return 0n;
        st.mask[irq >> 5] |= 1 << (irq & 31); update(); dev.ev = dev.ev || new Map(); dev.ev.set(irq, (dev.ev.get(irq) || 0) + 1);
        return BigInt((1 << 16) | irq);
      }
      if (off === 0x2024 || off === 0x2028) return BigInt(st.ipiMask);
      if (off >= 0x3000 && off < 0x3000 + 4 * nIrq) return BigInt(st.target[(off - 0x3000) >> 2]);
      const bank = (b0) => (off - b0) >> 2;
      if (off >= 0x4000 && off < 0x4000 + 4 * words) return BigInt(st.sw[bank(0x4000)] >>> 0);
      if (off >= 0x4100 && off < 0x4100 + 4 * words) return BigInt(st.mask[bank(0x4100)] >>> 0);
      if (off >= 0x4180 && off < 0x4180 + 4 * words) return BigInt(st.mask[bank(0x4180)] >>> 0);
      if (off >= 0x4200 && off < 0x4200 + 4 * words) return BigInt(st.hw[bank(0x4200)] >>> 0);
      unknown.set("r" + off.toString(16), (unknown.get("r" + off.toString(16)) || 0) + 1);
      return 0n;
    },
    write(off, val) {
      off = Number(off); dev.writes++; const v = Number(val & 0xFFFFFFFFn) >>> 0;
      dev.wh = dev.wh || new Map(); const hk = (off >> 4 << 4).toString(16); dev.wh.set(hk, (dev.wh.get(hk) || 0) + 1); if (!dev.wl) dev.wl = []; if (off >= 0x4000 || (off >= 0x3600 && off < 0x3700)) dev.wl.push(off.toString(16) + '=' + v.toString(16));
      if (off === 0x2008) { if (v & 0x80000000) st.ipiPending |= 2; if (v & 1) st.ipiPending |= 1; update(); return; }   // IPI_SEND (self / other: one CPU)
      if (off === 0x200C) { st.ipiPending &= ~((v & 1 ? 1 : 0) | (v & 0x80000000 ? 2 : 0)); update(); return; }
      if (off === 0x2024) { st.ipiMask |= (v & 1 ? 1 : 0) | (v & 0x80000000 ? 2 : 0); update(); return; }
      if (off === 0x2028) { st.ipiMask &= ~((v & 1 ? 1 : 0) | (v & 0x80000000 ? 2 : 0)); update(); return; }
      if (off >= 0x3000 && off < 0x3000 + 4 * nIrq) { st.target[(off - 0x3000) >> 2] = v; return; }
      const bank = (b0) => (off - b0) >> 2;
      if (off >= 0x4000 && off < 0x4000 + 4 * words) { st.sw[bank(0x4000)] |= v; update(); return; }
      if (off >= 0x4080 && off < 0x4080 + 4 * words) { st.sw[bank(0x4080)] &= ~v; update(); return; }
      if (off >= 0x4100 && off < 0x4100 + 4 * words) { st.mask[bank(0x4100)] |= v; update(); return; }
      if (off >= 0x4180 && off < 0x4180 + 4 * words) { st.mask[bank(0x4180)] &= ~v; update(); return; }
      unknown.set("w" + off.toString(16), (unknown.get("w" + off.toString(16)) || 0) + 1);
    },
    snapshot() { return { mask: st.mask.slice(), sw: st.sw.slice(), hw: st.hw.slice(), target: st.target.slice(), ipiPending: st.ipiPending, ipiMask: st.ipiMask }; },
    restore(s) { const fit = (dst, src) => dst.set(src.subarray(0, dst.length)); fit(st.mask, s.mask); fit(st.sw, s.sw); fit(st.hw, s.hw); fit(st.target, s.target); st.ipiPending = s.ipiPending; st.ipiMask = s.ipiMask; update(); },
  };
  return dev;
}

// Generic logging window: records every access to a region we have not modelled yet,
// so the kernel's own accesses tell us what the next model must implement.
function makeLogged(name, base, size, initial) {
  const regs = new Map(Object.entries(initial || {}).map(([k, v]) => [Number(k), BigInt(v)]));
  const log = [];
  return {
    name, base, size, log, regs,
    read(off, sz) { const o = Number(off); const v = regs.get(o) || 0n; if (log.length < 4096) log.push(["r", o, sz, v]); return v; },
    write(off, val, sz) { const o = Number(off); regs.set(o, val); if (log.length < 4096) log.push(["w", o, sz, val]); },
    snapshot() { return { regs: [...regs], log: log.slice() }; },
    restore(s) { regs.clear(); for (const [k, v] of Object.entries(initial || {})) regs.set(Number(k), BigInt(v)); for (const [k, v] of s.regs) regs.set(k, v); log.length = 0; log.push(...s.log); },
  };
}

// PMGR (power manager). Power-state registers: software writes the TARGET state in bits 3:0
// and polls the ACTUAL state in bits 7:4 (Asahi/m1n1 pmgr documentation). The block settles
// immediately: a written value reads back with ACTUAL = TARGET. Unwritten registers read 0.
// One model spans every pmgr reg window; accesses are counted per window for diagnosis.
function makePmgr(name, windows, resetValues = {}) {
  const reset = new Map(Object.entries(resetValues).map(([k, v]) => [BigInt(k), BigInt(v)]));
  const regs = new Map(); const counts = new Map(); const log = [];
  const lo = windows.reduce((a, w) => w[0] < a ? w[0] : a, windows[0][0]);
  const hi = windows.reduce((a, w) => w[0] + w[1] > a ? w[0] + w[1] : a, 0n);
  const inWin = a => windows.some(([b, z]) => a >= b && a < b + z);
  return {
    name, base: lo, size: hi - lo, regs, counts, log, claims: inWin,
    read(off, sz) {
      const a = lo + BigInt(off); if (!inWin(a)) return 0n;
      if (!regs.has(a) && reset.has(a)) { const r0 = reset.get(a); counts.set(a, (counts.get(a) || 0) + 1); log.push(['r', Number(a), sz, r0]); if (log.length > 4096) log.shift(); return r0; }
      const v = regs.get(a) || 0n;
      const r = (v & ~0xF0n) | ((v & 0xFn) << 4n);
      counts.set(a, (counts.get(a) || 0) + 1); log.push(['r', Number(a), sz, r]); if (log.length > 4096) log.shift();
      return r;
    },
    write(off, val, sz) {
      const a = lo + BigInt(off); if (!inWin(a)) return;
      regs.set(a, val); counts.set(a, (counts.get(a) || 0) + 1); log.push(['w', Number(a), sz, val]); if (log.length > 4096) log.shift();
    },
    snapshot() { return { regs: [...regs] }; },
    restore(s) { regs.clear(); for (const [k, v] of s.regs) regs.set(k, v); },
  };
}


// ---------------- ASC IOP (ANS2) with RTKit, played by the emulator (frontier 49) ----------------
// iBoot leaves the ANS IOP running (auto-boot). The emulator is the IOP: there is no firmware.
// ASC registers (mainline apple-mailbox / apple-rtkit, behaviour reference only):
//   +0x44 CPU_CONTROL (bit 4 RUN; reads as running)
//   mailbox at +0x8000: A2I_CTRL +0x110, I2A_CTRL +0x114 (bit16 FULL, bit17 EMPTY),
//   A2I_SEND0/1 +0x800/+0x808, I2A_RECV0/1 +0x830/+0x838 (reading RECV1 pops).
// RTKit management endpoint 0, type in msg bits 59:52: HELLO 1 / HELLO_REPLY 2 / STARTEP 5 /
// SET_IOP_PWR 6 / IOP_PWR_ACK 7 / EPMAP 8 / AP_PWR 0xb. The I2A-not-empty line is a level IRQ.
function makeAscIop(m, aic, base, size, irq, opts = {}) {
  const q = [];                                  // IOP -> AP messages: [msg, ep]
  const log = []; const regs = new Map();
  const appEps = opts.appEps || [0x20, 0x21];
  const st = { shook: false, pendingPwr: null };   // RTKit handshake state
  // Control-register offsets (pack data): ascwrap-v2 polls 0x810c, one generation below M1's 0x8110/0x8114.
  const A2I_CTRL = opts.a2iCtrl ?? 0x8110, I2A_CTRL = opts.i2aCtrl ?? 0x8114;
  const L = (...a) => { log.push(a); if (log.length > 4096) log.shift(); };
  const T = (type, rest = 0n) => (BigInt(type) << 52n) | rest;
  const push = (msg, ep) => { q.push([msg, BigInt(ep)]); L('i2a', msg.toString(16), ep); aic.raise(irq, 1); };
  if (opts.helloAtReset !== false) push(T(1, (11n << 16n) | 11n), 0);       // pending HELLO (min 11, max 11)
  function ap2iop(msg, ep) {
    L('a2i', msg.toString(16), Number(ep));
    if (ep !== 0n) { if (opts.onApp) opts.onApp(msg, ep, push); return; }   // app endpoints: the node's application model, if any
    const type = Number((msg >> 52n) & 0xFFn);
    if (type === 8) {                                                         // EPMAP reply (final): handshake complete
      if ((msg >> 51n) & 1n) {
        st.shook = true;
        if (st.pendingPwr !== null) { push(T(7, st.pendingPwr), 0); st.pendingPwr = null; }   // deferred SET_IOP_PWR ack
        else if (opts.pwrAckAfterEpmap !== false) push(T(7, 0x20n), 0);                       // IOP reports power ON (H-PWRACK)
      }
    }
    else if (type === 2) {                                                    // HELLO_REPLY -> EPMAP
      let bitmap = 0n; for (const e of appEps) bitmap |= 1n << BigInt(e - 32);
      push(T(8, (1n << 51n) | (1n << 32n) | bitmap), 0);                      // base 1 (eps 32..63), LAST
    } else if (type === 6) {                                                  // IOP power state: acked at once once the
      if (st.shook) push(T(7, msg & 0xFFFFn), 0);                             // handshake is done; during it the ack waits
      else st.pendingPwr = msg & 0xFFFFn;                                     // for the final EPMAP reply (the AP's queue
    }                                                                         // runs PWR_ACK -> status 8 before EPMAP's roll call)
    else if (type === 0xb) push(T(0xb, msg & 0xFFFFn), 0);                    // AP power state ack
    else if (type === 3) push(T(4, msg & ((1n << 52n) - 1n)), 0);              // management ping -> ping ack, payload echoed (r6)
  }
  const dev = {
    name: "asc-iop", base, size, log, q, st,
    read(off) {
      off = Number(off);
      let v = 0n;
      if (off === 0x44) v = 0x10n;
      else if (off === A2I_CTRL) v = (1n << 17n) | ((regs.get(off) || 0n) & 1n);                        // inbox: empty (consumed at once)
      else if (off === I2A_CTRL) v = (q.length ? BigInt(Math.min(q.length, 15)) << 20n : (1n << 17n)) | ((regs.get(off) || 0n) & 1n);   // outbox: count 23:20, EMPTY 17, enable 0 (AppleA7IOP read path)
      else if (off === 0x8830) v = q.length ? q[0][0] : 0n;
      else if (off === 0x8838) { v = q.length ? (q[0][1] | (BigInt(Math.min(q.length, 15)) << 52n)) : 0n; if (q.length) { q.shift(); if (!q.length) aic.raise(irq, 0); } }   // RECV1: ep | remaining count in bits 55:52 (word-3 bits 23:20)
      else v = regs.get(off) || 0n;
      L('r', off.toString(16), v.toString(16)); return v;
    },
    write(off, val) {
      off = Number(off); L('w', off.toString(16), val.toString(16)); regs.set(off, val);
      if (off === 0x8808) ap2iop(regs.get(0x8800) || 0n, val);
    },
    afterRestore() { aic.raise(irq, q.length ? 1 : 0); },
    snapshot() { return { q: q.slice(), regs: [...regs], st: Object.assign({}, st) }; },
    restore(s) { q.length = 0; q.push(...s.q); if (s.st) Object.assign(st, s.st); regs.clear(); for (const [k, v] of s.regs) regs.set(k, v); aic.raise(irq, q.length ? 1 : 0); },
  };
  return dev;
}

// ---------------- NVMe controller (ANS2 NVMe block, ans reg window 3) ----------------
// Standard NVMe 1.x register file + Apple's linear submission queue (mainline Linux apple
// nvme as behaviour reference). Commands are fetched from guest RAM (physical addresses: the
// SART maps physical ranges), completions written back with the phase bit, and a level
// interrupt is held while completions are unconsumed. Backing store: read-only; reads of an
// absent image return zeros. Every register access is logged.
function makeNvme(m, aic, base, size, irq, opts = {}) {
  const regs = new Map(Object.entries(opts.resets || {}).map(([k, v]) => [Number(k), BigInt(v)]));
  const log = [];
  const L = (...a) => { const last = log[log.length - 1]; if (last && last.slice(0, 3).join() === a.slice(0, 3).join()) { last[3] = (last[3] || 1) + 1; return; } if (log.length < 6000) log.push(a); };
  const lbaShift = 12, blocks = BigInt(opts.blocks || 2071238);
  const readBlocks = opts.read || ((lba, n) => new Uint8Array(n << lbaShift));
  const st = { asqTail: 0, ioSq: {}, ioCq: {}, cq: {}, sqHead: {} };     // cq[id] = {base, size, tail, phase, head}
  let intMask = 0, pending = false;   // (re-derived on restore from the queues)
  const line = () => aic.raise(irq, pending && !(intMask & 1) ? 1 : 0);   // H-INTMS: INTMS/INTMC gate the vector
  const pageSize = () => 1 << (12 + Number(((regs.get(0x14) || 0n) >> 7n) & 0xFn));
  const rd64 = a => m.readPhys(a, 8), wr = (a, v, n) => m.writePhys(a, v, n);
  function dmaWrite(prp1, prp2, data) {               // PRP list copy into guest memory
    const ps = pageSize(); let off = 0, addr = prp1, idx = 0, list = prp2;
    const pages = [];
    let first = ps - Number(prp1 % BigInt(ps)); pages.push([prp1, Math.min(first, data.length)]);
    let left = data.length - Math.min(first, data.length);
    if (left > 0 && left <= ps) pages.push([prp2, left]);
    else while (left > 0) { const p = rd64(list + BigInt(idx * 8)); idx++; const n = Math.min(ps, left); pages.push([p, n]); left -= n; if (idx === ps / 8 - 1 && left > 0) { list = rd64(list + BigInt(idx * 8)); idx = 0; } }
    for (const [pa, n] of pages) { for (let i = 0; i < n; i++) wr(pa + BigInt(i), BigInt(data[off + i]), 1); off += n; }
  }
  function dmaRead(prp1, prp2, len) {                // PRP list copy out of guest memory
    const ps = pageSize(), data = new Uint8Array(len); let off = 0, idx = 0, list = prp2;
    const pages = []; const first = ps - Number(prp1 % BigInt(ps)); pages.push([prp1, Math.min(first, len)]);
    let left = len - Math.min(first, len);
    if (left > 0 && left <= ps) pages.push([prp2, left]);
    else while (left > 0) { const p = rd64(list + BigInt(idx * 8)); idx++; const n = Math.min(ps, left); pages.push([p, n]); left -= n; if (idx === ps / 8 - 1 && left > 0) { list = rd64(list + BigInt(idx * 8)); idx = 0; } }
    for (const [pa, n] of pages) { for (let i = 0; i < n; i++) data[off + i] = Number(m.readPhys(pa + BigInt(i), 1)); off += n; }
    return data;
  }
  function identifyCtrl() {
    const b = new Uint8Array(4096), dv = new DataView(b.buffer);
    dv.setUint16(0, 0x106b, true);                                   // VID Apple
    const put = (o, str, n) => { for (let i = 0; i < n; i++) b[o + i] = i < str.length ? str.charCodeAt(i) : 0x20; };
    put(4, "FAKEDEVICE0000000001", 20); put(24, "APPLE SSD AP0128N (emulated)", 40); put(64, "1.0", 8);
    b[77] = 8;                                                        // MDTS 2^8 pages = 1 MiB (r12: block layer issues 256 KiB requests; PRP buffer = 8<<MDTS)
    dv.setUint32(80, 0x00010300, true);                               // VER 1.3
    b[512] = 0x66; b[513] = 0x44;                                     // SQES / CQES
    dv.setUint32(516, (opts.namespaces || [1]).length, true);         // NN
    return b;
  }
  function identifyNs(nsid) {
    const b = new Uint8Array(4096), dv = new DataView(b.buffer);
    const nb = nsid === 1 ? blocks : 256n;
    dv.setBigUint64(0, nb, true); dv.setBigUint64(8, nb, true); dv.setBigUint64(16, nb, true);
    b[26] = 0; dv.setUint32(128, lbaShift << 16, true);              // FLBAS 0, LBAF0: 4 KiB
    return b;
  }
  function complete(cqid, sqid, cid, status, result = 0) {
    const cq = st.cq[cqid]; if (!cq) { L('nocq', cqid); return; }
    const e = cq.base + BigInt(cq.tail * 16);
    wr(e, BigInt(result >>> 0), 4); wr(e + 4n, 0n, 4);
    wr(e + 8n, BigInt((st.sqHead[sqid] || 0) | (sqid << 16)), 4);
    wr(e + 12n, BigInt((cid & 0xFFFF) | (cq.phase << 16) | ((status & 0x7FFF) << 17)), 4);
    cq.tail++; if (cq.tail >= cq.size) { cq.tail = 0; cq.phase ^= 1; }
    pending = true; line();
  }
  function exec(sqid, entry) {
    const opc = Number(m.readPhys(entry, 1)), cid = Number((m.readPhys(entry, 4) >> 16n) & 0xFFFFn);
    const nsid = Number(m.readPhys(entry + 4n, 4)), prp1 = rd64(entry + 24n), prp2 = rd64(entry + 32n);
    const cdw10 = Number(m.readPhys(entry + 40n, 4)), cdw11 = Number(m.readPhys(entry + 44n, 4)), cdw12 = Number(m.readPhys(entry + 48n, 4));
    L('cmd', sqid, opc.toString(16), cid, nsid, cdw10.toString(16), cdw11.toString(16));
    const cqid = sqid === 0 ? 0 : (st.ioSq[sqid] || {}).cq || 1;
    let status = 0, result = 0;
    if (sqid === 0) {
      if (opc === 0x06) {                                            // Identify
        const cns = cdw10 & 0xFF;
        if (cns === 1) dmaWrite(prp1, prp2, identifyCtrl());
        else if (cns === 0) dmaWrite(prp1, prp2, identifyNs(nsid));
        else if (cns === 2) { const b = new Uint8Array(4096), dv = new DataView(b.buffer); (opts.namespaces || [1]).forEach((n, i) => dv.setUint32(i * 4, n, true)); dmaWrite(prp1, prp2, b); }
        else dmaWrite(prp1, prp2, new Uint8Array(4096));
      } else if (opc === 0x09 || opc === 0x0A) { if ((cdw10 & 0xFF) === 7) result = 0x00000000; }   // Set/Get Features (1 IO queue pair)
      else if (opc === 0x05) st.cq[cdw10 & 0xFFFF] = { base: prp1, size: (cdw10 >>> 16) + 1, tail: 0, phase: 1 };   // Create IO CQ
      else if (opc === 0x01) st.ioSq[cdw10 & 0xFFFF] = { base: prp1, size: (cdw10 >>> 16) + 1, cq: cdw11 >>> 16, tail: 0, head: 0 };  // Create IO SQ
      else if (opc === 0x02) dmaWrite(prp1, prp2, new Uint8Array(4 * ((((cdw10 >>> 16) & 0xFFF) + 1))));   // Get Log Page: zeros
      // Delete queues, Abort, AER, vendor (>= 0xC0): accepted
    } else {
      if (opc === 0x02) {                                            // Read
        const slba = rd64(entry + 40n), nlb = (cdw12 & 0xFFFF) + 1;
        dmaWrite(prp1, prp2, nsid === 1 ? readBlocks(slba, nlb) : new Uint8Array(nlb << lbaShift));
      } else if (opc === 0x01) {                                     // Write: into the copy-on-write overlay (ns1), else refused
        const slba = rd64(entry + 40n), nlb = (cdw12 & 0xFFFF) + 1;
        if (nsid === 1 && opts.write) opts.write(slba, dmaRead(prp1, prp2, nlb << lbaShift)); else status = (0x2 << 8);
      }
      else if (opc === 0x00) {}                                      // Flush
    }
    complete(cqid, sqid, cid, status, result);
  }
  function admin(tail) {                                             // standard doorbell: process ASQ up to tail
    const asq = regs.get(0x28) || 0n, n = Number(((regs.get(0x24) || 0n) & 0xFFFn)) + 1;
    while (st.asqTail !== tail) { st.sqHead[0] = (st.asqTail + 1) % n; exec(0, asq + BigInt(st.asqTail * 64)); st.asqTail = (st.asqTail + 1) % n; }
  }
  const dev = {
    name: "nvme", base, size, log, regs, st,
    read(off, sz) {
      off = Number(off); let v;
      if (off === 0x0) v = 0xFFn | (1n << 16n) | (0x20n << 24n) | (1n << 37n);   // CAP: MQES 255, CQR, TO 16 s, CSS NVM
      else if (off === 0x4) v = (0x20n) | (1n << 5n);                             // CAP high word (CSS bit 37 -> bit 5)
      else if (off === 0x8) v = 0x00010300n;                                       // VS 1.3
      else if (off === 0x1c) { const cc = regs.get(0x14) || 0n; v = (cc & 1n) | (((cc >> 14n) & 3n) ? (2n << 2n) : 0n); }   // CSTS: RDY = CC.EN, SHST
      else v = regs.get(off) || 0n;
      L('r', off.toString(16), v.toString(16)); return v;
    },
    write(off, val, sz) {
      off = Number(off); L('w', off.toString(16), val.toString(16)); regs.set(off, val);
      if (off === 0x0c) { intMask |= Number(val & 0xFFFFFFFFn); line(); return; }
      if (off === 0x10) { intMask &= ~Number(val & 0xFFFFFFFFn); line(); return; }
      if (off === 0x14 && (val & 1n)) { st.asqTail = 0; st.cq[0] = { base: regs.get(0x30) || 0n, size: Number(((regs.get(0x24) || 0n) >> 16n) & 0xFFFn) + 1, tail: 0, phase: 1 }; }
      else if (off === 0x1000) admin(Number(val & 0xFFFFn));                          // admin SQ tail doorbell
      else if (off === 0x2490c) exec(0, (regs.get(0x28) || 0n) + (val & 0xFFn) * 64n);            // linear admin SQ: tag
      else if (off === 0x24910) { const sq = st.ioSq[1]; if (sq) { st.sqHead[1] = Number(val & 0xFFn); exec(1, sq.base + (val & 0xFFn) * 64n); } }   // linear IO SQ: tag
      else if (off >= 0x1004 && off < 0x1100 && ((off - 0x1004) % 8) === 0) {        // CQ head doorbells
        const id = (off - 0x1004) / 8, cq = st.cq[id]; if (cq) cq.head = Number(val);
        if (Object.values(st.cq).every(c => c.head === undefined || c.head === c.tail)) { pending = false; line(); }
      } else if (off >= 0x1008 && off < 0x1100 && ((off - 0x1008) % 8) === 0) {        // IO SQ tail doorbells
        const id = (off - 0x1000) / 8, sq = st.ioSq[id];
        if (sq) while (sq.tail !== Number(val)) { st.sqHead[id] = (sq.tail + 1) % sq.size; exec(id, sq.base + BigInt(sq.tail * 64)); sq.tail = (sq.tail + 1) % sq.size; }
      }
    },
    snapshot() { return { regs: [...regs], st: JSON.parse(JSON.stringify(st, (k, v) => typeof v === 'bigint' ? 'B' + v : v)) }; },
    restore(s) { regs.clear(); for (const [k, v] of Object.entries(opts.resets || {})) regs.set(Number(k), BigInt(v)); for (const [k, v] of s.regs) regs.set(k, v); if (s.st) { const r = JSON.parse(JSON.stringify(s.st), (k, v) => typeof v === 'string' && /^B\d+$/.test(v) ? BigInt(v.slice(1)) : v); for (const k of Object.keys(st)) st[k] = r[k] ?? st[k]; } },
  };
  return dev;
}

// ---------------- SIO application endpoint (SmartIO) ----------------
// Message layout (AppleSmartIO2 / mainline apple-sio, behaviour reference): EP 7:0, TAG 13:8,
// TYPE 23:16, PARAM 31:24, DATA 63:32. START (2) -> STARTED (0x67) with the protocol version in
// DATA; any other command -> ACK (0x65), same TAG/EP (pack.sioModel.asio, stage-5 f341-f368).
function sioApp(version = 9) {
  return (msg, ep, push) => {
    const type = Number((msg >> 16n) & 0xFFn), keep = msg & 0xFF3Fn;
    if (type === 2) push(keep | (0x67n << 16n) | (BigInt(version) << 32n), ep);
    else push(keep | (0x65n << 16n), ep);
  };
}

// ---------------- SMC application endpoint ----------------
// Message layout (mainline macsmc-rtkit, behaviour reference): MSG 7:0, ID 15:12, SIZE 23:16,
// WSIZE 31:24, DATA 63:32. INITIALIZE (0x17) answers with the key-payload SRAM base. Every
// other key command is logged unanswered (pack.smcModel, f375 frontier).
function smcApp(sramBase, log) {
  return (msg, ep, push) => {
    const op = Number(msg & 0xFFn);
    if (op === 0x17) push(BigInt(sramBase), ep);
    else {                                                    // key commands: the model holds no keys yet —
      log.push(['smc-key', op.toString(16), ((msg >> 32n) & 0xFFFFFFFFn).toString(16)]);
      push((msg & 0xF000n) | 0x84n, ep);                      // answer SMC key-not-found, ID echoed (r7)
    }
  };
}

// Plain RAM window outside DRAM (SMC key-payload SRAM).
function makeSram(name, base, size) {
  const mem = new Uint8Array(Number(size));
  return {
    name, base, size, mem,
    read(off, sz) { let v = 0n; for (let i = sz - 1; i >= 0; i--) v = (v << 8n) | BigInt(mem[Number(off) + i]); return v; },
    write(off, val, sz) { for (let i = 0; i < sz; i++) { mem[Number(off) + i] = Number(val & 0xFFn); val >>= 8n; } },
    snapshot() { return { mem: mem.slice() }; },
    restore(s) { mem.set(s.mem); },
  };
}

// ---------------- AES engine (AppleS8000AESAccelerator) ----------------
// Register window: stored-value RAM except the engine contract.
//  +0x18 IntStatus (W1C)  +0x1c IntEnable  +0x200 command FIFO  +0x30 flag FIFO (read pops a
//  completed FLAG code; 0x100 = empty).
// Command FIFO: commands are parsed by the top nibble (KEY 1, IV 2 + 4 words, DATA 5 + 3 words,
// STORE_IV 6 + 1 word, FLAG 8). IntStatus bit0 = FIFO has room (f397/f398); a FLAG with
// bit27 (send IRQ) queues its code (bits 7:0) and sets IntStatus bit5 (r9: the driver's
// completion path, …91e01c8 tbnz w20,#5 → …91e1b50 reads +0x30). Level IRQ = IntStatus & IntEnable.
// DATA commands are counted, not yet executed (no DART DMA model yet) — logged.
function makeAes(aic, base, size, irq, resets) {
  const d = makeLogged('aes', base, size, resets);
  const r0 = d.read.bind(d), w0 = d.write.bind(d);
  const st = { pend: [], flags: [], stats: { cmds: 0, data: 0, flags: 0 } };
  const LEN = { 1: 1, 2: 5, 5: 4, 6: 2, 8: 1 };
  const line = () => aic.raise(irq, ((d.regs.get(0x18) || 0n) & (d.regs.get(0x1c) ?? 0xFFFFFFFFn)) ? 1 : 0);
  const setStat = bits => { d.regs.set(0x18, (d.regs.get(0x18) || 0n) | bits); line(); };
  function cmd(words) {
    const op = words[0] >>> 28; st.stats.cmds++;
    if (op === 5) st.stats.data++;
    if (op === 8) { st.stats.flags++; if (words[0] & (1 << 27)) { st.flags.push(words[0] & 0xFF); setStat(0x20n); } }
  }
  d.write = (off, val, sz) => {
    const o = Number(off);
    if (o === 0x18) { d.regs.set(0x18, (d.regs.get(0x18) || 0n) & ~val); if (d.log.length < 4096) d.log.push(['w', o, sz, val]); line(); return; }
    w0(off, val, sz);
    if (o === 0x1c) { line(); return; }
    if (o === 0x200) {
      const w = Number(val & 0xFFFFFFFFn) >>> 0; st.pend.push(w);
      const need = LEN[st.pend[0] >>> 28] || 1;
      if (st.pend.length >= need) { cmd(st.pend.splice(0, need)); }
      setStat(1n);                                            // FIFO has room again
    }
  };
  d.read = (off, sz) => {
    if (Number(off) === 0x30) { const v = st.flags.length ? BigInt(st.flags.shift()) : 0x100n; if (d.log.length < 4096) d.log.push(['r', 0x30, sz, v]); return v; }
    if (Number(off) === 0x24) return 0x2n;   // FIFO status: commands execute synchronously -> level 0, bit1 EMPTY (r10)
    return r0(off, sz);
  };
  d.st = st;
  const snap0 = d.snapshot, rest0 = d.restore;
  d.snapshot = () => Object.assign(snap0(), { aes: JSON.parse(JSON.stringify(st)) });
  d.restore = s => { rest0(s); if (s.aes) Object.assign(st, s.aes); };
  d.afterRestore = line;
  return d;
}

// ---------------- Disk image backing: read-only image + copy-on-write overlay ----------------
// The image is never opened writable. Writes land in a sparse in-memory overlay keyed by block;
// the overlay can be saved to / loaded from its own file (overlay persistence across boots).
function makeCowDisk(path, lbaShift = 12) {
  const fs = require('fs');
  const fd = path && fs.existsSync(path) ? fs.openSync(path, 'r') : null;
  const bs = 1 << lbaShift;
  const blocks = fd !== null ? Math.floor(fs.fstatSync(fd).size / bs) : 0;
  const ov = new Map();
  const stats = { reads: 0, writes: 0, writeBlocks: 0 };
  return {
    blocks, ov, stats,
    read(lba, n) {
      stats.reads++;
      const out = new Uint8Array(n * bs); const first = Number(lba);
      for (let i = 0; i < n; i++) {
        const b = ov.get(first + i);
        if (b) out.set(b, i * bs);
        else if (fd !== null && first + i < blocks) fs.readSync(fd, out, i * bs, bs, (first + i) * bs);
      }
      return out;
    },
    write(lba, data) {
      stats.writes++; const first = Number(lba);
      for (let i = 0; i * bs < data.length; i++) { ov.set(first + i, data.slice(i * bs, (i + 1) * bs)); stats.writeBlocks++; }
    },
    saveOverlay(file) { const parts = []; for (const [k, v] of [...ov].sort((a, b) => a[0] - b[0])) { const h = Buffer.alloc(8); h.writeBigUInt64LE(BigInt(k)); parts.push(h, Buffer.from(v)); } fs.writeFileSync(file, Buffer.concat(parts)); },
    loadOverlay(file) { const b = fs.readFileSync(file); for (let o = 0; o + 8 + bs <= b.length; o += 8 + bs) ov.set(Number(b.readBigUInt64LE(o)), new Uint8Array(b.subarray(o + 8, o + 8 + bs))); },
    snapshot() { return { ov: [...ov] }; },
    restore(s) { ov.clear(); for (const [k, v] of s.ov) ov.set(k, v); },
  };
}

// GUID partition table in front of the APFS container image (r11). Partition 1 = container, LBA-relative shift `first`.
function crc32(b) { let c = ~0; for (let i = 0; i < b.length; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return (~c) >>> 0; }
function guidBytes(g) { const h = g.replace(/-/g, ''); const b = Buffer.from(h, 'hex'); const o = Buffer.alloc(16);
  o.writeUInt32LE(b.readUInt32BE(0), 0); o.writeUInt16LE(b.readUInt16BE(4), 4); o.writeUInt16LE(b.readUInt16BE(6), 6); b.copy(o, 8, 8, 16); return o; }
function makeGptDisk(inner, gpt, lbaShift = 12) {
  const bs = 1 << lbaShift, first = gpt.firstLba || 6, nEnt = 128, entSz = 128, entBlocks = (nEnt * entSz) / bs;
  const blocks = first + inner.blocks + entBlocks + 1, last = blocks - 1;
  const ents = Buffer.alloc(nEnt * entSz);
  guidBytes(gpt.typeGuid).copy(ents, 0); guidBytes(gpt.partGuid).copy(ents, 16);
  ents.writeBigUInt64LE(BigInt(first), 32); ents.writeBigUInt64LE(BigInt(first + inner.blocks - 1), 40);
  Buffer.from(gpt.name || 'Container', 'utf16le').copy(ents, 56, 0, 72);
  const entCrc = crc32(ents);
  const hdr = (self, alt, entLba) => { const h = Buffer.alloc(bs); h.write('EFI PART', 0, 'latin1'); h.writeUInt32LE(0x00010000, 8); h.writeUInt32LE(92, 12);
    h.writeBigUInt64LE(BigInt(self), 24); h.writeBigUInt64LE(BigInt(alt), 32);
    h.writeBigUInt64LE(BigInt(first), 40); h.writeBigUInt64LE(BigInt(last - entBlocks - 1), 48); guidBytes(gpt.diskGuid).copy(h, 56);
    h.writeBigUInt64LE(BigInt(entLba), 72); h.writeUInt32LE(nEnt, 80); h.writeUInt32LE(entSz, 84); h.writeUInt32LE(entCrc, 88);
    h.writeUInt32LE(crc32(h.subarray(0, 92)), 16); return h; };
  const pmbr = Buffer.alloc(bs); pmbr[446 + 4] = 0xEE; pmbr.writeUInt32LE(1, 446 + 8); pmbr.writeUInt32LE(Math.min(blocks - 1, 0xFFFFFFFF), 446 + 12);
  pmbr[446 + 1] = 0; pmbr[446 + 2] = 2; pmbr[446 + 5] = 0xFF; pmbr[446 + 6] = 0xFF; pmbr[446 + 7] = 0xFF; pmbr[510] = 0x55; pmbr[511] = 0xAA;
  const meta = new Map(); meta.set(0, pmbr); meta.set(1, hdr(1, last, 2));
  for (let i = 0; i < entBlocks; i++) { meta.set(2 + i, ents.subarray(i * bs, (i + 1) * bs)); meta.set(last - entBlocks + i, ents.subarray(i * bs, (i + 1) * bs)); }
  meta.set(last, hdr(last, 1, last - entBlocks));
  const stats = inner.stats;
  return Object.assign(Object.create(inner), {
    blocks, stats,
    read(lba, n) { const out = new Uint8Array(n * bs); const f = Number(lba);
      for (let i = 0; i < n; i++) { const b = f + i; if (meta.has(b)) out.set(meta.get(b), i * bs);
        else if (b >= first && b < first + inner.blocks) { let j = 1; while (i + j < n && f + i + j < first + inner.blocks && !meta.has(f + i + j)) j++; out.set(inner.read(b - first, j), i * bs); i += j - 1; } }
      return out; },
    write(lba, data) { const f = Number(lba); for (let i = 0; i * bs < data.length; i++) { const b = f + i, blk = data.slice(i * bs, (i + 1) * bs);
      if (b >= first && b < first + inner.blocks) inner.write(b - first, blk); else meta.set(b, blk); } },
  });
}

function nodeRegs(pack, name, armIoBase) {
  const n = (pack.armIoMirror || []).find(x => x.name === name); if (!n) return null;
  const b = Buffer.from((n.props.find(p => p.name === 'reg') || {}).hex || '', 'hex');
  const out = []; for (let i = 0; i + 16 <= b.length; i += 16) out.push([armIoBase + b.readBigUInt64LE(i), b.readBigUInt64LE(i + 8)]);
  return out;
}

function attachDevices(m, pack, log = () => {}, opts = {}) {
  const armIoBase = BigInt(pack.armIo.regAddress);
  const out = {};
  const claimed = new Set();                      // "node#idx" windows owned by a model
  if (pack.aic) { out.aic = makeAIC(m, armIoBase + BigInt(pack.aic.regOffset), BigInt(pack.aic.regSize), pack.aic.numIrqs || 896, log); m.addDevice(out.aic); }
  const resets = (pack.iopModel || {}).windowResets || {};
  // RTKit IOPs played by the emulator: ANS (iopModel), SIO, PMP, SMC, SEP — same transport.
  const iops = [['iop', pack.iopModel], ['sio', pack.sioModel], ['pmp', pack.pmpModel], ['smc', pack.smcModel], ['sep', pack.sepModel]];
  for (const [key, cfg] of iops) {
    if (!cfg || !out.aic) continue;
    const r = nodeRegs(pack, cfg.node, armIoBase); if (!r) continue;
    const o = Object.assign({}, cfg);
    if (key === 'sio' && cfg.asio) o.onApp = sioApp();
    if (key === 'smc' && cfg.smcApp) { const lg = []; o.onApp = smcApp(cfg.sramAddr || (cfg.sram || {}).base, lg); o.appLog = lg; }
    out[key] = makeAscIop(m, out.aic, r[0][0], r[0][1], cfg.mailboxIrq, o);
    out[key].name = 'iop-' + cfg.node; out[key].appLog = o.appLog;
    m.addDevice(out[key]); claimed.add(cfg.node + '#0');
  }
  if (pack.smcModel && pack.smcModel.sram) { out.smcSram = makeSram('smc-sram', BigInt(pack.smcModel.sram.base), BigInt(pack.smcModel.sram.size)); m.addDevice(out.smcSram); }
  if (pack.aesModel && out.aic) {
    const r = nodeRegs(pack, 'aes', armIoBase);
    if (r) { out.aes = makeAes(out.aic, r[0][0], r[0][1], pack.aesModel.irq, resets['aes#0']); m.addDevice(out.aes); claimed.add('aes#0'); }
  }
  if (pack.nvmeModel && out.aic) {
    const nm = pack.nvmeModel, r = nodeRegs(pack, nm.node, armIoBase), w = nm.window ?? nm.regIndex;
    const imgPath = opts.image !== undefined ? opts.image : (nm.image ? require('path').join(__dirname, '..', nm.image) : null);
    const disk = makeCowDisk(imgPath);
    if (opts.overlay && require('fs').existsSync(opts.overlay)) disk.loadOverlay(opts.overlay);
    out.disk = disk;
    const media = nm.gpt ? makeGptDisk(disk, nm.gpt) : disk;
    out.nvme = makeNvme(m, out.aic, r[w][0], r[w][1], nm.irq, Object.assign({}, nm, { blocks: media.blocks || nm.blocks, read: media.read.bind(media), write: nm.cow ? media.write.bind(media) : null }));
    m.addDevice(out.nvme); claimed.add(nm.node + '#' + w);
  }
  // Every other reg window of every mirrored node is a logged window until a model claims it.
  for (const n of pack.armIoMirror || []) {
    const regs = nodeRegs(pack, n.name, armIoBase);
    if (n.name === 'pmgr') { out.pmgr = makePmgr('pmgr', regs, (pack.pmgrModel || {}).resetValues); m.addDevice(out.pmgr); continue; }
    regs.forEach(([a, s], i) => {
      const key = n.name + '#' + i; if (claimed.has(key)) return;
      const d = makeLogged(key, a, s, resets[key]); out[key] = d; m.addDevice(d);
    });
  }
  return out;
}

if (typeof module !== "undefined") module.exports = { attachDevices, makeAIC, makeLogged, makeAscIop, makeNvme, makeCowDisk, makeGptDisk };
