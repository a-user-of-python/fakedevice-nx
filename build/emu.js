"use strict";
/*
 * FakeDevice — a light ARM64 (AArch64) interpreter + fake iPhone hardware,
 * built to run the real iOS kernel (XNU) unconverted in a browser tab.
 *
 * Stage 1: integer ARMv8 subset, paged RAM, Apple-style UART (t8030 map),
 * stub MMIO elsewhere, system-register stubs. Anything unimplemented stops
 * the machine with a fault readout (PC + raw word) — that readout is the
 * work list for the next stage.
 */
const M64 = 0xFFFFFFFFFFFFFFFFn;
const M128 = (1n << 128n) - 1n;
const DRAM_BASE = 0x800000000n;
const DRAM_END = 0x1000000000n;
const UART_BASE = 0x235200000n;            // t8030 (iPhone 11) UART0
const UART_UTRSTAT = 0x10n, UART_UTXH = 0x20n, UART_URXH = 0x24n;

function createMachine(onUart, onLog, opts = {}) {
  const pages = new Map();
  const x = new Array(31).fill(0n);
  const v = new Array(32).fill(0n);          // AdvSIMD/FP registers, 128-bit each
  let sp = 0n, pc = 0n;
  // SPSel banking (H-SPSEL): `sp` is always the LIVE stack pointer; spAlt holds the other one.
  // spsel=1 -> live is SP_EL1 (spAlt = SP_EL0); spsel=0 -> live is SP_EL0 (spAlt = SP_EL1).
  // XNU runs kernel threads on SP_EL0 (13 "msr SPSel, #0" sites) and takes exceptions on SP_EL1;
  // the PPL trampoline depends on the switch. Before this, one shared SP made every PPL return
  // leave the kernel on the PPL stack (retab with LR=0 at 0xFFFFFFF007BD6A58).
  let spsel = 1, spAlt = 0n;
  let curEl = 1;   // current exception level of the executed context (f491: exception
                   // class, SPSR M bits and the vector group all depend on whether the
                   // interrupted context was EL0 or EL1; ERET/GEXIT set it from SPSR)
  function setSpsel(n) { if (n !== spsel) { const t = sp; sp = spAlt; spAlt = t; spsel = n; } }
  let N = 0, Z = 0, C = 0, V = 0;
  let icount = 0;
  let status = "ready";                    // ready|halted|trap|undefined|wfi
  let trapInfo = "";
  let mmuOn = false;
  const sysregs = new Map();
  const GXF_BANKED = ["3,0,4,0,1", "3,0,4,0,0", "3,0,5,2,0", "3,0,6,0,0", "3,0,12,0,0"];   // ELR SPSR ESR FAR VBAR
  const gxfBank = new Map();               // the bank NOT currently live (GL1 while at EL1, EL1 while in GL1)
  let inGL = false, gxfEnters = 0;
  const uartRxQueue = [];                  // bytes the backdoor typed "into" the fake phone's serial port
  const tlb = new Map();                   // VA 4K-slice -> PA slice base, valid while the MMU is on
  const mmioLog = new Map();
  const breakpoints = new Set();           // PC values (hex strings) — backdoor
  const pcRing = new Array(64).fill(0n);   // last PCs, for fault readouts
  // Interrupt model (H-IRQ): PSTATE.DAIF (bits 9:6 as in SPSR), the CPU's IRQ input pin (driven
  // by the AIC device model), the virtual timer as an FIQ source (Apple routes timers to FIQ),
  // and idle time: WFI with nothing pending lets virtual time jump to the next timer deadline.
  // idleSkip counts those skipped ticks/tpi so icount stays an honest instruction count.
  // H-CLOCK: tpi is a pack constant (pack.timing.ticksPerInsn, default 41) —
  // the generic-timer rate in ticks per retired instruction. 41 made 60 s of kernel time pass
  // in only ~35M instructions, too little for BSD to publish IOBSD; a lower ratio gives the
  // kernel more instructions per unit of kernel time (WFI idle-skip still jumps sleeping waits).
  let tpi = BigInt(opts.ticksPerInsn || 41);
  let daif = 0x3C0, irqPin = false, idleSkip = 0, fireAtVt = Infinity, asyncCount = 0;
  let cntvDeadline = null;                 // frontier 20: CNTV compare value (ticks) once TVAL/CVAL is written
  let pcRingIdx = 0;
  let zvaSize = 64;                        // DC ZVA block size (matches DCZID_EL0 stub)

  // Stage-3 optimization: numeric page keys (string keys cost a BigInt
  // toString + hash per byte accessed) plus a 1-entry last-page cache —
  // consecutive accesses overwhelmingly hit the same 4K page.
  let lpKey = -1, lpPage = undefined;
  function pageFor(addr, create) {
    const key = Number(addr >> 12n);
    if (key === lpKey) {
      if (lpPage !== undefined) return lpPage;
      if (!create) return undefined;
      lpPage = new Uint8Array(4096); pages.set(key, lpPage);
      return lpPage;
    }
    let p = pages.get(key);
    if (p === undefined && create) { p = new Uint8Array(4096); pages.set(key, p); }
    lpKey = key; lpPage = p;
    return p;
  }
  function isRam(addr) { return addr >= DRAM_BASE && addr < DRAM_END; }
  // Device models (frontier 49): fake hardware blocks registered by the boot chain from pack
  // data. Each is { name, base, size, read(off, size) -> BigInt, write(off, val, size) }.
  const devices = [];
  const simdx = (typeof makeSimdX !== "undefined" ? makeSimdX : require("./simdx.js").makeSimdX)({ v, getReg: (r, s) => getReg(r, s), setReg: (r, val, s) => setReg(r, val, s) });
  function findDev(addr) { for (const d of devices) if (addr >= d.base && addr < d.base + d.size && (!d.claims || d.claims(addr))) return d; return null; }
  function mmioRead(addr, size = 4) {
    const d = findDev(addr);
    if (d) return d.read(addr - d.base, size) & M64;
    if (addr >= UART_BASE && addr < UART_BASE + 0x1000n) {
      if (addr - UART_BASE === UART_UTRSTAT) return 0x6n | (uartRxQueue.length ? 1n : 0n);   // TX ready + RX-ready bit when the backdoor queued input
      if (addr - UART_BASE === UART_URXH) return BigInt(uartRxQueue.length ? uartRxQueue.shift() : 0);
      return 0n;
    }
    const k = "0x" + addr.toString(16);
    mmioLog.set(k, (mmioLog.get(k) || 0) + 1);
    return 0n;
  }
  function mmioWrite(addr, val, size = 4) {
    const d = findDev(addr);
    if (d) { d.write(addr - d.base, val, size); return; }
    if (addr >= UART_BASE && addr < UART_BASE + 0x1000n) {
      if (addr - UART_BASE === UART_UTXH) onUart(Number(val & 0xFFn));
      return;
    }
    const k = "0x" + addr.toString(16);
    mmioLog.set(k, (mmioLog.get(k) || 0) + 1);
  }
  function readPhys(addr, size) {
    if (!isRam(addr)) return mmioRead(addr, size);
    const off = Number(addr & 0xFFFn);
    if (off + size <= 4096) {                       // fast path: within one page
      const p = pageFor(addr, false);
      if (!p) return 0n;
      let v = 0n;
      for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(p[off + i]);
      return v;
    }
    let v = 0n;
    for (let i = size - 1; i >= 0; i--) {
      const a = addr + BigInt(i), p = pageFor(a, false);
      v = (v << 8n) | BigInt(p ? p[Number(a & 0xFFFn)] : 0);
    }
    return v;
  }
  const watchPAs = [];                     // {lo, hi} PA ranges — backdoor (diagnostic)
  const watchPALog = [];                   // {pc, lr, pa, val, size}
  function writePhys(addr, val, size) {
    if (watchPAs.length !== 0 && isRam(addr)) {
      for (const w of watchPAs) {
        if (addr < w.hi && addr + BigInt(size) > w.lo) {
          if (watchPALog.length < 512) watchPALog.push({ pc: curInsnPc, lr: x[30], pa: addr, val, size });
        }
      }
    }
    if (jitPages.size && jitPages.has(Number(addr >> 12n))) { jitInvalidatePA(addr); jitVa.clear(); }   // r13: key on the compiled-page set, not a per-array flag
    if (!isRam(addr)) { mmioWrite(addr, val, size); return; }
    const off = Number(addr & 0xFFFn);
    if (off + size <= 4096) {                       // fast path: within one page
      const p = pageFor(addr, true);
      for (let i = 0; i < size; i++) p[off + i] = Number((val >> BigInt(8 * i)) & 0xFFn);
      return;
    }
    for (let i = 0; i < size; i++) {
      const a = addr + BigInt(i), p = pageFor(a, true);
      p[Number(a & 0xFFFn)] = Number((val >> BigInt(8 * i)) & 0xFFn);
    }
  }

  // ---- stage 3: real page-table walking, driven by the kernel's own
  // TTBR0_EL1 / TTBR1_EL1 / TCR_EL1 values. No identity tricks: if the
  // kernel's tables don't map an address, the access faults, like hardware.
  // ---- stage 4: exception delivery. When the kernel has programmed
  // VBAR_EL1, a translation fault or an undefined instruction inside step()
  // is delivered to the kernel's own vector (VBAR + 0x400, sync from EL1)
  // with ESR/FAR/ELR/SPSR set the way hardware sets them, instead of
  // stopping the machine. Before VBAR exists (very early boot) a fault
  // stops the machine exactly as it did in stages 1–3.
  let accessWrite = false, accessFetch = false;   // set around translate() calls
  let inStep = false, curInsnPc = 0n;
  let excCount = 0, lastExc = "";
  let quietWalk = false, lastWalkLevel = 3;       // AT instructions: walk without faulting
  function vbarArmed() { return (sysregs.get("3,0,12,0,0") || 0n) !== 0n; }
  function walkFault(va, level) {
    lastWalkLevel = level === undefined ? 3 : level;
    if (quietWalk) return null;
    const rec = { __fault: true, va, level: lastWalkLevel, write: accessWrite, fetch: accessFetch, undef: false };
    if (inStep && vbarArmed()) throw rec;
    if (status === "ready") {
      status = "trap";
      trapInfo = "translation fault at VA 0x" + va.toString(16) + " (fetch/data from PC 0x" + pc.toString(16) + ")";
    }
    return null;
  }
  // f523: stage-1 PERMISSION faults. walkTables historically returned a
  // PA for any present descriptor and never consulted AP/UXN/PXN, so
  // every COW/read-only page was silently writable: launchd's dyld
  // rebased the shared cache's DATA pages in place through its COW
  // mapping (PTE AP=3, EL0 RO — f522) and corrupted the page-cache
  // pages every later process faults in (the fsck name-table death,
  // f511-f522). Enforce the leaf permissions hardware enforces at
  // EL0 (for the EL1 rescoping see permDenied / STAGE5-LOG f537).
  // Deliberate non-goals: PAN is state-modelled but NOT enforced here
  // (LDTR/STTR are not distinguished from LDR/STR, so enforcing PAN
  // would fault legitimate copyin/copyout paths); AF is not enforced
  // (the kernel installs AF=1); APTable bits are not enforced; AT
  // instructions (quietWalk) keep translation-only semantics.
  // Checks run only under inStep (guest execution, interpreter or JIT):
  // host-side readMem/writeMem calls are the debugger path and, like a
  // hardware debugger, do not take guest permission faults (test_el0's
  // host readback relies on this, reading results while curEl = 0).
  function permDenied(ap, uxn, pxn) {
    // EL0 only (f537 rescoping): at EL1 the kernel's raw AP values are
    // remap indices on Apple silicon (SPRR), not raw ARM semantics —
    // the kernel writes through AP=2 physmap aliases in normal
    // operation (bzero, f525-f537), so EL1 accesses stay unchecked,
    // exactly as they were before f523. The convicted defect (dyld's
    // COW rebase) is an EL0 access and is fully covered below.
    if (curEl !== 0) return false;
    if (accessFetch) return uxn === 1;                // EL0: no-execute
    if (ap === 0 || ap === 2) return true;            // EL0: no access
    if (ap === 3 && accessWrite) return true;         // EL0: read-only
    return false;
  }
  function permFault(va, level) {
    lastWalkLevel = level === undefined ? 3 : level;
    if (quietWalk) return null;
    const rec = { __fault: true, va, level: lastWalkLevel, write: accessWrite, fetch: accessFetch, undef: false, perm: true };
    if (inStep && vbarArmed()) throw rec;
    if (status === "ready") {
      status = "trap";
      trapInfo = "permission fault at VA 0x" + va.toString(16) + " (fetch/data from PC 0x" + pc.toString(16) + ")";
    }
    return null;
  }
  // Packed TLB permission bits, stored above the 48-bit PA in TLB
  // values: [49:48] = AP, [50] = UXN, [51] = PXN, [54:52] = fault
  // level. walkTables records them at every leaf so translate() can
  // re-check TLB hits (a page first read, then written, must still
  // fault if its PTE is RO).
  let lastWalkPerm = 0n;
  function packPerm(desc, level) {
    const ap = (desc >> 6n) & 3n, uxn = (desc >> 54n) & 1n, pxn = (desc >> 53n) & 1n;
    return (ap << 48n) | (uxn << 50n) | (pxn << 51n) | (BigInt(level) << 52n);
  }
  function packedDenied(packed) {
    return permDenied(Number((packed >> 48n) & 3n), Number((packed >> 50n) & 1n), Number((packed >> 51n) & 1n));
  }
  // SCTLR_EL1.SPAN rule (ARM ARM): on taking an exception to EL1, if
  // SCTLR_EL1 bit 23 (SPAN) is 0, PSTATE.PAN is set to 1; if 1, PAN is
  // left unchanged. Call AFTER SPSR_EL1 has been composed (SPSR keeps
  // the interrupted context's PAN; eret restores it). f457: without
  // this, a fault inside a copyin/copyout PAN-off window ran its whole
  // handler with PAN=0 and the exception-return AST block panicked at
  // machine_switch_context's PAN check; on hardware PAN is 1 there.
  function panOnExceptionEntry() {
    const sctlr = sysregs.get("3,0,1,0,0") || 0n;                  // SCTLR_EL1
    if (((sctlr >> 23n) & 1n) === 0n) sysregs.set("3,0,4,2,3", 1n);   // PAN = 1
  }
  function deliverException(rec) {
    const vbar = sysregs.get("3,0,12,0,0") || 0n;
    if (!vbar) return false;
    const fromEl0 = curEl === 0;             // f491: exception class/vector/SPSR all
                                             // differ for an interrupted EL0 context
    let ec, iss;
    if (rec.undef) { ec = 0x00n; iss = 0n; }                       // unknown reason
    else {
      ec = rec.fetch ? (fromEl0 ? 0x20n : 0x21n) : (fromEl0 ? 0x24n : 0x25n);   // aborts: EL0 / current EL
      iss = BigInt((rec.perm ? 0x0C : 0x04) + rec.level) | (rec.write && !rec.fetch ? (1n << 6n) : 0n);   // FSC: translation (0x04+L) or permission (0x0C+L, f523); WnR is ISS bit 6 (f457: was bit 24)
    }
    sysregs.set("3,0,5,2,0", (ec << 26n) | (1n << 25n) | iss);     // ESR_EL1 (IL=1)
    sysregs.set("3,0,6,0,0", rec.undef ? 0n : rec.va);             // FAR_EL1
    sysregs.set("3,0,4,0,1", rec.elr);                             // ELR_EL1
    const nzcv = (BigInt(N) << 31n) | (BigInt(Z) << 30n) | (BigInt(C) << 29n) | (BigInt(V) << 28n);
    const panBit = ((sysregs.get("3,0,4,2,3") || 0n) & 1n) << 22n;   // SPSR_EL1.PAN = current PAN (stage-5 frontier 18)
    sysregs.set("3,0,4,0,0", nzcv | panBit | BigInt(daif) | (fromEl0 ? 0b0000n : (spsel ? 0b0101n : 0b0100n)));    // SPSR_EL1: NZCV+PAN+DAIF, EL0t / EL1h / EL1t
    panOnExceptionEntry();
    pc = vbar + (fromEl0 ? 0x400n : (spsel ? 0x200n : 0x000n));   // sync exception: lower-EL AArch64 group (+0x400) or current-EL groups
    curEl = 1;
    setSpsel(1);                             // exception entry always runs on SP_EL1
    daif = 0x3C0;                            // ...with D, A, I, F masked
    excCount++;
    if (createMachine.excTrace) createMachine.excTrace(rec, pcRing, pcRingIdx, x, sysregs);
    lastExc = (rec.undef ? "undefined instruction" : (rec.fetch ? "instruction abort" : "data abort") +
      " at VA 0x" + rec.va.toString(16)) + ", ELR 0x" + rec.elr.toString(16) + " -> vector 0x" + pc.toString(16);
    return true;
  }
  function walkTables(va) {
    const tcr = sysregs.get("3,0,2,0,2") || 0n;                       // TCR_EL1
    const t0sz = Number(tcr & 0x3Fn), t1sz = Number((tcr >> 16n) & 0x3Fn);
    const tg0 = Number((tcr >> 14n) & 3n), tg1 = Number((tcr >> 30n) & 3n);
    const g0 = tg0 === 1 ? 16 : tg0 === 2 ? 14 : 12;                  // TG0: 00=4K 01=64K 10=16K
    const g1 = tg1 === 2 ? 12 : tg1 === 3 ? 16 : 14;                  // TG1: 01=16K 10=4K 11=64K
    const vaBits1 = 64 - t1sz;
    const isT1 = t1sz > 0 && (va >> BigInt(vaBits1)) === (1n << BigInt(t1sz)) - 1n;
    let g, ttbr;
    if (isT1) {
      if ((tcr >> 23n) & 1n) return walkFault(va, 0);                 // EPD1: TTBR1 walks disabled
      g = g1;
      ttbr = sysregs.get("3,0,2,0,1") || 0n;                          // TTBR1_EL1
    } else {
      if (va >= (1n << BigInt(64 - t0sz))) return walkFault(va, 0);
      if ((tcr >> 7n) & 1n) return walkFault(va, 0);                  // EPD0
      g = g0;
      ttbr = sysregs.get("3,0,2,0,0") || 0n;                          // TTBR0_EL1
    }
    const vaBits = isT1 ? vaBits1 : 64 - t0sz;
    const stride = g - 3;                                             // index bits per level
    const levels = Math.max(1, Math.ceil((vaBits - g) / stride));
    // Root base: BADDR is aligned to the INITIAL table's size, which is
    // smaller than the granule when the initial level is partial
    // (idxBits < stride): table bytes = 2^idxBits * 8, capped at the
    // granule size. f462: forcing granule alignment here sent every
    // walk for a 39-bit-VA user map (root = 64 B table at 0x...FFFC0)
    // to a stale tree 0xC000 lower; the real tree was never walked and
    // the first exec re-faulted forever. Descendant tables are always
    // full-size and keep the granule mask below.
    const idxBits0 = Math.max(0, vaBits - (g + stride * (levels - 1)));
    const rootAlign = Math.min(g, idxBits0 + 3);
    let table = ttbr & ((1n << 48n) - 1n) & ~((1n << BigInt(rootAlign)) - 1n);
    for (let L = 4 - levels; L <= 3; L++) {
      const shift = g + stride * (3 - L);
      // At the initial level only (vaBits - shift) index bits are real;
      // the bits above vaBits are the TTBR1 sign-extension ones and the
      // hardware ignores them. Deeper levels always use the full stride.
      const idxBits = Math.min(stride, vaBits - shift);
      if (idxBits <= 0) return walkFault(va, L);
      const idx = (va >> BigInt(shift)) & ((1n << BigInt(idxBits)) - 1n);
      const desc = readPhys(table + idx * 8n, 8);
      const type = desc & 3n;
      if (type === 0n) return walkFault(va, L);                       // invalid descriptor
      if (L === 3) {
        if (type !== 3n) return walkFault(va, 3);
        lastWalkPerm = packPerm(desc, 3);
        if (inStep && !quietWalk && packedDenied(lastWalkPerm)) return permFault(va, 3);
        return (desc & ((1n << 48n) - (1n << BigInt(g)))) | (va & ((1n << BigInt(g)) - 1n));
      }
      if (type === 1n) {                                              // block descriptor
        lastWalkPerm = packPerm(desc, L);
        if (inStep && !quietWalk && packedDenied(lastWalkPerm)) return permFault(va, L);
        return (desc & ((1n << 48n) - 1n) & ~((1n << BigInt(shift)) - 1n)) | (va & ((1n << BigInt(shift)) - 1n));
      }
      if (type === 3n) {                                              // table descriptor
        table = desc & ((1n << 48n) - 1n) & ~((1n << BigInt(g)) - 1n);
        continue;
      }
      return walkFault(va, L);                                        // reserved encoding
    }
    return walkFault(va, 3);
  }
  let tlbVa = -1, tlbPa = 0n;                 // 1-entry TLB cache on top of the Map
  // Canonical form of a (possibly PAC-signed) pointer: bits above the VA size become copies
  // of bit 55, the VA size coming from TCR_EL1.T1SZ (upper range) or T0SZ (lower range).
  function pacStrip(p) {
    const tcr = sysregs.get("3,0,2,0,2") || 0n;
    const upper = ((p >> 55n) & 1n) === 1n;
    const tsz = Number(upper ? (tcr >> 16n) & 0x3Fn : tcr & 0x3Fn) || 25;
    const mask = (1n << BigInt(64 - tsz)) - 1n;
    return upper ? ((p | ~mask) & M64) : (p & mask);
  }
  function flushTlb() { tlb.clear(); tlbVa = -1; fetchPaBase = -1n; fetchPage = null; if (jitVa) jitVa.clear(); }
  const PA48 = (1n << 48n) - 1n;                // TLB values: PA in [47:0], perms packed above (f523)
  function translate(va) {
    const key = Number(va >> 12n);              // numeric key (was a string: slow)
    if (key === tlbVa) {
      if (inStep && !quietWalk && packedDenied(tlbPa)) { permFault(va, Number((tlbPa >> 52n) & 7n)); return null; }
      return (tlbPa & PA48) + (va & 0xFFFn);
    }
    const hit = tlb.get(key);
    if (hit !== undefined) {
      tlbVa = key; tlbPa = hit;
      if (inStep && !quietWalk && packedDenied(hit)) { permFault(va, Number((hit >> 52n) & 7n)); return null; }
      return (hit & PA48) + (va & 0xFFFn);
    }
    const pa = walkTables(va);
    if (pa === null) return null;
    const base = pa & ~0xFFFn;
    const packed = base | lastWalkPerm;
    tlb.set(key, packed);
    tlbVa = key; tlbPa = packed;
    return pa;
  }
  // H-XPAGE: an access that crosses a 4 KiB boundary is split per byte, so each part goes
  // through its own translation. Before, the whole access used the first byte's PA, and a
  // misaligned memset store at the end of one page wrote into whatever physical page
  // followed (it zeroed half of RTBuddy's vtable pointer).
  function crosses(addr, size) { return mmuOn && size > 1 && Number(addr & 0xFFFn) + size > 4096; }
  const readWatchVAs = [];                 // {lo, hi} VA ranges — backdoor (diagnostic, reads)
  const readWatchLog = [];                 // {pc, lr, va, val, size}
  function readMem(addr, size) {
    if (crosses(addr, size)) { let v = 0n; for (let i = size - 1; i >= 0; i--) v = (v << 8n) | readMem(addr + BigInt(i), 1); return v; }
    let v;
    if (mmuOn) {
      accessWrite = false;
      const pa = translate(addr);
      if (pa === null) return 0n;
      v = readPhys(pa, size);
    } else {
      v = readPhys(addr, size);
    }
    if (readWatchVAs.length !== 0) {
      for (const w of readWatchVAs) {
        if (addr < w.hi && addr + BigInt(size) > w.lo) {
          if (readWatchLog.length < 512) readWatchLog.push({ pc: curInsnPc, lr: x[30], va: addr, val: v, size });
        }
      }
    }
    return v;
  }
  const watchVAs = [];                     // {lo, hi} VA ranges — backdoor (diagnostic)
  const watchLog = [];                     // {pc, lr, va, val, size}
  function writeMem(addr, val, size) {
    if (crosses(addr, size)) { for (let i = 0; i < size; i++) writeMem(addr + BigInt(i), (val >> BigInt(8 * i)) & 0xFFn, 1); return; }
    if (watchVAs.length !== 0) {
      for (const w of watchVAs) {
        if (addr < w.hi && addr + BigInt(size) > w.lo) {
          if (watchLog.length < 512) watchLog.push({ pc: curInsnPc, lr: x[30], va: addr, val, size });
        }
      }
    }
    if (mmuOn) {
      accessWrite = true;
      const pa = translate(addr);
      if (pa === null) return;
      writePhys(pa, val, size);
      return;
    }
    writePhys(addr, val, size);
  }
  function readV(addr, bytes) {              // vector load: little-endian, zero-extended by caller
    if (bytes === 16) return readMem(addr, 8) | (readMem(addr + 8n, 8) << 64n);
    return readMem(addr, bytes);
  }
  function writeV(addr, val, bytes) {        // vector store: low `bytes` of val
    if (bytes === 16) { writeMem(addr, val & M64, 8); writeMem(addr + 8n, (val >> 64n) & M64, 8); return; }
    writeMem(addr, val, bytes);
  }
  function loadBytes(addr, bytes) {
    // bulk path for RAM (kernel images are tens of MB)
    if (isRam(addr) && isRam(addr + BigInt(bytes.length - 1))) {
      let off = 0;
      while (off < bytes.length) {
        const a = addr + BigInt(off);
        const p = pageFor(a, true);
        const po = Number(a & 0xFFFn);
        const n = Math.min(4096 - po, bytes.length - off);
        if (bytes.subarray) p.set(bytes.subarray(off, off + n), po);
        else for (let i = 0; i < n; i++) p[po + i] = bytes[off + i];
        off += n;
      }
      return;
    }
    for (let i = 0; i < bytes.length; i++) writeMem(addr + BigInt(i), BigInt(bytes[i]), 1);
  }

  function getReg(i, isSP) { return i === 31 ? (isSP ? sp : 0n) : x[i]; }
  function setReg(i, val, isSP) {
    val &= M64;
    if (i === 31) { if (isSP) sp = val; return; }
    x[i] = val;
  }
  function sext(val, bits) {
    if ((val >> BigInt(bits - 1)) & 1n) return (val | (M64 ^ ((1n << BigInt(bits)) - 1n))) & M64;
    return val & M64;
  }
  function sval(val, bits) {   // true signed value (sext returns a bit pattern; ASR/SDIV need the number)
    const m = bits === 64 ? M64 : 0xFFFFFFFFn, s = bits === 64 ? 0x8000000000000000n : 0x80000000n;
    const v = val & m;
    return (v & s) ? v - (m + 1n) : v;
  }
  function shiftReg(val, type, amt, bits) {
    const mask = bits === 64 ? M64 : 0xFFFFFFFFn;
    val &= mask;
    amt &= (bits - 1);
    if (type === 0) return (val << BigInt(amt)) & mask;                    // LSL
    if (type === 1) return val >> BigInt(amt);                             // LSR
    if (type === 2) return (sval(val, bits) >> BigInt(amt)) & mask;        // ASR
    if (amt === 0) return val;                                             // ROR
    return ((val >> BigInt(amt)) | (val << BigInt(bits - amt))) & mask;
  }
  function flagsAdd(a, b, r, bits) {
    const mask = bits === 64 ? M64 : 0xFFFFFFFFn, sign = bits === 64 ? 0x8000000000000000n : 0x80000000n;
    N = (r & sign) ? 1 : 0; Z = ((r & mask) === 0n) ? 1 : 0;
    C = (r > mask || (a & mask) + (b & mask) > mask) ? 1 : 0;
    V = ((~(a ^ b) & (a ^ r)) & sign) ? 1 : 0;
    // carry recomputed exactly:
    C = (((a & mask) + (b & mask)) >> BigInt(bits)) & 1n ? 1 : 0;
  }
  function flagsSub(a, b, r, bits) {
    const mask = bits === 64 ? M64 : 0xFFFFFFFFn, sign = bits === 64 ? 0x8000000000000000n : 0x80000000n;
    N = (r & sign) ? 1 : 0; Z = ((r & mask) === 0n) ? 1 : 0;
    C = ((a & mask) >= (b & mask)) ? 1 : 0;
    V = (((a ^ b) & (a ^ r)) & sign) ? 1 : 0;
  }
  function flagsLogic(r, bits) {
    const sign = bits === 64 ? 0x8000000000000000n : 0x80000000n;
    N = (r & sign) ? 1 : 0; Z = (r === 0n) ? 1 : 0; C = 0; V = 0;
  }
  function condHolds(cond) {
    let r;
    switch (cond >> 1) {
      case 0: r = Z === 1; break;
      case 1: r = C === 1; break;
      case 2: r = N === 1; break;
      case 3: r = V === 1; break;
      case 4: r = C === 1 && Z === 0; break;
      case 5: r = N === V; break;
      case 6: r = N === V && Z === 0; break;
      default: r = true;
    }
    return (cond & 1) && cond !== 15 ? !r : r;
  }
  function decodeBitmask(Nbit, immr, imms, bits) {
    let len = 0;
    if (Nbit) len = 6;
    else {
      for (let i = 5; i >= 1; i--) if (((imms >> i) & 1) === 0) { len = i; break; }
      if (!len) return null;
    }
    const esize = 1 << len;
    if (esize > bits) return null;
    const levels = esize - 1, s = imms & levels, r = immr & levels;
    if (s === levels) return null;
    let welem = (1n << BigInt(s + 1)) - 1n;
    if (r) welem = ((welem >> BigInt(r)) | (welem << BigInt(esize - r))) & ((1n << BigInt(esize)) - 1n);
    let out = 0n;
    for (let i = 0; i < bits; i += esize) out |= welem << BigInt(i);
    return out & (bits === 64 ? M64 : 0xFFFFFFFFn);
  }

  function sysKey(op0, op1, crn, crm, op2) { return op0 + "," + op1 + "," + crn + "," + crm + "," + op2; }
  // Frontier 20: the generic-timer timebase. XNU's mach_absolute_time reads
  // CNTVCT_EL0 (791 read sites in this kernelcache; CNTVOFF_EL0 is 0 on this
  // fake machine, so virtual count == physical count). One tick = 1/CNTFRQ of
  // time; the counter advances tpi ticks per retired instruction
  // (H-CLOCK pack constant; the old CNTPCT fake used a fixed 41).
  const ticksNow = () => BigInt(icount + idleSkip) * tpi;
  function recomputeTimer() {
    const ctl = sysregs.get("3,3,14,3,1") || 0n;
    fireAtVt = (cntvDeadline !== null && (ctl & 3n) === 1n) ? Number((cntvDeadline + tpi - 1n) / tpi) : Infinity;
  }
  // Asynchronous exception entry (IRQ / FIQ). ELR = the instruction not yet executed.
  // f491: from EL0 the entry is the lower-EL AArch64 group (+0x400) with SPSR M = EL0t.
  function deliverAsync(kind) {
    const vbar = sysregs.get("3,0,12,0,0") || 0n;
    if (!vbar) return false;
    const fromEl0 = curEl === 0;
    sysregs.set("3,0,4,0,1", pc);
    const nzcv = (BigInt(N) << 31n) | (BigInt(Z) << 30n) | (BigInt(C) << 29n) | (BigInt(V) << 28n);
    const panBit = ((sysregs.get("3,0,4,2,3") || 0n) & 1n) << 22n;
    sysregs.set("3,0,4,0,0", nzcv | panBit | BigInt(daif) | (fromEl0 ? 0b0000n : (spsel ? 0b0101n : 0b0100n)));
    panOnExceptionEntry();                       // SCTLR_EL1.SPAN rule, same as sync entry (f457)
    pc = vbar + (fromEl0 ? 0x400n : (spsel ? 0x200n : 0x000n)) + (kind === "fiq" ? 0x100n : 0x80n);
    curEl = 1;
    setSpsel(1); daif = 0x3C0; asyncCount++;
    return true;
  }
  // SVC (f491): a real synchronous exception to EL1 — EC 0x15, ISS = the
  // instruction's imm16, ELR = the return address (SVC + 4), FAR untouched.
  // Before this, SVC was a host trap that halted the machine, so no user
  // syscall could ever be delivered to the kernel.
  function deliverSvc(imm, retPc) {
    const vbar = sysregs.get("3,0,12,0,0") || 0n;
    if (!vbar) return false;
    const fromEl0 = curEl === 0;
    sysregs.set("3,0,5,2,0", (0x15n << 26n) | (1n << 25n) | BigInt(imm & 0xFFFF));   // ESR_EL1: SVC_64
    sysregs.set("3,0,4,0,1", retPc);                             // ELR_EL1
    const nzcv = (BigInt(N) << 31n) | (BigInt(Z) << 30n) | (BigInt(C) << 29n) | (BigInt(V) << 28n);
    const panBit = ((sysregs.get("3,0,4,2,3") || 0n) & 1n) << 22n;
    sysregs.set("3,0,4,0,0", nzcv | panBit | BigInt(daif) | (fromEl0 ? 0b0000n : (spsel ? 0b0101n : 0b0100n)));
    panOnExceptionEntry();
    pc = vbar + (fromEl0 ? 0x400n : (spsel ? 0x200n : 0x000n));
    curEl = 1;
    setSpsel(1); daif = 0x3C0; excCount++;
    lastExc = "svc #" + imm + " -> vector 0x" + pc.toString(16);
    return true;
  }
  function mrs(op0, op1, crn, crm, op2) {
    switch (sysKey(op0, op1, crn, crm, op2)) {
      case "3,0,4,1,0": return spsel ? spAlt : sp;         // SP_EL0 (banked, H-SPSEL)
      case "3,0,4,2,0": return BigInt(spsel);              // SPSel
      case "3,3,4,2,1": return BigInt(daif);               // DAIF
      case "3,0,0,0,0": return 0x611F01A0n;              // MIDR_EL1 (stub value)
      case "3,0,0,0,5": return 0n;                       // MPIDR_EL1: boot core 0
      case "3,0,4,2,2": return BigInt(curEl) << 2n;      // CurrentEL (f491: tracks the executed context)
      case "3,3,0,0,1": return 0x8444C004n;              // CTR_EL0 (plausible)
      case "3,0,0,4,0": return 0x111111n;                // ID_AA64PFR0_EL1 (plausible)
      case "3,0,0,6,0": return 0x201120n;                // ID_AA64ISAR0_EL1 (r18): AES+PMULL=2, SHA1=1, SHA2=1, LSE atomics=2 — exactly what this core implements (no CRC32)
      case "3,3,13,0,2": return ticksNow();              // CNTPCT_EL0
      case "3,3,14,0,2": return ticksNow();              // CNTVCT_EL0: the kernel's timebase (was unmodelled -> read 0 forever)
      case "3,3,14,3,0":                                 // CNTV_TVAL_EL0: signed ticks remaining
        return cntvDeadline === null ? (sysregs.get("3,3,14,3,0") || 0n) : ((cntvDeadline - ticksNow()) & 0xFFFFFFFFn);
      case "3,3,14,3,2": return cntvDeadline === null ? 0n : cntvDeadline;   // CNTV_CVAL_EL0
      case "3,3,14,3,1": {                               // CNTV_CTL_EL0: ISTATUS (bit 2) is computed, not stored
        const stored = sysregs.get("3,3,14,3,1") || 0n;
        const fired = (stored & 1n) !== 0n && cntvDeadline !== null && ticksNow() >= cntvDeadline;
        return (stored & 3n) | (fired ? 4n : 0n);
      }
      case "3,3,0,0,7": return 4n;                       // DCZID_EL0: 64-byte ZVA blocks, allowed
      case "3,3,14,0,0": return 24000000n;               // CNTFRQ_EL0: 24 MHz
      case "3,6,15,9,1": return sysregs.get("3,0,13,0,4") || 0n;   // Frontier 42: GXF C9_1 is TPIDR_EL1's
        // guarded-world shadow. A full-kernel scan proves the ONLY msr writer of C9_1 is the PPL
        // trampoline itself, storing TPIDR's current value; no code ever installs a distinct guarded
        // TPIDR. On silicon the dispatcher's "restore TPIDR <- C9_1" and the trampoline's save are
        // therefore value-preserving, and the exit path's [TPIDR+0x158] counter balances. Model the
        // alias: C9_1 reads/writes the TPIDR_EL1 slot.
      case "3,4,15,0,4":                                 // Apple core register S3_4_C15_C0_4:
        // XNU's start path polls bit 1 ("core ready") before programming the
        // TTBRs and turning the MMU on, then read-modify-writes config bits.
        // Model a powered, ready core: bit 1 always reads 1, writes stick.
        return (sysregs.get("3,4,15,0,4") || 0n) | 2n;
      default: return sysregs.get(sysKey(op0, op1, crn, crm, op2)) || 0n;
    }
  }
  function msr(op0, op1, crn, crm, op2, val) {
    const k = sysKey(op0, op1, crn, crm, op2);
    if (k === "3,0,4,1,0") { if (spsel) spAlt = val & M64; else sp = val & M64; return; }   // SP_EL0
    if (k === "3,0,4,2,0") { setSpsel(Number(val & 1n)); return; }                         // SPSel
    if (k === "3,3,4,2,1") { daif = Number(val & 0x3C0n); return; }                         // DAIF
    sysregs.set(k, val & M64);
    if (k === "3,6,15,9,1") sysregs.set("3,0,13,0,4", val & M64);   // Frontier 42: C9_1 <-> TPIDR_EL1 alias (see mrs)
    if (k === "3,3,14,3,0") {                          // CNTV_TVAL_EL0: deadline = now + sext32(val)
      let d = val & 0xFFFFFFFFn; if (d & 0x80000000n) d -= 0x100000000n;
      cntvDeadline = ticksNow() + d;
    }
    if (k === "3,3,14,3,2") cntvDeadline = val & M64;  // CNTV_CVAL_EL0: absolute deadline
    if (k.startsWith("3,3,14,3,")) recomputeTimer();
    if (k === "3,0,2,0,0" || k === "3,0,2,0,1" || k === "3,0,2,0,2") flushTlb();   // TTBR0/TTBR1/TCR changed
    if (k === "3,0,1,0,0") {                                                        // SCTLR_EL1
      const on = (val & 1n) !== 0n;
      if (on && !mmuOn) onLog("kernel set SCTLR_EL1.M — MMU on; addresses now translate through the kernel's own page tables");
      if (on !== mmuOn) { mmuOn = on; flushTlb(); }
    }
  }

  const undefLog = [];
  function undef(insn) {
    if (undefLog.length < 256) {
      let walked = null, cached = null; try { quietWalk = true; walked = mmuOn ? walkTables(pc) : pc; } catch (e) {} finally { quietWalk = false; }
      try { cached = mmuOn ? translate(pc) : pc; } catch (e) {}
      undefLog.push([pc.toString(16), (insn >>> 0).toString(16).padStart(8, "0"), curEl, icount, walked === null ? 'nowalk' : walked.toString(16), cached === null ? 'nocache' : cached.toString(16), fetchPaBase.toString(16), walked === null ? '' : readPhys(walked, 4).toString(16)]);
    }
    if (inStep && vbarArmed()) throw { __fault: true, undef: true, insn, va: 0n, level: 3, write: false, fetch: false };
    status = "undefined";
    trapInfo = "undefined instruction 0x" + insn.toString(16).padStart(8, "0") + " at PC 0x" + pc.toString(16);
    return false;
  }
  function trap(kind, info) {
    status = "trap";
    trapInfo = kind + " at PC 0x" + pc.toString(16) + (info ? " (" + info + ")" : "");
    return false;
  }

  let fetchPage = null, fetchPaBase = -1n;  // cached fetch page: PA base + Uint8Array
  function fetchInsn() {
    // Fast path: instruction fetch is sequential, so the same 4K page serves
    // ~1024 fetches. Read the 4 bytes straight out of the page array instead
    // of going through readMem -> translate -> readPhys per instruction.
    // Falls back to the slow readMem path on page crossing, non-RAM, or fault.
    let pa;
    if (mmuOn) {
      accessFetch = true;
      try { pa = translate(pc); } finally { accessFetch = false; }
      if (pa === null) return null;              // walkFault already set status
    } else pa = pc;
    if (!isRam(pa) || (pa & 0xFFFn) > 4092n) return Number(readMem(pc, 4));
    const base = pa & ~0xFFFn;
    if (base !== fetchPaBase) { fetchPage = pageFor(pa, false); fetchPaBase = base; }
    if (!fetchPage) return 0;                    // untouched RAM page reads as zero
    const o = Number(pa & 0xFFFn);
    return (fetchPage[o] | (fetchPage[o + 1] << 8) | (fetchPage[o + 2] << 16) | (fetchPage[o + 3] << 24)) >>> 0;
  }
  function step() {
    curInsnPc = pc;
    inStep = true;
    try {
      return stepBody();
    } catch (e) {
      if (e && e.__fault) {
        e.elr = curInsnPc;
        if (deliverException(e)) { status = "ready"; return true; }
        status = "trap";
        trapInfo = e.undef
          ? "undefined instruction, and VBAR_EL1 is not set yet — nowhere to deliver it"
          : "translation fault at VA 0x" + e.va.toString(16) + ", and VBAR_EL1 is not set yet — nowhere to deliver it";
        return false;
      }
      throw e;
    } finally { inStep = false; }
  }
  // ================= JIT v1 (block translator to JavaScript) =================
  // Each basic block (a run of covered instructions inside one 4 KiB code page) is compiled once
  // into a JavaScript function; V8 turns that into native code. Semantics come from the same
  // helpers the interpreter uses (getReg/setReg/readMem/writeMem/flags*/shiftReg/condHolds/
  // decodeBitmask), so only dispatch is replaced. A block stops before the first instruction it
  // does not cover; the interpreter executes that one. Faults stay precise: before each memory
  // access the block publishes the instruction's PC and the executed count. Blocks are keyed by
  // the physical address of their first instruction and dropped when their code page is written.
  let jitOn = false; const jitVa = new Map(); const jitCache = new Map(); const jitPages = new Set(); let jitStats = { compiled: 0, blocks: 0, insns: 0, fallbacks: 0 };
  function jitInvalidatePA(pa) { const pg = Number(pa >> 12n); if (jitPages.has(pg)) { for (const k of jitCache.keys()) if (Math.floor(k / 4096) === pg) jitCache.delete(k); jitPages.delete(pg); } }
  const J = {
    get sp() { return sp; }, set sp(v) { sp = v; },
    getReg, setReg, readMem, writeMem, shiftReg, condHolds, flagsAdd, flagsSub, flagsLogic, decodeBitmask, pacStrip,
    setNZCV(n, z, c, v) { N = n; Z = z; C = c; V = v; },
    at(p, k) { pc = p; icount = J.ic0 + k; },  // publish PC and executed count before a memory access / generic step
    x(w) { const ok = stepBody(w); return ok; },  // run one pre-fetched instruction through the interpreter (bumps icount)
    p() { return pc; },
  };
  function jitCompile(startPc, startPa) {
    const lines = []; let p = startPc, pa = startPa, n = 0, ended = false;
    const H = v => "0x" + v.toString(16) + "n";
    while (n < 64 && !ended && (pa & 0xFFFn) <= 4092n && !(n > 0 && (pa & 0xFFFn) === 0n)) {   // r15: never run into the PA-next page
      const page = pageFor(pa, false); if (!page) break;
      const o = Number(pa & 0xFFFn);
      const w = (page[o] | (page[o + 1] << 8) | (page[o + 2] << 16) | (page[o + 3] << 24)) >>> 0;
      const code = jitInsn(w, p, n);
      if (code === null) { if (createMachine.jitMiss) createMachine.jitMiss(w); break; }
      lines.push(code.body); n++;
      if (code.ends) ended = true;
      p += 4n; pa += 4n;
    }
    if (n === 0) return null;
    const src = "const R=c.getReg,W=c.setReg,M=c.readMem,S=c.writeMem;\n" + lines.join("\n") + (ended ? "" : "\nc.pc=" + H(p) + ";") + "\nreturn " + n + ";";
    let fn; try { fn = new Function("c", src); } catch (e) { onLog("jit compile error at 0x" + startPc.toString(16) + ": " + e.message); return null; }
    fn.n = n; fn.src = src; return fn;
  }
  // One instruction -> JS statement(s). n = index within the block (instructions before it).
  // Returns null when not covered (the block ends before it).
  function jitInsn(insn, ipc, n) {
    const rd = insn & 31, rn = (insn >> 5) & 31, rm = (insn >> 16) & 31;
    const sf = (insn >>> 31) & 1, bits = sf ? 64 : 32, wm = sf ? "0xFFFFFFFFFFFFFFFFn" : "0xFFFFFFFFn";
    const H = v => "0x" + (BigInt.asUintN(64, BigInt(v))).toString(16) + "n";
    const next = ipc + 4n;
    if (insn === 0xD503201F) return { body: "" };                                                         // NOP
    // ADD/SUB immediate
    if (((insn >>> 23) & 0x3F) === 0x22) {
      const op = (insn >>> 30) & 1, S = (insn >>> 29) & 1, sh = (insn >> 22) & 1;
      const imm = BigInt((insn >> 10) & 0xFFF) << (sh ? 12n : 0n);
      if (op === 0) return { body: `{const a=R(${rn},true)&${wm};const r=(a+${H(imm)})&${wm};` + (S ? `c.flagsAdd(a,${H(imm)},r,${bits});W(${rd},r,false);}` : `W(${rd},r,true);}`) };
      return { body: `{const a=R(${rn},true)&${wm};const r=(a-${H(imm)})&${wm};` + (S ? `c.flagsSub(a,${H(imm)},r,${bits});W(${rd},r,false);}` : `W(${rd},r,true);}`) };
    }
    // MOVN/MOVZ/MOVK
    if (((insn >>> 23) & 0x3F) === 0x25) {
      const opc = (insn >>> 29) & 3, hw = BigInt(((insn >> 21) & 3) * 16), imm = BigInt((insn >> 5) & 0xFFFF);
      if (opc === 2) return { body: `W(${rd},${H((imm << hw) & (sf ? 0xFFFFFFFFFFFFFFFFn : 0xFFFFFFFFn))},false);` };
      if (opc === 0) return { body: `W(${rd},${H((~(imm << hw)) & (sf ? 0xFFFFFFFFFFFFFFFFn : 0xFFFFFFFFn))},false);` };
      if (opc === 3) return { body: `W(${rd},((R(${rd},false)&~${H(0xFFFFn << hw)})|${H(imm << hw)})&${wm},false);` };
      return null;
    }
    // ADR / ADRP
    if ((insn & 0x1F000000) === 0x10000000) {
      const immlo = (insn >>> 29) & 3, immhi = (insn >> 5) & 0x7FFFF;
      let imm = BigInt((immhi << 2) | immlo); if (imm & (1n << 20n)) imm -= 1n << 21n;
      const v = (insn >>> 31) ? ((ipc & ~0xFFFn) + (imm << 12n)) : (ipc + imm);
      return { body: `W(${rd},${H(v)},false);` };
    }
    // Logical (shifted register): AND/BIC/ORR/ORN/EOR/EON/ANDS/BICS
    if ((insn & 0x1F000000) === 0x0A000000) {
      const opc = (insn >>> 29) & 3, Nn = (insn >> 21) & 1, type = (insn >> 22) & 3, amt = (insn >> 10) & 63;
      if (!sf && amt > 31) return null;
      const b = `c.shiftReg(R(${rm},false)&${wm},${type},${amt},${bits})`;
      const bb = Nn ? `(~${b})&${wm}` : b;
      const a = `(R(${rn},false)&${wm})`;
      const expr = opc === 0 || opc === 3 ? `(${a}&${bb})` : opc === 1 ? `(${a}|${bb})` : `(${a}^${bb})`;
      if (opc === 3) return { body: `{const r=${expr}&${wm};c.flagsLogic(r,${bits});if(${rd}!==31)W(${rd},r,false);}` };
      return { body: `W(${rd},${expr}&${wm},false);` };
    }
    // ADD/SUB (shifted register)
    if ((insn & 0x1F200000) === 0x0B000000) {
      const op = (insn >>> 30) & 1, S = (insn >>> 29) & 1, type = (insn >> 22) & 3, amt = (insn >> 10) & 63;
      if (type === 3 || (!sf && amt > 31)) return null;
      const a = `(R(${rn},false)&${wm})`, b = `(c.shiftReg(R(${rm},false)&${wm},${type},${amt},${bits})&${wm})`;
      if (op === 0) return { body: `{const a=${a},b=${b};const r=(a+b)&${wm};` + (S ? `c.flagsAdd(a,b,r,${bits});` : "") + `W(${rd},r,false);}` };
      return { body: `{const a=${a},b=${b};const r=(a-b)&${wm};` + (S ? `c.flagsSub(a,b,r,${bits});` : "") + `W(${rd},r,false);}` };
    }
    // LDR/STR (unsigned immediate), integer, sizes 8/16/32/64, no sign-extending loads
    if ((insn & 0x3B000000) === 0x39000000 && ((insn >> 26) & 1) === 0) {
      const size = (insn >>> 30) & 3, opc = (insn >> 22) & 3, bytes = 1 << size;
      if (opc > 1) return null;
      const off = BigInt(((insn >> 10) & 0xFFF) * bytes);
      const addr = `(R(${rn},true)+${H(off)})&0xFFFFFFFFFFFFFFFFn`;
      if (opc === 1) return { body: `c.at(${H(ipc)},${n + 1});W(${rd},M(${addr},${bytes}),false);c.k=${n + 1};`, mem: 1 };
      return { body: `c.at(${H(ipc)},${n + 1});S(${addr},R(${rd},false),${bytes});c.k=${n + 1};`, mem: 1 };
    }
    // LDP/STP 64-bit / 32-bit integer: post (001), offset (010), pre (011)
    if ((insn & 0x7A000000) === 0x28000000 && ((insn >> 26) & 1) === 0) {
      const opc = (insn >>> 30) & 3, L = (insn >> 22) & 1, mode = (insn >>> 23) & 7;
      if (opc === 1 || opc === 3 || mode < 1 || mode > 3) return null;
      const size = opc === 2 ? 8 : 4, rt2 = (insn >> 10) & 31;
      let imm = BigInt((insn >> 15) & 0x7F); if (imm & 0x40n) imm -= 0x80n; imm *= BigInt(size);
      const base = `R(${rn},true)`;
      let body = `{c.at(${H(ipc)},${n + 1});const b=${base};const ad=(b+${H(imm)})&0xFFFFFFFFFFFFFFFFn;const a0=${mode === 1 ? "b" : "ad"};`;
      if (L) body += `const v1=M(a0,${size}),v2=M((a0+${size}n)&0xFFFFFFFFFFFFFFFFn,${size});W(${rd},v1,false);W(${rt2},v2,false);`;
      else body += `const v1=R(${rd},false),v2=R(${rt2},false);S(a0,v1,${size});S((a0+${size}n)&0xFFFFFFFFFFFFFFFFn,v2,${size});`;
      if (mode !== 2) body += `W(${rn},ad,true);`;
      return { body: body + `c.k=${n + 1};}`, mem: 1 };
    }
    // Branches (end the block)
    if (((insn >>> 26) & 0x1F) === 0x05) {                                                                 // B / BL
      let imm = BigInt(insn & 0x3FFFFFF); if (imm & (1n << 25n)) imm -= 1n << 26n;
      const t = ipc + imm * 4n;
      return { body: ((insn >>> 31) ? `W(30,${H(next)},false);` : "") + `c.pc=${H(t)};return ${n + 1};`, ends: true };
    }
    if (((insn & 0xFF000010) >>> 0) === 0x54000000) {                                                     // B.cond
      let imm = BigInt((insn >> 5) & 0x7FFFF); if (imm & (1n << 18n)) imm -= 1n << 19n;
      return { body: `c.pc=c.condHolds(${insn & 15})?${H(ipc + imm * 4n)}:${H(next)};return ${n + 1};`, ends: true };
    }
    if ((insn & 0x7E000000) === 0x34000000) {                                                              // CBZ / CBNZ
      let imm = BigInt((insn >> 5) & 0x7FFFF); if (imm & (1n << 18n)) imm -= 1n << 19n;
      const nz = (insn >> 24) & 1;
      return { body: `c.pc=((R(${rd},false)&${wm})${nz ? "!==" : "==="}0n)?${H(ipc + imm * 4n)}:${H(next)};return ${n + 1};`, ends: true };
    }
    if ((insn & 0x7E000000) === 0x36000000) {                                                              // TBZ / TBNZ
      let imm = BigInt((insn >> 5) & 0x3FFF); if (imm & (1n << 13n)) imm -= 1n << 14n;
      const bit = ((insn >>> 31) << 5) | ((insn >> 19) & 31), nz = (insn >> 24) & 1;
      return { body: `c.pc=(((R(${rd},false)>>${bit}n)&1n)${nz ? "!==" : "==="}0n)?${H(ipc + imm * 4n)}:${H(next)};return ${n + 1};`, ends: true };
    }
    if (((insn & 0xFFFFFC1F) >>> 0) === 0xD65F0000) return { body: `c.pc=R(${rn},false);return ${n + 1};`, ends: true };   // RET
    // Generic: execute through the interpreter with the pre-fetched word (no fetch/translate/lookup).
    // The block ends after it when it is a system/exception-class instruction or when it moved PC.
    const sys = ((insn >>> 24) === 0xD5) || ((insn >>> 24) === 0xD4) || ((insn & 0xFFFE0000) >>> 0) === 0x00200000 || ((insn >>> 25) === 0x6B);
    return { body: `{c.at(${H(ipc)},${n});if(!c.x(${insn >>> 0}))return -${n + 1};if(c.p()!==${H(next)}${sys ? "||true" : ""}){c.pc=c.p();return ${n + 1};}}`, ends: sys, generic: true };
  }
  // Run one compiled block if one exists (or can be built) at pc. Returns instructions executed,
  // or 0 when the interpreter must take this instruction.
  function jitRun() {
    if (inGL || breakpoints.size) return 0;
    const vk = Number(pc & 0xFFFFFFFFFFFn);
    // Interrupt timing identical to the interpreter: no block may run across a point where an
    // unmasked timer could fire, nor while an unmasked IRQ is already pending.
    if (daif !== 0x3C0 && ((!(daif & 0x40) && (icount + idleSkip) + 64 >= fireAtVt) || (!(daif & 0x80) && irqPin))) return 0;
    let fn;
    const hit = jitVa.get(vk);
    if (hit !== undefined && hit.va === pc) fn = hit.fn;
    else {
    let pa;
    if (mmuOn) { accessFetch = true; try { pa = translate(pc); } catch (e) { pa = null; } finally { accessFetch = false; } if (pa === null) return 0; }
    else pa = pc;
    if (!isRam(pa)) return 0;
    const key = Number(pa);
    // Blocks embed virtual-address constants, so a block is valid only for the VA it was built at:
    // each PA slot holds the variants seen at different VAs (identity map vs kernel map, aliases).
    let slot = jitCache.get(key);
    if (slot !== undefined) { for (const f of slot) if (f.va === pc) { fn = f.fn; break; } }
    if (fn === undefined) {
      fn = jitCompile(pc, pa); if (slot === undefined) { slot = []; jitCache.set(key, slot); }
      slot.push({ va: pc, fn }); jitPages.add(Number(pa >> 12n));
      const pg = pageFor(pa, false); if (pg) pg.jit = true;
      if (fn) jitStats.compiled++;
    }
    jitVa.set(vk, { va: pc, fn });
    }
    if (!fn) { jitStats.fallbacks++; return 0; }
    const startIc = icount;
    J.k = 0; J.pc = pc; J.ic0 = startIc;
    inStep = true;
    try {
      const k = fn(J);
      if (k < 0) { jitStats.blocks++; return Math.max(1, icount - startIc); }   // interpreter stopped inside the block: pc/icount/status are its own
      pc = J.pc; icount = startIc + k; jitStats.blocks++; jitStats.insns += k;
      return k;
    } catch (e) {
      if (e && e.__fault) {                                // fault inside the block: pc/icount already published
        e.elr = pc;
        if (deliverException(e)) { status = "ready"; return Math.max(1, icount - startIc); }
        status = "trap"; trapInfo = "fault in JIT block at 0x" + pc.toString(16); return Math.max(1, icount - startIc);
      }
      throw e;
    } finally { inStep = false; }
  }

  function step() {
    curInsnPc = pc;
    inStep = true;
    try {
      return stepBody();
    } catch (e) {
      if (e && e.__fault) {
        e.elr = curInsnPc;
        if (deliverException(e)) { status = "ready"; return true; }
        status = "trap";
        trapInfo = e.undef
          ? "undefined instruction, and VBAR_EL1 is not set yet — nowhere to deliver it"
          : "translation fault at VA 0x" + e.va.toString(16) + ", and VBAR_EL1 is not set yet — nowhere to deliver it";
        return false;
      }
      throw e;
    } finally { inStep = false; }
  }
  function stepBody(forced) {
    pcRing[pcRingIdx] = pc; pcRingIdx = (pcRingIdx + 1) & 63;
    const insn = forced !== undefined ? forced : fetchInsn();
    if (insn === null) return false;             // fetch faulted (translation) — stop here
    if (status === "trap") return false;
    icount++;
    const nextPc = pc + 4n;
    const rd = insn & 31, rn = (insn >> 5) & 31, rm = (insn >> 16) & 31;
    const sf = (insn >>> 31) & 1, bits = sf ? 64 : 32;
    const wmask = sf ? M64 : 0xFFFFFFFFn;

    // --- exceptions, hints, barriers, sysregs ---
    // AMX (Apple matrix coprocessor) instructions live in the otherwise
    // unallocated 0x0020xxxx encoding space (stage-5 frontier 41). The
    // kernel's per-CPU bring-up enables AMX via S3_6_C15_C1_2 and clears
    // its state (amxclr, 0x00201420); locore also carries AMX state
    // save/restore blocks. This fake machine has no AMX unit and no
    // AMX state — every AMX op is a no-op here, exactly the observable
    // behaviour for code that never computes with the unit.
    // EXCEPT 0x00201400: its only six sites in this kernel are the
    // __PPLTEXT trampolines (stage-5 frontier 42), where it is the GXF
    // transfer op (GENTER/GEXIT) — it does NOT fall through (the bytes
    // after the trampoline site are a zero hole). It transfers control
    // to the vector held in GXF register C8_1 (S3_6_C15_C8_1): locore
    // init points it at the guarded entry (0x997D65C); the guarded
    // entry rewrites it to the kernel landing pad (0x81BAC8C) for the
    // return trip. The guarded code genuinely runs in this emulator:
    // it dispatches the PPL handler, which updates the request struct
    // the dispatch wrapper then validates ("ppl_dispatch: failed due
    // to bad arguments/state" if skipped).
    // GXF (Apple guarded execution), corrected model — see the H-GXF frontier note:
    //   GENTER 0x00201420 (six sites, all kernel __TEXT_EXEC trampolines): enter guarded
    //     level GL1. The return PC (insn+4) and the current PSTATE are saved into the
    //     GUARDED bank's ELR/SPSR, and control transfers to GXF_ENTER_EL1 (S3_6_C15_C8_1).
    //   GEXIT  0x00201400 (six sites, all __PPLTEXT): leave GL1, PC <- ELR_GL1, PSTATE <- SPSR_GL1.
    //   While in GL1 the EL1 encodings of ELR/SPSR/ESR/FAR/VBAR address the guarded bank
    //   (the PPL bootstrap programs "VBAR_EL1" = its own vector page, and every PPL exit
    //   writes "ELR_EL1" = the kernel's exit handler right before GEXIT). The bank is
    //   modelled by swapping those five registers on every transition, so exception entry
    //   and ERET inside GL1 automatically use the guarded copies.
    // The old model treated GENTER as an AMX no-op and sent GEXIT to C8_1; once C8_1 had been
    // re-pointed at the kernel's entry pad, every PPL exit re-entered the PPL, the per-CPU PPL
    // state was still DISPATCH, and the dispatcher looped on its bad-call exit forever (the
    // 500M+ spin at 0xFFFFFFF00997A2xx).
    if (insn === 0x00201420 || insn === 0x00201400) {
      const enter = insn === 0x00201420;
      if (enter === inGL) return trap("GXF", (enter ? "GENTER while in GL1" : "GEXIT while not in GL1") + " at PC 0x" + pc.toString(16));
      for (const k of GXF_BANKED) { const a = sysregs.get(k) || 0n; sysregs.set(k, gxfBank.get(k) || 0n); gxfBank.set(k, a); }
      inGL = enter;
      if (createMachine.gxfTrace) createMachine.gxfTrace(enter, pc, sysregs, gxfBank, x);
      if (enter) {
        const nzcv = (BigInt(N) << 31n) | (BigInt(Z) << 30n) | (BigInt(C) << 29n) | (BigInt(V) << 28n);
        const panBit = ((sysregs.get("3,0,4,2,3") || 0n) & 1n) << 22n;
        sysregs.set("3,0,4,0,1", nextPc);                                   // ELR_GL1
        sysregs.set("3,0,4,0,0", nzcv | panBit | BigInt(daif) | (spsel ? 0b0101n : 0b0100n));   // SPSR_GL1: NZCV+PAN+DAIF, EL1h/EL1t
        setSpsel(1); daif = 0x3C0;
        gxfEnters++;
        pc = (sysregs.get("3,6,15,8,1") || 0n) & ~3n;
        if (pc === 0n) return trap("GXF", "GENTER with GXF_ENTER_EL1 unset");
      } else {
        const spsr = gxfBank.get("3,0,4,0,0") || 0n;                          // the GL1 bank, just swapped out
        N = Number((spsr >> 31n) & 1n); Z = Number((spsr >> 30n) & 1n);
        C = Number((spsr >> 29n) & 1n); V = Number((spsr >> 28n) & 1n);
        sysregs.set("3,0,4,2,3", (spsr >> 22n) & 1n);
        setSpsel(Number(spsr & 1n)); daif = Number(spsr & 0x3C0n);
        curEl = (spsr & 0xFn) === 0n ? 0 : 1;                                 // f491: same SPSR.M decode as ERET
        pc = gxfBank.get("3,0,4,0,1") || 0n;
      }
      return true;
    }
    if (((insn & 0xFFFE0000) >>> 0) === 0x00200000) { pc = nextPc; return true; }
    if (((insn & 0xFFE0001F) >>> 0) === 0xD4400000) { status = "halted"; trapInfo = "HLT at PC 0x" + pc.toString(16); return false; }
    if (((insn & 0xFFE0001F) >>> 0) === 0xD4200000) { status = "halted"; trapInfo = "BRK #" + ((insn >> 5) & 0xFFFF) + " at PC 0x" + pc.toString(16); return false; }
    if (((insn & 0xFFE0001F) >>> 0) === 0xD4000001) {          // SVC: deliver to the kernel (f491)
      if (deliverSvc((insn >> 5) & 0xFFFF, nextPc)) return true;
      return trap("SVC", "#" + ((insn >> 5) & 0xFFFF));
    }
    if (insn === 0xD69F03E0 || insn === 0xD69F0BFF || insn === 0xD69F0FFF) {   // ERET / ERETAA / ERETAB
      const spsr = sysregs.get("3,0,4,0,0") || 0n;                            // SPSR_EL1
      N = Number((spsr >> 31n) & 1n); Z = Number((spsr >> 30n) & 1n);
      C = Number((spsr >> 29n) & 1n); V = Number((spsr >> 28n) & 1n);
      sysregs.set("3,0,4,2,3", (spsr >> 22n) & 1n);                          // PAN restored from SPSR_EL1.PAN
      setSpsel(Number(spsr & 1n));                                            // SPSR.M[0]: back to SP_EL1 or SP_EL0
      curEl = (spsr & 0xFn) === 0n ? 0 : 1;                                   // f491: SPSR.M[3:0]: EL0t -> EL0, EL1t/EL1h -> EL1
      daif = Number(spsr & 0x3C0n);
      pc = sysregs.get("3,0,4,0,1") || 0n;                                    // ELR_EL1
      return true;
    }
    // HINT-space PAuth on x30/x17: AUTIASP/AUTIBSP/AUTIAZ/AUTIBZ, XPACLRI -> x30; AUTIA1716/AUTIB1716 -> x17.
    if (insn === 0xD50323BF || insn === 0xD50323FF || insn === 0xD503239F || insn === 0xD50323DF || insn === 0xD50320FF) { x[30] = pacStrip(x[30]); pc = nextPc; return true; }
    if (insn === 0xD503219F || insn === 0xD50321DF) { x[17] = pacStrip(x[17]); pc = nextPc; return true; }
    if (((insn & 0xFFFFF000) >>> 0) === 0xD5032000) {   // HINT space (mask must clear Rt too: real encodings carry 11111 there)
      if (((insn >> 5) & 0x7F) === 3) {          // WFI: wakes on any pending interrupt, masked or not
        if (irqPin || (icount + idleSkip) >= fireAtVt) { pc = nextPc; return true; }
        if (fireAtVt !== Infinity) { idleSkip = fireAtVt - icount; pc = nextPc; return true; }   // idle until the timer deadline
        status = "wfi"; trapInfo = "WFI at PC 0x" + pc.toString(16) + " — CPU idle, no interrupt source armed"; return false;
      }
      pc = nextPc; return true;
    }
    if (((insn & 0xFFF0F000) >>> 0) === 0xD5033000) { pc = nextPc; return true; }        // barriers
    if (((insn & 0xFFC00000) >>> 0) === 0xD5000000) {                                    // MSR/MRS + SYS (TLBI/DC/IC/AT)
      const L = (insn >> 21) & 1;
      const op0 = (insn >> 19) & 3, op1 = (insn >> 16) & 7;
      const crn = (insn >> 12) & 15, crm = (insn >> 8) & 15, op2 = (insn >> 5) & 7;
      if (!L && crn === 7) {
        // SYS cache maintenance: Rt (rd field) holds the address for DC ops
        if (crm === 4 && op2 === 1) {                    // DC ZVA: zero a block — the kernel BSS eraser
          const a = getReg(rd, false) & ~BigInt(zvaSize - 1);
          for (let i = 0; i < zvaSize; i += 8) writeMem(a + BigInt(i), 0n, 8);
        } else if (crm === 8 || crm === 9 || ((crm === 10 || crm === 11) && op2 <= 1)) {
          // AT S1E1R/W, S1E0R/W, S12*, S1E2*: address translation into PAR_EL1.
          // AT never faults: the result (or the failure) is reported in PAR_EL1.
          // The kernel's vtop helper (at s1e1r + mrs par_el1) depends on this.
          const va = getReg(rd, false);
          quietWalk = true;
          const pa = walkTables(va);
          quietWalk = false;
          if (pa === null) sysregs.set("3,0,7,4,0", 1n | (BigInt(0x04 + lastWalkLevel) << 1n));  // PAR_EL1: F=1, FSC
          else sysregs.set("3,0,7,4,0", pa & ~0xFFFn);                                            // PAR_EL1: PA[47:12], F=0
        }
        // DC CIVAC/CVAC/CVAU/IVAC, IC IALLU*: no-ops in this model (no data/instruction caches)
        pc = nextPc; return true;
      }
      if (!L && crn === 8) {                             // TLBI *: flush the translation cache
        flushTlb();
        pc = nextPc; return true;
      }
      if (!L && op0 === 0 && crn === 4 && op1 === 3 && (op2 === 6 || op2 === 7)) {   // MSR DAIFSet / DAIFClr, #imm
        if (op2 === 6) daif |= crm << 6; else daif &= ~(crm << 6);
        pc = nextPc; return true;
      }
      if (!L && op0 === 0 && crn === 4 && op1 === 0 && op2 === 5) {   // MSR SPSel, #imm
        setSpsel(crm & 1);
        pc = nextPc; return true;
      }
      if (!L && op0 === 0 && crn === 4 && op1 === 0 && op2 === 4) {
        // MSR PAN, #imm (PSTATE-field immediate; stage-5 frontier 18).
        // The generic path below would file this under a nonsense key
        // and the kernel's rsr("pan") at context switch would read 0
        // forever -> panic "context switch with PAN disabled". The
        // immediate lives in the CRm field; PAN is sysreg 3,0,4,2,3.
        sysregs.set("3,0,4,2,3", BigInt(crm & 1));
        pc = nextPc; return true;
      }
      if (L) setReg(rd, mrs(op0, op1, crn, crm, op2), false);
      else msr(op0, op1, crn, crm, op2, getReg(rd, false));
      pc = nextPc; return true;
    }

    // H-SIMDX: census-driven AdvSIMD/FP extensions (simdx.js). Runs first in the SIMD space and
    // claims only the exact encodings it implements; everything else falls through unchanged.
    if (simdx(insn)) { pc = nextPc; return true; }
    // --- AdvSIMD / FP (stage 3) ---
    // Vector state is v[0..31], one 128-bit BigInt each. Only the encodings the
    // kernel actually executes are modelled; the rest still stop as undefined.
    // This block sits before the integer load/store sections: the SIMD&FP
    // encoding space (0x3C/0x3D/0xAD families) overlaps their masks.
    if ((insn & 0x3F000000) === 0x1C000000) {
      // LDR (literal, SIMD&FP): bits[29:24] = 011100 (V=1). The integer LDR
      // literal mask used to claim these too and loaded the constant pool
      // into a GPR (0x9CFFF7C1 in strlen -> X1 = 0x03020100 corruption).
      const opc = (insn >>> 30) & 3;
      if (opc === 3) return undef(insn);
      const bytes = opc === 0 ? 4 : opc === 1 ? 8 : 16;
      let imm = BigInt((insn >> 5) & 0x7FFFF);
      if (imm & 0x40000n) imm |= ~0x7FFFFn;
      v[rd] = readV((pc + (imm << 2n)) & M64, bytes) & M128;
      pc = nextPc; return true;
    }
    if ((insn & 0x3F000000) === 0x3C000000 || (insn & 0x3F000000) === 0x3D000000) {
      // LDR / STR (SIMD&FP), single register
      const size = (insn >>> 30) & 3, opc = (insn >>> 22) & 3;
      const bytes = (size === 0 && opc >= 2) ? 16 : (1 << size);
      const isLoad = (opc & 1) === 1;
      const base = getReg(rn, true);
      let addr, wb = null;
      if ((insn & 0x3F000000) === 0x3C000000 && (insn & 0x00200C00) === 0x00200800) {   // register offset
        // (H-FPIMM: bit 21 is imm12[11] in the unsigned-offset class 0x3D; testing it first sent every
        // SIMD/FP load/store with imm12 >= 0x800 down this path, e.g. str d0, [x21, #31528] stored at +0.)
        const rm = (insn >> 16) & 31, opt = (insn >> 13) & 7, sh = (insn >> 12) & 1;
        let off = getReg(rm, false);
        if (opt === 2) off &= 0xFFFFFFFFn;                                // UXTW
        else if (opt === 6) { off &= 0xFFFFFFFFn; if (off & 0x80000000n) off |= ~0xFFFFFFFFn; } // SXTW
        if (sh) off <<= BigInt(bytes === 16 ? 4 : size);
        addr = base + off;
      } else if ((insn & 0x3F000000) === 0x3D000000) {                   // unsigned offset
        addr = base + BigInt(((insn >> 10) & 0xFFF) * bytes);
      } else {                                                            // unscaled / post / pre
        let imm = BigInt((insn >> 12) & 0x1FF);
        if (imm & 0x100n) imm |= ~0x1FFn;
        const mode = (insn >> 10) & 3;
        if (mode === 0) addr = base + imm;
        else if (mode === 1) { addr = base; wb = base + imm; }
        else if (mode === 3) { addr = base + imm; wb = addr; }
        else return undef(insn);
      }
      if (isLoad) v[rd] = readV(addr, bytes) & M128;
      else writeV(addr, v[rd], bytes);
      if (wb !== null) setReg(rn, wb, true);   // writeback AFTER the access (f501b: committing it
      pc = nextPc; return true;                // before let a demand fault advance the base twice)
    }
    if ((insn & 0x3A000000) === 0x28000000 && ((insn >> 26) & 1) === 1) {
      // LDP / STP (SIMD&FP) + LDNP / STNP. The guard mask must NOT include
      // bit 30: opc (bits 31:30) selects S/D/Q, and D pairs (opc 1) have
      // bit 30 set — the old 0x7A mask made them unmatchable and they fell
      // through to the integer pair block's "SIMD pairs: later" undef
      // (stage-5 frontier 12: stp d9, d8, [sp, #0xd0]).
      const opc = (insn >>> 30) & 3;
      if (opc === 3) return undef(insn);
      const size = opc === 0 ? 4 : opc === 1 ? 8 : 16;
      const L = (insn >> 22) & 1, mode = (insn >>> 23) & 7;
      const rt2 = (insn >> 10) & 31;
      let imm = BigInt((insn >> 15) & 0x7F);
      if (imm & 0x40n) imm |= ~0x7Fn;
      imm *= BigInt(size);
      const base = getReg(rn, true);
      let addr;
      if (mode === 2 || mode === 0) addr = base + imm;                     // offset / non-temporal
      else if (mode === 3 || mode === 1 || mode === 6 || mode === 7) addr = base + imm;
      else return undef(insn);
      const isPre = mode === 3 || mode === 7, isPost = mode === 1 || mode === 5;
      const a0 = isPost ? base : addr;
      if (L) { v[rd] = readV(a0, size) & M128; v[rt2] = readV(a0 + BigInt(size), size) & M128; }
      else { writeV(a0, v[rd], size); writeV(a0 + BigInt(size), v[rt2], size); }
      if (isPre || isPost) setReg(rn, addr, true);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0F000000 && ((insn >> 19) & 0x1F) === 0 && ((insn >> 10) & 1) === 1) {
      // MOVI / MVNI (modified immediate). bits[23:19] are always zero in this
      // group — that is what separates it from the shift-by-immediate group
      // (SHL/SLI/SSHR...), whose immh field makes them nonzero. cmode 1110 is
      // the byte-replicated
      // form and is always MOVI (its bit 29 is not the invert flag).
      const Q = (insn >>> 30) & 1, cmode = (insn >> 12) & 0xF;
      const imm8 = (((insn >> 16) & 7) << 5) | ((insn >> 5) & 31);
      let val;
      if (cmode === 0xE || cmode === 0xC) {                               // every byte = imm8
        val = 0n; for (let i = 0; i < 16; i++) val |= BigInt(imm8) << BigInt(i * 8);
      } else if (cmode === 0xF) {                                         // bit-expanded
        val = 0n; for (let j = 0; j < 8; j++) if ((imm8 >> j) & 1) val |= 0xFFn << BigInt(j * 8);
        if (Q) val |= val << 64n;
      } else if ((cmode & 0x8) === 0) {                                   // 32-bit lanes
        const e = BigInt(imm8) << BigInt(((cmode >> 1) & 3) * 8);
        val = e | (e << 32n); if (Q) val |= val << 64n;
      } else if ((cmode & 0xE) === 0x8) {                                 // 16-bit lanes
        const e = BigInt(imm8) << BigInt((cmode & 1) * 8);
        val = 0n; for (let i = 0; i < 4; i++) val |= e << BigInt(i * 16);
        if (Q) val |= val << 64n;
      } else return undef(insn);
      if (cmode !== 0xE && ((insn >> 29) & 1) === 1) val = ~val;          // MVNI
      v[rd] = val & (Q ? M128 : M64);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0F000000 && ((insn >> 19) & 0xF) !== 0 && ((insn >> 10) & 1) === 1) {
      // Advanced SIMD shift by immediate (stage-5 frontier 5). The opcode
      // map (bits 15:11 x U) and the immh:immb size/shift rules were
      // calibrated against capstone decodes of the full encoding space:
      //   opc 0 SSHR/USHR    2 SSRA/USRA     4 SRSHR/URSHR   6 SRSRA/URSRA
      //   opc 8 SRI (U=1)   10 SHL/SLI      12 SQSHLU (U=1) 14 SQSHL/UQSHL
      //   opc 16 SHRN/SQSHRUN  17 RSHRN/SQRSHRUN  18 SQSHRN/UQSHRN
      //   opc 19 SQRSHRN/UQRSHRN          20 SSHLL/USHLL
      // (opc 28/31 are fixed-point FP converts — still unimplemented.)
      // immh's highest set bit selects esize 8/16/32/64; the 7-bit
      // immh:immb gives right-shift = 2*esize - imm, left = imm - esize.
      const U = (insn >>> 29) & 1, Q = (insn >>> 30) & 1;
      const immh = (insn >> 19) & 0xF, imm = (insn >> 16) & 0x7F, opc = (insn >> 11) & 0x1F;
      const esize = immh >= 8 ? 64 : immh >= 4 ? 32 : immh >= 2 ? 16 : 8;
      const eb = BigInt(esize), em = (1n << eb) - 1n, signB = 1n << (eb - 1n);
      const toS = (x) => (x & signB) !== 0n ? x - (1n << eb) : x;
      const src = v[rn], dst = v[rd];
      let result = null;
      if (opc === 0 || opc === 2 || opc === 4 || opc === 6 || opc === 8) {
        const s = BigInt(2 * esize - imm);                       // 1..esize
        const round = 1n << (s - 1n);
        const lanes = (Q ? 128 : 64) / esize;
        result = 0n;
        for (let i = 0; i < lanes; i++) {
          const a = (src >> BigInt(i * esize)) & em, d = (dst >> BigInt(i * esize)) & em;
          const shU = a >> s, shS = (toS(a) >> s) & em;
          const shUR = (a + round) >> s, shSR = ((toS(a) + round) >> s) & em;
          let out;
          if (opc === 0) out = U ? shU : shS;                                  // SSHR / USHR
          else if (opc === 2) out = (d + (U ? shU : shS)) & em;                // SSRA / USRA
          else if (opc === 4) out = U ? shUR : shSR;                           // SRSHR / URSHR
          else if (opc === 6) out = (d + (U ? shUR : shSR)) & em;              // SRSRA / URSRA
          else out = (d & (em ^ ((1n << (eb - s)) - 1n))) | shU;               // SRI: keep top s bits of dst
          result |= out << BigInt(i * esize);
        }
      } else if (opc === 10 || opc === 12 || opc === 14) {
        const s = BigInt(imm - esize);                                       // 0..esize-1
        const lanes = (Q ? 128 : 64) / esize;
        result = 0n;
        for (let i = 0; i < lanes; i++) {
          const a = (src >> BigInt(i * esize)) & em, d = (dst >> BigInt(i * esize)) & em;
          let out;
          if (opc === 10 && !U) out = (a << s) & em;                           // SHL
          else if (opc === 10) out = (d & ((1n << s) - 1n)) | ((a << s) & em); // SLI: keep low s bits of dst
          else if (opc === 12 && U) { const x = toS(a) << s; out = x < 0n ? 0n : x > em ? em : x; }   // SQSHLU
          else if (opc === 14 && !U) { const x = toS(a) << s; out = (x < -signB ? -signB : x > signB - 1n ? signB - 1n : x) & em; } // SQSHL
          else if (opc === 14 && U) { const x = a << s; out = x > em ? em : x; }                        // UQSHL
          else return undef(insn);
          result |= out << BigInt(i * esize);
        }
      } else if (opc >= 16 && opc <= 19) {
        // narrowing: source lanes are 2*esize wide, shift = 2*esize - imm
        const s = BigInt(2 * esize - imm), sb = BigInt(2 * esize), sem = (1n << sb) - 1n;
        const sgn2 = 1n << (sb - 1n), toS2 = (x) => (x & sgn2) !== 0n ? x - (1n << sb) : x;
        const round = 1n << (s - 1n);
        const lanes = 64 / esize, srcLanes = Q ? 2 * lanes : lanes;
        let half = 0n;
        for (let i = 0; i < srcLanes; i++) {
          const a = (src >> BigInt(i * 2 * esize)) & sem, sv = toS2(a);
          let out;
          if (opc === 16 && !U) out = (a >> s) & em;                                              // SHRN
          else if (opc === 16) { const x = sv >> s; out = x < 0n ? 0n : x > em ? em : x; }         // SQSHRUN
          else if (opc === 17 && !U) out = ((a + round) >> s) & em;                               // RSHRN
          else if (opc === 17) { const x = (sv + round) >> s; out = x < 0n ? 0n : x > em ? em : x; } // SQRSHRUN
          else if (opc === 18 && !U) { const x = sv >> s; out = (x < -signB ? -signB : x > signB - 1n ? signB - 1n : x) & em; } // SQSHRN
          else if (opc === 18) { const x = a >> s; out = x > em ? em : x; }                       // UQSHRN
          else if (!U) { const x = (sv + round) >> s; out = (x < -signB ? -signB : x > signB - 1n ? signB - 1n : x) & em; }     // SQRSHRN
          else { const x = (a + round) >> s; out = x > em ? em : x; }                             // UQRSHRN
          half |= out << BigInt(i * esize);
        }
        result = Q ? (dst & M64) | (half << 64n) : half;
      } else if (opc === 20) {
        // widening: source lanes esize wide, dest lanes 2*esize, shift = imm - esize
        const s = BigInt(imm - esize), dem = (1n << BigInt(2 * esize)) - 1n;
        const lanes = 64 / esize, off = Q ? 64 : 0;
        result = 0n;
        for (let i = 0; i < lanes; i++) {
          const a = (src >> BigInt(off + i * esize)) & em;
          result |= (((U ? a : toS(a)) << s) & dem) << BigInt(i * 2 * esize);
        }
      }
      if (result === null) return undef(insn);
      v[rd] = result & M128;
      pc = nextPc; return true;
    }
    if ((insn & 0xBF000000) === 0x0C000000 && ((insn >> 21) & 1) === 0) {
      // Load/store MULTIPLE structures (LD1-LD4 / ST1-ST4, register lists).
      // Field layout calibrated against capstone from the kernel's own
      // st2 word: bit 22 = L, bit 23 = post-index present, Rm = post-index
      // register (31 = immediate, amount = bytes transferred), bits 15:12
      // select the register count / interleave: 0 = x4, 2 = LD1/ST1 x4,
      // 4 = x3, 6 = LD1/ST1 x3, 7 = LD1/ST1 x1, 8 = x2, 10 = LD1/ST1 x2.
      const L = (insn >>> 22) & 1, post = (insn >>> 23) & 1;
      const rm = (insn >> 16) & 31, opc = (insn >> 12) & 0xF, size = (insn >> 10) & 3;
      const nregs = opc === 0 || opc === 2 ? 4 : opc === 4 || opc === 6 ? 3 : opc === 7 ? 1 : 2;
      const nstruct = opc === 0 ? 4 : opc === 4 ? 3 : opc === 8 ? 2 : 1;
      const Q = (insn >>> 30) & 1, esize = 8 << size, ebytes = esize / 8;
      const lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
      if (size === 3 && !Q && nregs > 1) return undef(insn);
      let addr = getReg(rn, true);
      const total = BigInt(nregs * lanes * ebytes);
      // element (lane j, register i) sits at memory element j*nstruct + i
      // for interleaved forms, or i*lanes + j for LD1/ST1 (nstruct = 1:
      // each register's lanes are contiguous).
      const elemAddr = (j, i) => addr + BigInt((nstruct === 1 ? i * lanes + j : j * nstruct + i) * ebytes);
      if (L) {
        const nv = [];
        for (let i = 0; i < nregs; i++) nv.push(0n);
        for (let j = 0; j < lanes; j++) for (let i = 0; i < nregs; i++)
          nv[i] |= (readV(elemAddr(j, i), ebytes) & em) << BigInt(j * esize);
        for (let i = 0; i < nregs; i++) v[(rd + i) & 31] = nv[i] & M128;
      } else {
        for (let j = 0; j < lanes; j++) for (let i = 0; i < nregs; i++)
          writeV(elemAddr(j, i), (v[(rd + i) & 31] >> BigInt(j * esize)) & em, ebytes);
      }
      if (post) setReg(rn, addr + (rm === 31 ? total : getReg(rm, false)), true);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0E000000 && (insn & 0xF800) === 0x1800 && ((insn >> 21) & 1) === 1) {
      // three-same LOGICAL: AND/BIC/ORR/ORN (U=0), EOR/BIT/BSL/BIF (U=1).
      // bit 21 is the three-same template's fixed 1 — the copy group
      // (DUP/INS/UMOV) shares the rest of this pattern but has bit 21 = 0.
      const U = (insn >>> 29) & 1, sel = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const a = v[rn], b = v[rm];
      let r;
      if (!U) r = sel === 0 ? a & b : sel === 1 ? a & ~b : sel === 2 ? a | b : a | ~b;
      else r = sel === 0 ? a ^ b : sel === 1 ? (a & b) | (v[rd] & ~b) : sel === 2 ? (v[rd] & a) | (~v[rd] & b) : (a & ~b) | (v[rd] & b);
      v[rd] = r & (Q ? M128 : M64);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0E000000 && (insn & 0xF800) === 0x8000 && ((insn >> 21) & 1) === 1) {
      // ADD / SUB (vector, integer lanes); bit 21 as above
      const U = (insn >>> 29) & 1, size = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const esize = 8 << size, lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
      let r = 0n;
      for (let i = 0; i < lanes; i++) {
        const a = (v[rn] >> BigInt(i * esize)) & em, b = (v[rm] >> BigInt(i * esize)) & em;
        r |= ((U ? a - b : a + b) & em) << BigInt(i * esize);
      }
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0E000000 && ((insn >> 21) & 1) === 1 && [13, 15, 25, 27, 29, 35, 37, 39].includes((insn >> 10) & 0x3F)) {
      // three-same compares / min / max / abs-diff / multiply (lane-wise)
      const U = (insn >>> 29) & 1, size = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const opc = (insn >> 10) & 0x3F;
      const esize = 8 << size, lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
      const signBit = 1n << BigInt(esize - 1);
      const asS = (val) => (val & signBit) !== 0n ? val - (1n << BigInt(esize)) : val;
      let r = 0n;
      for (let i = 0; i < lanes; i++) {
        const a = (v[rn] >> BigInt(i * esize)) & em, b = (v[rm] >> BigInt(i * esize)) & em;
        let out;
        if (opc === 13) out = (U ? a > b : asS(a) > asS(b)) ? em : 0n;                       // CMHI / CMGT
        else if (opc === 15) out = (U ? a >= b : asS(a) >= asS(b)) ? em : 0n;                // CMHS / CMGE
        else if (opc === 35) out = (U ? a === b : (a & b) !== 0n) ? em : 0n;                 // CMEQ / CMTST
        else if (opc === 25) out = (U ? (a > b ? a : b) : (asS(a) > asS(b) ? a : b));         // UMAX / SMAX
        else if (opc === 27) out = (U ? (a < b ? a : b) : (asS(a) < asS(b) ? a : b));         // UMIN / SMIN
        else if (opc === 29) { const d = U ? (a > b ? a - b : b - a) : (asS(a) - asS(b)); out = (d < 0n ? -d : d) & em; } // UABD / SABD
        else if (opc === 37) { const cur = (v[rd] >> BigInt(i * esize)) & em; out = (U ? cur - a * b : cur + a * b) & em; } // MLS / MLA
        else out = (a * b) & em;                                                             // MUL (39)
        r |= out << BigInt(i * esize);
      }
      v[rd] = r & (Q ? M128 : M64);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0E000000 && ((insn >> 21) & 1) === 1 && ((insn >> 10) & 1) === 1 && [8, 9, 10, 11].includes((insn >> 11) & 0x1F)) {
      // three-same SHIFT BY REGISTER (stage-5 frontier 13): opc5 8 =
      // (bit 10 is part of this subgroup's fixed template — the AES/SHA
      // crypto group shares bits 15:11 = 9 with bit 10 = 0 and was being
      // claimed here as SQSHL until stage-5 frontier 25 separated them.)
      // SSHL/USHL, 9 = SQSHL/UQSHL, 10 = SRSHL/URSHL, 11 = SQRSHL/UQRSHL.
      // Per lane, the shift count is the low byte of the Rm lane as a
      // signed value: >= 0 shifts left, < 0 shifts right by its negation.
      const U = (insn >>> 29) & 1, size = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const opc5 = (insn >> 11) & 0x1F;
      const esize = 8 << size, lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
      const signBit = 1n << BigInt(esize - 1);
      const asS = (val) => (val & signBit) !== 0n ? val - (1n << BigInt(esize)) : val;
      const sat = opc5 === 9 || opc5 === 11, rnd = opc5 === 10 || opc5 === 11;
      let r = 0n;
      for (let i = 0; i < lanes; i++) {
        const a = (v[rn] >> BigInt(i * esize)) & em, b = (v[rm] >> BigInt(i * esize)) & em;
        let sb = Number(b & 0xFFn); if (sb >= 128) sb -= 256;
        let out;
        if (sb >= 0) {
          if (!sat) out = (a << BigInt(sb)) & em;
          else if (U) { const x = a << BigInt(sb); out = x > em ? em : x; }
          else { const x = asS(a) << BigInt(sb); out = (x < -signBit ? -signBit : x > signBit - 1n ? signBit - 1n : x) & em; }
        } else {
          const n = BigInt(-sb);
          if (U) {
            out = rnd ? ((a + (1n << (n - 1n))) >> n) & em : (a >> n) & em;
            if (!rnd && n >= BigInt(esize)) out = 0n;
          } else {
            const sa = asS(a);
            if (rnd) out = ((sa + (1n << (n - 1n))) >> n) & em;
            else out = (n >= BigInt(esize) ? (sa < 0n ? em : 0n) : (sa >> n)) & em;
          }
        }
        r |= out << BigInt(i * esize);
      }
      v[rd] = r & (Q ? M128 : M64);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F000000) === 0x0E000000 && ((insn >> 17) & 0x1F) === 0x18 && ((insn >> 10) & 3) === 2) {
      // vector reductions: ADDV / SMINV / UMINV / SMAXV / UMAXV
      const U = (insn >>> 29) & 1, size = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const opc = (insn >> 12) & 0x1F;
      const esize = 8 << size, lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
      const signBit = 1n << BigInt(esize - 1);
      const asSigned = (val) => (val & signBit) !== 0n ? val - (1n << BigInt(esize)) : val;
      let r;
      if (opc === 0x1B) {                                                 // ADDV
        r = 0n;
        for (let i = 0; i < lanes; i++) r += (v[rn] >> BigInt(i * esize)) & em;
        r &= em;
      } else if (opc === 0x03) {                                          // SADDLV / UADDLV (stage-5 frontier 17)
        let sum = 0n;
        for (let i = 0; i < lanes; i++) {
          const lane = (v[rn] >> BigInt(i * esize)) & em;
          sum += U ? lane : asSigned(lane);
        }
        r = sum & ((1n << BigInt(esize * 2)) - 1n);
      } else if (opc === 0x1A || opc === 0x0A) {                          // MINV (11010) / MAXV (01010)
        const isMin = opc === 0x1A;
        let best = null;
        for (let i = 0; i < lanes; i++) {
          const lane = (v[rn] >> BigInt(i * esize)) & em;
          const key = U ? lane : asSigned(lane);
          if (best === null || (isMin ? key < best.key : key > best.key)) best = { key, lane };
        }
        r = best.lane;
      } else return undef(insn);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x9E670000) { v[rd] = getReg(rn, false); pc = nextPc; return true; }              // FMOV Dd, Xn
    if (((insn & 0xFFFFFC00) >>> 0) === 0x5EF1B800) {                               // ADDP Dd, Vn.2D (scalar pairwise add)
      v[rd] = ((v[rn] & M64) + (v[rn] >> 64n)) & M64; pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x9E660000) { setReg(rd, v[rn] & M64, false); pc = nextPc; return true; }         // FMOV Xd, Dn
    if ((insn & 0xFFFFFC00) === 0x1E270000) { v[rd] = getReg(rn, false) & 0xFFFFFFFFn; pc = nextPc; return true; } // FMOV Sd, Wn
    if ((insn & 0xFFFFFC00) === 0x1E260000) { setReg(rd, v[rn] & 0xFFFFFFFFn, false); pc = nextPc; return true; } // FMOV Wd, Sn
    if ((insn & 0xFFFFFC00) === 0x1E204000) { v[rd] = v[rn] & 0xFFFFFFFFn; pc = nextPc; return true; }             // FMOV Sd, Sn
    if ((insn & 0xFFFFFC00) === 0x1E604000) { v[rd] = v[rn] & M64; pc = nextPc; return true; }                     // FMOV Dd, Dn
    if ((insn & 0x7F000000) === 0x1E000000) {
      // Scalar floating-point (stage-5 frontier 30). JS numbers are IEEE
      // doubles; singles round through Math.fround (exact for +,-,*,/ and
      // sqrt). FPCR is modelled at its reset state: round-to-nearest-even,
      // no traps — the mode the kernel runs in. Encodings calibrated
      // against capstone's full sweep of the 0x1E space + kernel words
      // (ucvtf d0, x8 = 0x9E630100, fmul d8, d0, d1 = 0x1E610808,
      // fdiv d0, d0, d1 = 0x1E611800, fcvtzu w8, d0 = 0x1E790008).
      const type = (insn >> 22) & 3;
      if (type === 2 || type === 3) return undef(insn);               // half / reserved
      const isD = type === 1, sf = (insn >>> 31) & 1;
      const fdv = new DataView(new ArrayBuffer(8));
      const getD = (r) => { fdv.setBigUint64(0, v[r] & M64, true); return fdv.getFloat64(0, true); };
      const getS = (r) => { fdv.setUint32(0, Number(v[r] & 0xFFFFFFFFn), true); return fdv.getFloat32(0, true); };
      const get = isD ? getD : getS;
      const putD = (x) => { fdv.setFloat64(0, x, true); return fdv.getBigUint64(0, true); };
      const putS = (x) => { fdv.setFloat32(0, x, true); return BigInt(fdv.getUint32(0, true)); };
      const put = isD ? putD : putS;
      const roundNE = (x) => { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); };
      const roundMode = (x, mode) => mode === 0 ? roundNE(x) : mode === 1 ? Math.ceil(x) : mode === 2 ? Math.floor(x) : mode === 3 ? Math.trunc(x) : Math.sign(x) * Math.round(Math.abs(x));
      // FP -> integer with rounding mode + saturation. mode: 0 N, 1 P, 2 M, 3 Z, 4 A.
      const fpToInt = (x, mode, signed, bits) => {
        if (Number.isNaN(x)) return 0n;
        const r = roundMode(x, mode);
        const lo = signed ? -(1n << BigInt(bits - 1)) : 0n, hi = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
        if (r === Infinity) return hi;
        if (r === -Infinity) return lo;
        const b = BigInt(r);
        return b < lo ? lo : b > hi ? hi : b;
      };
      const low = (insn >> 10) & 3, opc4 = (insn >> 12) & 0xF;
      if (low === 2) {                                                // FP 2-source arithmetic
        const a = get(rn), b = get(rm);
        let r;
        if (opc4 === 0) r = a * b;                                    // FMUL
        else if (opc4 === 1) r = a / b;                               // FDIV
        else if (opc4 === 2) r = a + b;                               // FADD
        else if (opc4 === 3) r = a - b;                               // FSUB
        else if (opc4 === 4) r = Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b);   // FMAX
        else if (opc4 === 5) r = Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.min(a, b);   // FMIN
        else if (opc4 === 6) r = Math.max(a, b);                      // FMAXNM
        else if (opc4 === 7) r = Math.min(a, b);                      // FMINNM
        else if (opc4 === 8) r = -(a * b);                            // FNMUL
        else return undef(insn);
        v[rd] = put(r) & M128;
        pc = nextPc; return true;
      }
      if (low === 3) {                                                // FCSEL
        v[rd] = (condHolds(opc4) ? v[rn] : v[rm]) & (isD ? M64 : 0xFFFFFFFFn);
        pc = nextPc; return true;
      }
      const doCmp = () => {
        const a = get(rn), b = ((insn >> 3) & 1) === 1 ? 0 : get(rm);
        if (Number.isNaN(a) || Number.isNaN(b)) { N = 0; Z = 0; C = 1; V = 1; }
        else if (a === b) { N = 0; Z = 1; C = 1; V = 0; }
        else if (a < b) { N = 1; Z = 0; C = 0; V = 0; }
        else { N = 0; Z = 0; C = 1; V = 0; }
      };
      if (low === 1) {                                                // FCCMP
        if (condHolds(opc4)) doCmp();
        else { const nz = insn & 0xF; N = (nz >> 3) & 1; Z = (nz >> 2) & 1; C = (nz >> 1) & 1; V = nz & 1; }
        pc = nextPc; return true;
      }
      if (opc4 === 2) { doCmp(); pc = nextPc; return true; }          // FCMP / FCMPE
      // FP 1-source: dispatch on the exact base (bits 31:10). baseN
      // clears bit 31 (the GPR-width sf bit) for the table lookups whose
      // entries are keyed on the W-destination forms.
      const base = (insn & 0xFFFFFC00) >>> 0, baseN = base & 0x7FFFFFFF;
      const cvtToGpr = { 0x1E200000: [0, 1], 0x1E600000: [0, 1], 0x1E210000: [0, 0], 0x1E610000: [0, 0],
        0x1E280000: [1, 1], 0x1E680000: [1, 1], 0x1E290000: [1, 0], 0x1E690000: [1, 0],
        0x1E300000: [2, 1], 0x1E700000: [2, 1], 0x1E310000: [2, 0], 0x1E710000: [2, 0],
        0x1E380000: [3, 1], 0x1E780000: [3, 1], 0x1E390000: [3, 0], 0x1E790000: [3, 0],
        0x1E240000: [4, 1], 0x1E640000: [4, 1], 0x1E250000: [4, 0], 0x1E650000: [4, 0] };
      if (baseN in cvtToGpr) {                                        // FCVTNS/NU/PS/PU/MS/MU/ZS/ZU/AS/AU -> GPR
        const [mode, signed] = cvtToGpr[baseN];
        const bits = sf ? 64 : 32;
        const val = fpToInt(get(rn), mode, signed === 1, bits);
        setReg(rd, bits === 32 ? val & 0xFFFFFFFFn : val & M64, false);
        pc = nextPc; return true;
      }
      if (base === 0x1E220000 || base === 0x1E620000 || base === 0x9E220000 || base === 0x9E620000) {   // SCVTF (GPR -> FP)
        const raw = getReg(rn, false);
        const sv = sf ? (raw >= 0x8000000000000000n ? raw - 0x10000000000000000n : raw)
                      : (raw & 0x80000000n) !== 0n ? (raw & 0xFFFFFFFFn) - 0x100000000n : raw & 0xFFFFFFFFn;
        v[rd] = put(Number(sv)) & M128;
        pc = nextPc; return true;
      }
      if (base === 0x1E230000 || base === 0x1E630000 || base === 0x9E230000 || base === 0x9E630000) {   // UCVTF (GPR -> FP)
        const raw = getReg(rn, false);
        v[rd] = put(Number(sf ? raw : raw & 0xFFFFFFFFn)) & M128;
        pc = nextPc; return true;
      }
      if (base === 0x1E22C000) { v[rd] = putD(getS(rn)) & M128; pc = nextPc; return true; }   // FCVT Dd, Sn
      if (base === 0x1E624000) { v[rd] = putS(getD(rn)) & M128; pc = nextPc; return true; }   // FCVT Sd, Dn
      if (base === 0x1E20C000 || base === 0x1E60C000) { v[rd] = v[rn] & (isD ? 0x7FFFFFFFFFFFFFFFn : 0x7FFFFFFFn); pc = nextPc; return true; }   // FABS
      if (base === 0x1E214000 || base === 0x1E614000) { v[rd] = (v[rn] ^ (isD ? 0x8000000000000000n : 0x80000000n)) & (isD ? M64 : 0xFFFFFFFFn); pc = nextPc; return true; }   // FNEG
      if (base === 0x1E21C000 || base === 0x1E61C000) { v[rd] = put(Math.sqrt(get(rn))) & M128; pc = nextPc; return true; }   // FSQRT
      const frint = { 0x1E244000: 0, 0x1E644000: 0, 0x1E24C000: 1, 0x1E64C000: 1, 0x1E254000: 2, 0x1E654000: 2,
        0x1E25C000: 3, 0x1E65C000: 3, 0x1E264000: 4, 0x1E664000: 4, 0x1E274000: 0, 0x1E674000: 0, 0x1E27C000: 0, 0x1E67C000: 0 };
      if (base in frint) { v[rd] = put(roundMode(get(rn), frint[base])) & M128; pc = nextPc; return true; }   // FRINTN/P/M/Z/A/X/I
      return undef(insn);
    }
    if ((insn & 0x7F000000) === 0x1F000000) {
      // FP 3-source (stage-5 frontier 30): FMADD/FMSUB/FNMADD/FNMSUB.
      // type at bits 23:22 (0 = S, 1 = D) as in the rest of the FP
      // space; Ra at bits 14:10; bit 21 negates the whole result,
      // bit 15 subtracts the addend.
      const type = (insn >> 22) & 3;
      if (type !== 0 && type !== 1) return undef(insn);
      const isD = type === 1, ra = (insn >> 10) & 31;
      const fdv = new DataView(new ArrayBuffer(8));
      const getD = (r) => { fdv.setBigUint64(0, v[r] & M64, true); return fdv.getFloat64(0, true); };
      const getS = (r) => { fdv.setUint32(0, Number(v[r] & 0xFFFFFFFFn), true); return fdv.getFloat32(0, true); };
      const get = isD ? getD : getS;
      let r = get(rn) * get(rm) + (((insn >> 15) & 1) === 1 ? -get(ra) : get(ra));
      if (((insn >> 21) & 1) === 1) r = -r;
      if (isD) { fdv.setFloat64(0, r, true); v[rd] = fdv.getBigUint64(0, true); }
      else { fdv.setFloat32(0, r, true); v[rd] = BigInt(fdv.getUint32(0, true)); }
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x7E61D800) { v[rd] = (() => { const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, Number(v[rn] & M64), true); return d.getBigUint64(0, true); })(); pc = nextPc; return true; }   // UCVTF Dd, Dn (FP-reg source)
    if (((insn & 0xFFFFFC00) >>> 0) === 0x5E61D800) { const raw = v[rn] & M64; const sv = raw >= 0x8000000000000000n ? raw - 0x10000000000000000n : raw; v[rd] = (() => { const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, Number(sv), true); return d.getBigUint64(0, true); })(); pc = nextPc; return true; }   // SCVTF Dd, Dn (FP-reg source)
    if (((insn & 0xFFFFFC00) >>> 0) === 0x4E284800 || ((insn & 0xFFFFFC00) >>> 0) === 0x4E285800 ||
        ((insn & 0xFFFFFC00) >>> 0) === 0x4E286800 || ((insn & 0xFFFFFC00) >>> 0) === 0x4E287800) {
      // AES group (stage-5 frontier 25): AESE/AESD/AESMC/AESIMC. S-box is
      // computed (GF inverse + affine), never a transcribed table.
      if (!createMachine._sbox) {
        const exp = new Uint8Array(256), log = new Uint8Array(256);
        let g = 1;
        for (let i = 0; i < 255; i++) { exp[i] = g; log[g] = i; g = (((g << 1) & 0xFF) ^ ((g & 0x80) ? 0x1B : 0)) ^ g; }  // next = 3*g (generator)
        const sb = new Uint8Array(256), isb = new Uint8Array(256);
        for (let x = 0; x < 256; x++) {
          const inv = x === 0 ? 0 : exp[(255 - log[x]) % 255];   // exp table is cyclic mod 255 (x=1 -> exp[0])
          const y = inv ^ ((inv << 1 | inv >> 7) & 0xFF) ^ ((inv << 2 | inv >> 6) & 0xFF) ^ ((inv << 3 | inv >> 5) & 0xFF) ^ ((inv << 4 | inv >> 4) & 0xFF) ^ 0x63;
          sb[x] = y & 0xFF; isb[y & 0xFF] = x;
        }
        createMachine._sbox = sb; createMachine._isb = isb;
      }
      const sb = createMachine._sbox, isb = createMachine._isb;
      const gmul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = ((a << 1) & 0xFF) ^ ((a & 0x80) ? 0x1B : 0); b >>= 1; } return r & 0xFF; };
      const bytesOf = (val) => { const a = []; for (let i = 0; i < 16; i++) a.push(Number((val >> BigInt(8 * i)) & 0xFFn)); return a; };
      const opc = ((insn >> 12) & 7) - 4;                               // bits 14:12 = 4 AESE, 5 AESD, 6 AESMC, 7 AESIMC
      let st = bytesOf(v[rd]);
      const key = bytesOf(v[rn]);
      if (opc <= 1) {
        for (let i = 0; i < 16; i++) st[i] ^= key[i];                   // AddRoundKey
        const box = opc === 0 ? sb : isb;
        for (let i = 0; i < 16; i++) st[i] = box[st[i]];
        const sr = opc === 0 ? [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11]
                             : [0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3];
        const out = st.slice();
        for (let i = 0; i < 16; i++) out[i] = st[sr[i]];
        st = out;
      } else {
        st = key;                                                       // AESMC/AESIMC operate on Vn
        const C = opc === 2 ? [2, 3, 1, 1] : [14, 11, 13, 9];
        const out = new Array(16);
        for (let c = 0; c < 4; c++) {
          const a = [st[4 * c], st[4 * c + 1], st[4 * c + 2], st[4 * c + 3]];
          out[4 * c + 0] = gmul(a[0], C[0]) ^ gmul(a[1], C[1]) ^ gmul(a[2], C[2]) ^ gmul(a[3], C[3]);
          out[4 * c + 1] = gmul(a[0], C[3]) ^ gmul(a[1], C[0]) ^ gmul(a[2], C[1]) ^ gmul(a[3], C[2]);
          out[4 * c + 2] = gmul(a[0], C[2]) ^ gmul(a[1], C[3]) ^ gmul(a[2], C[0]) ^ gmul(a[3], C[1]);
          out[4 * c + 3] = gmul(a[0], C[1]) ^ gmul(a[1], C[2]) ^ gmul(a[2], C[3]) ^ gmul(a[3], C[0]);
        }
        st = out;
      }
      let r = 0n;
      for (let i = 15; i >= 0; i--) r = (r << 8n) | BigInt(st[i]);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xBFFFFC00) >>> 0) === 0x0E205800) {                     // CNT (stage-5 frontier 26): per-byte population count
      const Q = (insn >>> 30) & 1, n = Q ? 16 : 8;
      let r = 0n;
      for (let i = n - 1; i >= 0; i--) { let b = Number((v[rn] >> BigInt(8 * i)) & 0xFFn), c = 0; while (b) { c += b & 1; b >>= 1; } r = (r << 8n) | BigInt(c); }
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xFF000000) >>> 0) === 0x5E000000 && ((insn >> 10) & 3) === 0) {
      // SHA1 + SHA256 groups, three-register forms (stage-5 frontiers
      // 28-29); the top byte 0x5E is constant for the group. Bits 15:12
      // select: 0 SHA1C, 1 SHA1P, 2 SHA1M, 3 SHA1SU0, 4 SHA256H,
      // 5 SHA256H2, 6 SHA256SU1. Bits 11:10 = 0 separates these from
      // SHA256SU0 (0x5E002800, two-register form, guarded below). (The
      // two-register SHA1 forms SHA1H / SHA1SU1 live at 0x5E28xxxx and
      // are guarded by their exact bases below; SHA1SU1's second
      // operand rides in the Rn field.)
      const sub = (insn >> 12) & 0xF;
      const L = (val, i) => Number((val >> BigInt(32 * i)) & 0xFFFFFFFFn);
      const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
      if (sub <= 2) {                                                   // SHA1C / SHA1M / SHA1P: four rounds
        let A = L(v[rd], 0), B = L(v[rd], 1), C = L(v[rd], 2), D = L(v[rd], 3);
        let E = L(v[rn], 0);
        const f = sub === 0 ? (b, c, d) => (b & c) | (~b & d)                       // SHA1C: Choose
                : sub === 1 ? (b, c, d) => b ^ c ^ d                               // SHA1P: Parity
                            : (b, c, d) => (b & c) | (b & d) | (c & d);            // SHA1M: Majority (sub = 2)
        for (let i = 0; i < 4; i++) {
          const T = (rotl(A, 5) + f(B, C, D) + E + L(v[rm], i)) >>> 0;
          E = D; D = C; C = rotl(B, 30); B = A; A = T;
        }
        v[rd] = BigInt(A) | (BigInt(B) << 32n) | (BigInt(C) << 64n) | (BigInt(D) << 96n);
        pc = nextPc; return true;
      }
      if (sub === 3) {                                                  // SHA1SU0: three of the four schedule terms
        const a = [0, 1, 2, 3].map(i => L(v[rd], i)), b = [0, 1, 2, 3].map(i => L(v[rn], i)), c = [0, 1, 2, 3].map(i => L(v[rm], i));
        let r = 0n;
        for (let j = 3; j >= 0; j--) r = (r << 32n) | BigInt((a[j] ^ c[j] ^ (j < 2 ? a[j + 2] : b[j - 2])) >>> 0);
        v[rd] = r & M128;
        pc = nextPc; return true;
      }
      if (sub === 4 || sub === 5) {                                     // SHA256H / SHA256H2 (stage-5 frontier 29): four rounds
        // State halves: H takes (A..D) from Qd and (E..H) from Qn and
        // writes back (A..D); H2 takes (E..H) from Qd and (A..D) from Qn
        // and writes back (E..H). Both run the same four rounds.
        const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
        const bsig0 = (x) => (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0;
        const bsig1 = (x) => (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0;
        let abcd = [0, 1, 2, 3].map(i => L(sub === 4 ? v[rd] : v[rn], i));
        let efgh = [0, 1, 2, 3].map(i => L(sub === 4 ? v[rn] : v[rd], i));
        for (let i = 0; i < 4; i++) {
          const [a, b, c, d] = abcd, [e, f, g, h] = efgh;
          const t1 = (h + bsig1(e) + ((e & f) ^ (~e & g)) + L(v[rm], i)) >>> 0;
          const t2 = (bsig0(a) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
          efgh = [((d + t1) >>> 0), e, f, g];
          abcd = [((t1 + t2) >>> 0), a, b, c];
        }
        const out = sub === 4 ? abcd : efgh;
        let r = 0n;
        for (let j = 3; j >= 0; j--) r = (r << 32n) | BigInt(out[j]);
        v[rd] = r & M128;
        pc = nextPc; return true;
      }
      if (sub === 6) {                                                  // SHA256SU1 (frontier 29): schedule, last terms + SSIG1
        const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
        const ssig1 = (x) => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;
        const a = [0, 1, 2, 3].map(i => L(v[rd], i)), b = [0, 1, 2, 3].map(i => L(v[rn], i)), c = [0, 1, 2, 3].map(i => L(v[rm], i));
        const out = [0, 0, 0, 0];
        for (let j = 0; j < 4; j++) out[j] = (a[j] + (j < 3 ? b[j + 1] : c[0]) + ssig1(j < 2 ? c[j + 2] : out[j - 2])) >>> 0;
        let r = 0n;
        for (let j = 3; j >= 0; j--) r = (r << 32n) | BigInt(out[j]);
        v[rd] = r & M128;
        pc = nextPc; return true;
      }
      return undef(insn);
    }
    if ((insn & 0xBF000000) === 0x0D000000) {
      // Advanced SIMD load/store SINGLE structure + replicate
      // (stage-5 frontier 34). Fields: bit 23 = post-index, bit 22
      // = L, bit 21 = R (structure-count high bit), Rm = post-index
      // register (31 = immediate, amount = bytes transferred),
      // opc = bits 15:12, size = bits 11:10. Lane forms (opc <=
      // 11): t = opc >> 2 selects esize (0 = B, 1 = H, 2 = S/D by
      // size bit 0) and (S = opc & 1, size) jointly form the lane
      // index: index = (S << (2 - t)) | (size >> t), valid only
      // when size's low t bits are 0 (t = 2: size 0 = S index S,
      // size 1 = D index 0). nstruct = (opc & 2 ? 2 : 0) + (R ? 2
      // : 1). Replicate forms (opc 12/14, loads only, S = 0): one
      // element loaded and spread across every lane of nstruct
      // registers. Calibrated against capstone sweeps.
      // Kernel word: ld1r {v7.2s}, [x11], #4 = 0x0DDFC967.
      const Q = (insn >>> 30) & 1, post = (insn >>> 23) & 1, L = (insn >>> 22) & 1, R = (insn >>> 21) & 1;
      const rm = (insn >> 16) & 31, opc = (insn >> 12) & 0xF, size = (insn >> 10) & 3;
      const nstruct = (opc & 2 ? 2 : 0) + (R ? 2 : 1);
      let addr = getReg(rn, true);
      let total;
      if (opc >= 12) {
        if (!L || (opc & 1)) return undef(insn);
        const esize = 8 << size, ebytes = esize / 8, lanes = (Q ? 128 : 64) / esize;
        const val = readV(addr, ebytes);
        for (let s = 0; s < nstruct; s++) {
          let r = 0n;
          for (let i = 0; i < lanes; i++) r |= val << BigInt(i * esize);
          v[(rd + s) & 31] = r & M128;
        }
        total = nstruct * ebytes;
      } else {
        const t = opc >> 2, S = opc & 1;
        let esize, index;
        if (t < 2) {
          if ((size & ((1 << t) - 1)) !== 0) return undef(insn);
          esize = 8 << t; index = (S << (2 - t)) | (size >> t);
        } else {
          if (size > 1 || (size === 1 && S)) return undef(insn);
          esize = size === 1 ? 64 : 32; index = S;
        }
        const ebytes = esize / 8, em = (1n << BigInt(esize)) - 1n;
        for (let s = 0; s < nstruct; s++) {
          const a2 = addr + BigInt(s * ebytes);
          if (L) {
            const val = readV(a2, ebytes), reg = (rd + s) & 31;
            v[reg] = ((v[reg] & ~(em << BigInt(index * esize))) | ((val & em) << BigInt(index * esize))) & M128;
          } else writeV(a2, (v[(rd + s) & 31] >> BigInt(index * esize)) & em, ebytes);
        }
        total = nstruct * ebytes;
      }
      if (post) setReg(rn, addr + (rm === 31 ? BigInt(total) : getReg(rm, false)), true);
      pc = nextPc; return true;
    }
    if ((insn & 0x9F3E0C00) === 0x0E200800 && ((insn >> 12) & 0x1F) !== 0) {
      // (opc 0 in this template is REV32/REV64 — handled by the
      // frontier-27 block below, so this guard skips it.)
      // Advanced SIMD two-register miscellaneous (stage-5 frontier
      // 33): template bits 21:17 = 10000, bits 11:10 = 10. opc5
      // (bits 16:12), calibrated against capstone from the actual
      // words: 8 CMGT/CMGE #0, 9 CMEQ/CMLE #0, 10 CMLT #0 (U=0),
      // 11 ABS (U=0) / NEG (U=1), 12 FCMGT/FCMGE #0.0, 13 FCMEQ/
      // FCMLE #0.0, 14 FCMLT #0.0 (U=0), 15 FABS/FNEG, 24 FRINTP
      // (U=0), 25 FRINTZ/FRINTI, 26 FCVTPS/FCVTPU, 27 FCVTZS/
      // FCVTZU, 31 FSQRT (U=1). The reciprocal estimates (28
      // URECPE/URSQRTE, 29 FRECPE/FRSQRTE) stay undefined — they
      // are defined approximations, to be implemented from the ARM
      // tables if the kernel demands them, never ad hoc.
      // Kernel word: neg v4.2s, v4.2s = 0x2EA0B884 (POST timing).
      const U = (insn >>> 29) & 1, size = (insn >>> 22) & 3, Q = (insn >>> 30) & 1;
      const opc = (insn >> 12) & 0x1F;
      if (opc >= 8 && opc <= 11) {
        // integer members: compares vs 0 (signed), ABS, NEG
        if (U && opc === 10) return undef(insn);                 // CMLT has no U=1 counterpart
        const esize = 8 << size, lanes = (Q ? 128 : 64) / esize, em = (1n << BigInt(esize)) - 1n;
        const signBit = 1n << BigInt(esize - 1);
        const asS = (val) => (val & signBit) !== 0n ? val - (1n << BigInt(esize)) : val;
        let r = 0n;
        for (let i = 0; i < lanes; i++) {
          const a = (v[rn] >> BigInt(i * esize)) & em, s = asS(a);
          let out;
          if (!U) out = opc === 8 ? (s > 0n ? em : 0n) : opc === 9 ? (s === 0n ? em : 0n) : opc === 10 ? (s < 0n ? em : 0n) : (s < 0n ? -s : s) & em;
          else out = opc === 8 ? (s >= 0n ? em : 0n) : opc === 9 ? (s <= 0n ? em : 0n) : (-s) & em;
          r |= out << BigInt(i * esize);
        }
        v[rd] = r & (Q ? M128 : M64);
        pc = nextPc; return true;
      }
      if (opc >= 12 && opc <= 15) {
        // FP members: FCMGT/FCMEQ/FCMLT/FCMGE/FCMLE vs 0.0, FABS,
        // FNEG. FP forms exist only for size 2 (S) and 3 (D, Q=1).
        if (size < 2 || (size === 3 && !Q)) return undef(insn);
        if (U && opc === 14) return undef(insn);                 // FCMLT has no U=1 counterpart
        const isD = size === 3, esize = isD ? 64 : 32, lanes = (Q ? 128 : 64) / esize;
        const buf = new DataView(new ArrayBuffer(16));
        const em = isD ? M64 : 0xFFFFFFFFn;
        let r = 0n;
        for (let i = 0; i < lanes; i++) {
          const bits = (v[rn] >> BigInt(i * esize)) & em;
          let out;
          if (opc === 15) {                                      // FABS (U=0) / FNEG (U=1)
            out = U ? bits ^ (1n << BigInt(esize - 1)) : bits & ((1n << BigInt(esize - 1)) - 1n);
          } else {
            buf.setBigUint64(0, bits, true);
            const x = isD ? buf.getFloat64(0, true) : buf.getFloat32(0, true);
            const t = !U ? (opc === 12 ? x > 0 : opc === 13 ? x === 0 : x < 0)
                         : (opc === 12 ? x >= 0 : x <= 0);
            out = t ? em : 0n;
          }
          r |= out << BigInt(i * esize);
        }
        v[rd] = r & (Q ? M128 : M64);
        pc = nextPc; return true;
      }
      if (opc === 24 || opc === 25 || opc === 26 || opc === 27 || opc === 31) {
        // FRINTP (24, U=0), FRINTZ (25, U=0), FRINTI (25, U=1),
        // FCVTPS/FCVTPU (26), FCVTZS/FCVTZU (27), FSQRT (31, U=1).
        if (size < 2 || (size === 3 && !Q)) return undef(insn);
        if (opc === 24 && U) return undef(insn);
        if (opc === 31 && !U) return undef(insn);
        const isD = size === 3, esize = isD ? 64 : 32, lanes = (Q ? 128 : 64) / esize;
        const buf = new DataView(new ArrayBuffer(16));
        const getF = (val, i) => { buf.setBigUint64(0, (val >> BigInt(i * esize)) & (isD ? M64 : 0xFFFFFFFFn), true); return isD ? buf.getFloat64(0, true) : buf.getFloat32(0, true); };
        const setF = (x) => { if (isD) { buf.setFloat64(0, x, true); return buf.getBigUint64(0, true); } buf.setFloat32(0, Math.fround(x), true); return BigInt(buf.getUint32(0, true)); };
        const rne = (x) => { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (Math.abs(f % 2) === 0 ? f : f + 1); };
        const isCvt = opc === 26 || opc === 27;
        let r = 0n;
        for (let i = 0; i < lanes; i++) {
          const x = getF(v[rn], i);
          let out;
          if (isCvt) {
            const sgn = !U;                                      // PS/ZS signed, PU/ZU unsigned
            const mode = opc === 26 ? 1 : 3;                     // P = ceil, Z = trunc
            let q;
            if (Number.isNaN(x)) q = 0n;
            else {
              const fl = mode === 1 ? Math.ceil(x) : Math.trunc(x);
              if (sgn) { const mn = -(2n ** BigInt(esize - 1)), mx = 2n ** BigInt(esize - 1) - 1n; q = fl === Infinity ? mx : fl === -Infinity ? mn : BigInt(fl); if (q > mx) q = mx; if (q < mn) q = mn; }
              else { const mx = 2n ** BigInt(esize) - 1n; q = fl === Infinity ? mx : fl < 0 ? 0n : BigInt(fl); if (q > mx) q = mx; }
            }
            out = q & (isD ? M64 : 0xFFFFFFFFn);
          } else if (opc === 31) out = setF(Math.sqrt(x));
          else {
            const mode = opc === 24 ? 1 : opc === 25 && !U ? 3 : 0;  // P / Z / I(=N under reset FPCR)
            const fl = mode === 1 ? Math.ceil(x) : mode === 3 ? Math.trunc(x) : rne(x);
            out = setF(fl);
          }
          r |= out << BigInt(i * esize);
        }
        v[rd] = r & (Q ? M128 : M64);
        pc = nextPc; return true;
      }
      return undef(insn);
    }
    if ((insn & 0x3F00FC00) === 0x0E00E000) {
      // PMULL / PMULL2 (stage-5 frontier 32): polynomial (carryless)
      // multiply. size (bits 23:22): 0 = 8-bit lanes -> 16-bit, 3 =
      // 64-bit -> 128-bit (1 and 2 unallocated). Q (bit 30) selects
      // the upper halves of the sources (PMULL2). Kernel words:
      // pmull2 v1.1q, v0.2d, v2.2d = 0x4EE2E001 (GHASH, aes_gcm POST).
      const size = (insn >> 22) & 3, hi = ((insn >> 30) & 1) === 1;
      const clmul = (a, b) => { let r = 0n; while (b !== 0n) { if (b & 1n) r ^= a; a <<= 1n; b >>= 1n; } return r; };
      if (size === 3) {
        const a = hi ? (v[rn] >> 64n) & M64 : v[rn] & M64;
        const b = hi ? (v[rm] >> 64n) & M64 : v[rm] & M64;
        v[rd] = clmul(a, b) & M128;
      } else if (size === 0) {
        const off = hi ? 64n : 0n;
        let r = 0n;
        for (let i = 0; i < 8; i++) {
          const a = (v[rn] >> (off + BigInt(8 * i))) & 0xFFn;
          const b = (v[rm] >> (off + BigInt(8 * i))) & 0xFFn;
          r |= clmul(a, b) << BigInt(16 * i);
        }
        v[rd] = r & M128;
      } else return undef(insn);
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x5E282800) {                   // SHA256SU0 (frontier 29): W + SSIG0(next W)
      const L = (val, i) => Number((val >> BigInt(32 * i)) & 0xFFFFFFFFn);
      const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
      const ssig0 = (x) => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const a = [0, 1, 2, 3].map(i => L(v[rd], i)), b = [0, 1, 2, 3].map(i => L(v[rn], i));
      let r = 0n;
      for (let j = 3; j >= 0; j--) r = (r << 32n) | BigInt((a[j] + ssig0(j < 3 ? a[j + 1] : b[0])) >>> 0);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x5E280800) {                   // SHA1H (frontier 28): Sd = ROTL32(Sn, 30)
      const x = Number(v[rn] & 0xFFFFFFFFn);
      v[rd] = BigInt(((x << 30) | (x >>> 2)) >>> 0);
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFFFC00) >>> 0) === 0x5E281800) {                   // SHA1SU1 (frontier 28): last schedule term + ROTL1
      // (the Vm operand is in the Rn field — kernel word 0x5E281860 has Rn = 3)
      const L = (val, i) => Number((val >> BigInt(32 * i)) & 0xFFFFFFFFn);
      const rotl1 = (x) => ((x << 1) | (x >>> 31)) >>> 0;
      const a = [0, 1, 2, 3].map(i => L(v[rd], i)), c = [0, 1, 2, 3].map(i => L(v[rn], i));
      const o0 = rotl1(a[0] ^ c[1]);
      const out = [o0, rotl1(a[1] ^ c[2]), rotl1(a[2] ^ c[3]), rotl1(a[3] ^ o0)];
      let r = 0n;
      for (let j = 3; j >= 0; j--) r = (r << 32n) | BigInt(out[j]);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xBFF3FC00) >>> 0) === 0x2E200800 || ((insn & 0xBFF3FC00) >>> 0) === 0x0E200800) {
      // REV32 / REV64 (stage-5 frontier 27): reverse bytes within each
      // 32-bit (U=1) or 64-bit (U=0) element. size field is the source
      // view only; the reversal unit is fixed by U.
      const U = (insn >>> 29) & 1, Q = (insn >>> 30) & 1, size = (insn >> 22) & 3;
      if (U === 1 && size > 1) return undef(insn);
      if (U === 0 && size > 2) return undef(insn);
      const unit = U === 1 ? 4 : 8, total = Q ? 16 : 8;
      let r = 0n;
      for (let base = 0; base < total; base += unit)
        for (let i = 0; i < unit; i++)
          r |= ((v[rn] >> BigInt(8 * (base + i))) & 0xFFn) << BigInt(8 * (base + unit - 1 - i));
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xBFE08C00) >>> 0) === 0x0E000000) {                     // TBL / TBX (stage-5 frontier 24): table lookup across 1-4 source registers
      const Q = (insn >>> 30) & 1, len = (insn >> 13) & 3, tbx = (insn >> 12) & 1;
      const table = [];
      for (let r = 0; r <= len; r++) { const src = v[(rn + r) & 31]; for (let i = 0; i < 16; i++) table.push(Number((src >> BigInt(8 * i)) & 0xFFn)); }
      const idx = [], old = [];
      for (let i = 0; i < 16; i++) { idx.push(Number((v[rm] >> BigInt(8 * i)) & 0xFFn)); old.push(Number((v[rd] >> BigInt(8 * i)) & 0xFFn)); }
      const n = Q ? 16 : 8;
      let r = 0n;
      for (let i = n - 1; i >= 0; i--) r = (r << 8n) | BigInt(idx[i] < table.length ? table[idx[i]] : (tbx ? old[i] : 0));
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xBFE08400) >>> 0) === 0x2E000000) {                     // EXT (byte extract from concatenated pair)
      const Q = (insn >>> 30) & 1, imm4 = (insn >> 11) & 0xF, size = Q ? 16 : 8;
      const cat = [];
      for (let i = 0; i < size; i++) cat.push(Number((v[rn] >> BigInt(8 * i)) & 0xFFn));
      for (let i = 0; i < size; i++) cat.push(Number((v[rm] >> BigInt(8 * i)) & 0xFFn));
      let r = 0n;
      for (let i = size - 1; i >= 0; i--) r = (r << 8n) | BigInt(cat[imm4 + i]);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    if (((insn & 0xBFE0FC00) >>> 0) === 0x0E000400) {                     // DUP (element): replicate one lane of Vn
      const imm5 = (insn >> 16) & 31;
      let tz = 0; while (((imm5 >> tz) & 1) === 0) tz++;
      const esize = 8 << tz, idx = imm5 >> (tz + 1), em = (1n << BigInt(esize)) - 1n;
      const Q = (insn >>> 30) & 1;
      const val = (v[rn] >> BigInt(idx * esize)) & em;
      let r = 0n; const lanes = (Q ? 128 : 64) / esize;
      for (let i = 0; i < lanes; i++) r |= val << BigInt(i * esize);
      v[rd] = r & M128;
      pc = nextPc; return true;
    }
    {
      const fam = insn & 0x9F00FC00;
      if (fam === 0x0E000C00 || fam === 0x0E001C00 || fam === 0x0E003C00) {
        // DUP / INS / UMOV+SMOV (copy between GPR and vector lanes)
        const imm5 = (insn >> 16) & 31;
        let tz = 0; while (((imm5 >> tz) & 1) === 0) tz++;
        const esize = 8 << tz, idx = imm5 >> (tz + 1), em = (1n << BigInt(esize)) - 1n;
        const Q = (insn >>> 30) & 1;
        if (fam === 0x0E000C00) {                                         // DUP (general)
          const val = getReg(rn, false) & em;
          let r = 0n; const lanes = (Q ? 128 : 64) / esize;
          for (let i = 0; i < lanes; i++) r |= val << BigInt(i * esize);
          v[rd] = r & M128;
        } else if (fam === 0x0E001C00) {                                  // INS (general)
          const val = getReg(rn, false) & em;
          v[rd] = (v[rd] & ~(em << BigInt(idx * esize))) | (val << BigInt(idx * esize));
        } else {                                                          // UMOV / SMOV
          let val = (v[rn] >> BigInt(idx * esize)) & em;
          if (((insn >> 29) & 1) === 1 && (val & (1n << BigInt(esize - 1))) !== 0n) val |= ~em;  // SMOV sign-extend
          setReg(rd, val, false);
        }
        pc = nextPc; return true;
      }
    }

    // --- ADR / ADRP ---
    if ((insn & 0x1F000000) === 0x10000000) {
      let imm = BigInt(((insn >> 3) & 0x1FFFFC) | ((insn >> 29) & 3));
      if (imm & 0x100000n) imm |= ~0x1FFFFFn;
      if (sf) setReg(rd, ((pc & ~0xFFFn) + (imm << 12n)) & M64, false);
      else setReg(rd, (pc + imm) & M64, false);
      pc = nextPc; return true;
    }

    // --- data-processing immediate ---
    const dpi = ((insn >>> 25) & 0xF);
    if (dpi === 8 || dpi === 9) {
      const op6 = (insn >>> 23) & 0x3F;
      if (op6 === 0x22 || op6 === 0x23) {                                        // ADD/SUB imm
        const isSub = (insn >>> 30) & 1, setF = (insn >>> 29) & 1;
        let imm = BigInt((insn >> 10) & 0xFFF);
        if ((insn >> 22) & 1) imm <<= 12n;
        const a = getReg(rn, true) & wmask;
        const r = isSub ? (a - imm) & M64 : (a + imm) & M64;
        if (setF) { if (isSub) flagsSub(a, imm, r, bits); else flagsAdd(a, imm, r, bits); }
        if (!(setF && rd === 31)) setReg(rd, r & wmask, !setF);
        pc = nextPc; return true;
      }
      if (op6 === 0x24) {                                                        // logical imm
        const opc = (insn >>> 29) & 3;
        const imm = decodeBitmask((insn >> 22) & 1, (insn >> 16) & 0x3F, (insn >> 10) & 0x3F, bits);
        if (imm === null) return undef(insn);
        const a = getReg(rn, false) & wmask;
        let r = opc === 1 ? (a | imm) : opc === 2 ? (a ^ imm) : (a & imm);
        r &= wmask;
        if (opc === 3) flagsLogic(r, bits);
        // AND/ORR/EOR (immediate) write SP when Rd = 31 (H-ANDSP: `and sp, x9, #~0x3f` stack realign);
        // ANDS writes XZR there.
        if (opc === 3) { if (rd !== 31) setReg(rd, r, false); }
        else setReg(rd, r, true);
        pc = nextPc; return true;
      }
      if (op6 === 0x25) {                                                        // move wide
        const opc = (insn >>> 29) & 3, hw = ((insn >> 21) & 3) * 16;
        const imm16 = BigInt((insn >> 5) & 0xFFFF);
        let r;
        if (opc === 2) r = imm16 << BigInt(hw);
        else if (opc === 0) r = (~(imm16 << BigInt(hw))) & M64;
        else if (opc === 3) r = (getReg(rd, false) & ~(0xFFFFn << BigInt(hw))) | (imm16 << BigInt(hw));
        else return undef(insn);
        setReg(rd, r & wmask, false);
        pc = nextPc; return true;
      }
      if (op6 === 0x26) {                                                        // bitfield
        const opc = (insn >>> 29) & 3;
        if (((insn >> 22) & 1) !== sf) return undef(insn);
        const immr = (insn >> 16) & 0x3F, imms = (insn >> 10) & 0x3F;
        const src = getReg(rn, false) & wmask;
        let r;
        if (imms >= immr) {
          const width = imms - immr + 1, m = (1n << BigInt(width)) - 1n;
          const field = (src >> BigInt(immr)) & m;
          if (opc === 1) r = ((getReg(rd, false) & wmask) & ~m) | field;         // BFM
          else if (opc === 0) r = sext(field, width) & wmask;                    // SBFM
          else r = field;                                                        // UBFM
        } else {
          const m = ((1n << BigInt(imms + 1)) - 1n) << BigInt(bits - immr);
          const field = (src << BigInt(bits - immr)) & m;
          if (opc === 1) r = ((getReg(rd, false) & wmask) & ~m) | field;
          else if (opc === 0) {                                                  // SBFIZ: sign-extended insert
            // (ASR-immediate has imms = datasize-1, so it always lands in
            // the extract branch above; this branch is the insert form.
            // Stage-5 frontier 10: the old "ASR form" here returned ~0 for
            // the kernel's sbfiz x22, x12, #14, #32 and zeroed a zone
            // chunk base, faulting the boot at VA 0x118.)
            const fv = src & ((1n << BigInt(imms + 1)) - 1n);
            r = (sext(fv, imms + 1) << BigInt(bits - immr)) & wmask;
          }
          else r = field;                                                        // LSL form
        }
        setReg(rd, r & wmask, false);
        pc = nextPc; return true;
      }
      if (op6 === 0x27) {                                                        // EXTR
        const concat = (getReg(rn, false) & wmask) << BigInt(bits) | (getReg(rm, false) & wmask);
        setReg(rd, (concat >> BigInt((insn >> 10) & 0x3F)) & wmask, false);
        pc = nextPc; return true;
      }
    }

    // --- branches ---
    if ((insn & 0x7C000000) === 0x14000000) {                                    // B / BL
      let imm = BigInt(insn & 0x3FFFFFF);
      if (imm & 0x2000000n) imm |= ~0x3FFFFFFn;
      if ((insn >>> 31) & 1) setReg(30, nextPc, false);
      pc = (pc + (imm << 2n)) & M64; return true;
    }
    if ((insn & 0xFF000010) === 0x54000000) {                                    // B.cond
      let imm = BigInt((insn >> 5) & 0x7FFFF);
      if (imm & 0x40000n) imm |= ~0x7FFFFn;
      pc = condHolds(insn & 0xF) ? (pc + (imm << 2n)) & M64 : nextPc; return true;
    }
    if ((insn & 0x7E000000) === 0x34000000) {                                    // CBZ / CBNZ
      let imm = BigInt((insn >> 5) & 0x7FFFF);
      if (imm & 0x40000n) imm |= ~0x7FFFFn;
      const isz = (getReg(rd, false) & wmask) === 0n;
      pc = (((insn >>> 24) & 1) ? !isz : isz) ? (pc + (imm << 2n)) & M64 : nextPc; return true;
    }
    if ((insn & 0x7E000000) === 0x36000000) {                                    // TBZ / TBNZ
      const bpos = (((insn >>> 31) & 1) << 5) | ((insn >> 19) & 0x1F);
      let imm = BigInt((insn >> 5) & 0x3FFF);
      if (imm & 0x2000n) imm |= ~0x3FFFn;
      const bit = (getReg(rd, false) >> BigInt(bpos)) & 1n;
      pc = (((insn >>> 24) & 1) ? bit === 1n : bit === 0n) ? (pc + (imm << 2n)) & M64 : nextPc; return true;
    }
    if (((insn & 0xFFFFFC1F) >>> 0) === 0xD61F0000) { pc = getReg(rn, false); return true; }              // BR
    if (((insn & 0xFFFFFC1F) >>> 0) === 0xD63F0000) { setReg(30, nextPc, false); pc = getReg(rn, false); return true; } // BLR
    if ((insn >>> 0) === 0xD65F0BFF || (insn >>> 0) === 0xD65F0FFF) { pc = pacStrip(getReg(30, false)); return true; } // RETAA / RETAB: authenticated (stripped) LR
    {
      // Pointer-authenticated branches (FEAT_PAuth): BRAA/BRAB, BLRAA/BLRAB
      // (target in Rn, modifier in Rd), BRAAZ/BRABZ, BLRAAZ/BLRABZ (Rd = 11111).
      // Authentication is not modelled, consistent with RETAA/RETAB: branch to
      // the raw pointer. Frontier case: BLRAA x27, x26 = 0xD73F0B7A.
      const top = (insn & 0xFFFF0000) >>> 0;
      if ((top === 0xD71F0000 || top === 0xD73F0000) && ((insn >> 11) & 1) === 1) {
        const t = pacStrip(getReg(rn, false));
        if (top === 0xD73F0000) setReg(30, nextPc, false);
        pc = t; return true;
      }
      if ((top === 0xD61F0000 || top === 0xD63F0000) && ((insn >> 10) & 3) === 2 && (insn & 31) === 31) {
        const t = pacStrip(getReg(rn, false));
        if (top === 0xD63F0000) setReg(30, nextPc, false);
        pc = t; return true;
      }
    }
    if (((insn & 0xFFFFFC1F) >>> 0) === 0xD65F0000) { pc = getReg(rn, false); return true; }              // RET

    // LDPSW Xt1, Xt2, [Xn]: post-index 0x68C, signed offset 0x694, pre-index 0x69C (bits 31:22)
    { const top = insn >>> 22;
      if (top === 0x1A3 || top === 0x1A5 || top === 0x1A7) {
        const rt2 = (insn >> 10) & 31;
        let imm = BigInt((insn >> 15) & 0x7F); if (imm & 0x40n) imm |= ~0x7Fn; imm *= 4n;
        const base = getReg(rn, true), addr = (base + imm) & M64, a0 = top === 0x1A3 ? base : addr;
        const sx = w => (w & 0x80000000n) ? (w | 0xFFFFFFFF00000000n) : w;
        const w1 = sx(readMem(a0, 4)), w2 = sx(readMem(a0 + 4n, 4));
        setReg(rd, w1, false); setReg(rt2, w2, false);
        if (top !== 0x1A5) setReg(rn, addr, true);
        pc = nextPc; return true;
      } }
    // --- loads & stores: pairs ---
    if ((insn & 0x7A000000) === 0x28000000) {
      const opc = (insn >>> 30) & 3;
      if (opc === 1 || opc === 3) return undef(insn);                            // SIMD pairs: later
      const size = opc === 2 ? 8 : 4;
      const L = (insn >> 22) & 1, mode = (insn >>> 23) & 7;
      const rt2 = (insn >> 10) & 31;
      let imm = BigInt(insn >> 15 & 0x7F);
      if (imm & 0x40n) imm |= ~0x7Fn;
      imm *= BigInt(size);
      const base = getReg(rn, true);
      let addr = base;
      if (mode === 2 || mode === 0) addr = base + imm;                           // signed offset (010) / LDNP+STNP (000, non-temporal hint ignored)
      else if (mode === 3 || mode === 1) addr = base + imm;                      // pre (011) / post handled below
      else if (mode === 6 || mode === 7) addr = base + imm;
      else return undef(insn);
      const isPre = mode === 3 || mode === 7, isPost = mode === 1 || mode === 5;
      const a0 = isPost ? base : addr;
      if (L) {
        setReg(rd, readMem(a0, size), false);
        setReg(rt2, readMem(a0 + BigInt(size), size), false);
      } else {
        writeMem(a0, getReg(rd, false), size);
        writeMem(a0 + BigInt(size), getReg(rt2, false), size);
      }
      if (isPre || isPost) setReg(rn, addr, true);
      pc = nextPc; return true;
    }

    // --- loads & stores: single ---
    if (((insn & 0xFFE0FC00) >>> 0) === 0x9AC03000) {                            // PACGA (stage-5 frontier 16)
      // Pointer Authentication generic code: architecturally QARMA over
      // (Rn = data, Rm = modifier) keyed by APGAKey_EL1. The exact QARMA
      // variant is IMP-DEF; every kernel use on the boot path is
      // compute-and-compare (chained struct hashes), so what the machine
      // must provide is a deterministic, key-dependent function — this is
      // a 6-round ARX mix over data/modifier/both key halves. The key is
      // whatever the kernel itself programmed via MSR (0 if never set).
      const klo = sysregs.get("3,0,2,3,1") || 0n, khi = sysregs.get("3,0,2,3,2") || 0n;
      let x = (getReg(rn, false) ^ klo) & M64;
      const mod = getReg(rm, false);
      const rot = (v, s) => ((v << BigInt(s)) | (v >> BigInt(64 - s))) & M64;
      for (let i = 0; i < 6; i++) {
        x = (x + (mod ^ khi ^ BigInt(i * 0x9E3779B97F4A7C15))) & M64;
        x = rot(x, 23);
        x = (x * 0xBF58476D1CE4E5B9n) & M64;
        x ^= x >> 29n;
        x = rot(x, 41);
        x = (x * 0x94D049BB133111EBn) & M64;
        x ^= x >> 32n;
      }
      setReg(rd, x & M64, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x3F000000) === 0x19000000 && ((insn >> 21) & 1) === 0) {
      // STLUR / LDAPUR + sign-extending LDAPURSB/SH/SW (stage-5 frontier 9):
      // unscaled ordered load/store, imm9 offset, no writeback; ordering
      // semantics are no-ops in this single-CPU model. Layout calibrated
      // vs capstone: bit 23 = sign-extending load family, bit 22 = load
      // (or W-destination in the sign family).
      const size = (insn >>> 30) & 3, bytes = 1 << size;
      let imm = BigInt((insn >> 12) & 0x1FF);
      if (imm & 0x100n) imm |= ~0x1FFn;
      const addr = (getReg(rn, true) + imm) & M64;
      const b23 = (insn >> 23) & 1, b22 = (insn >> 22) & 1;
      if (!b23 && !b22) writeMem(addr, getReg(rd, false), bytes);              // STLUR
      else if (!b23) setReg(rd, readMem(addr, bytes), false);                  // LDAPUR (zero-extended)
      else {                                                                   // LDAPURSB/SH/SW
        if (size === 3) return undef(insn);
        let val = sext(readMem(addr, bytes), bytes * 8);
        if (b22) val &= 0xFFFFFFFFn;
        setReg(rd, val, false);
      }
      pc = nextPc; return true;
    }
    if ((insn & 0x3F000000) === 0x18000000) {                                    // LDR literal (V=0 only; SIMD form lives in the AdvSIMD block)
      const opc = (insn >>> 30) & 3;
      if (opc === 3) { pc = nextPc; return true; }                              // PRFM literal: prefetch hint, no-op
      let imm = BigInt((insn >> 5) & 0x7FFFF);
      if (imm & 0x40000n) imm |= ~0x7FFFFn;
      const addr = (pc + (imm << 2n)) & M64;
      if (opc === 0) setReg(rd, readMem(addr, 4), false);
      else if (opc === 1) setReg(rd, readMem(addr, 8), false);
      else setReg(rd, sext(readMem(addr, 4), 32), false);                        // LDRSW
      pc = nextPc; return true;
    }
    if ((insn & 0x3F200C00) === 0x38200000) {                                    // LSE atomics: LDADD/LDCLR/LDEOR/LDSET/LDSMAX/LDSMIN/LDUMAX/LDUMIN/SWP
      // bits 29:24 = 111010 with bit 21 = 1 AND bits 11:10 = 00
      // (stage-5 frontiers 6+7). These words also match the load/store
      // mask below, which used to claim them and execute e.g. LDADD as a
      // random unscaled load/store. The bits 11:10 = 00 term is
      // load-bearing: without it this block also claims LDR/STR
      // register-offset words (bits 11:10 = 10) — it executed the
      // chained-fixup veneer's `ldrsw x16, [x17, x16, lsl #2]` as an
      // LDUMIN that zeroed the jump-table entry it was reading.
      // A/L ordering variants are no-ops in this single-CPU model.
      // Opcode map (bit 15 = o3, bits 14:12 = opc) calibrated vs capstone.
      const size = (insn >>> 30) & 3, bytes = 1 << size, addr = getReg(rn, true);
      const rs = (insn >> 16) & 31, o3 = (insn >> 15) & 1, opc = (insn >> 12) & 7;
      const m = (1n << BigInt(bytes * 8)) - 1n;
      const old = readMem(addr, bytes) & m, opnd = getReg(rs, false) & m;
      const sgn = (x) => (x & (1n << BigInt(bytes * 8 - 1))) !== 0n ? x - (1n << BigInt(bytes * 8)) : x;
      let nv;
      if (o3 === 1 && opc === 4 && rs === 31) {                                  // LDAPR (stage-5 frontier 11)
        // Load-Acquire RCpc (register form) shares this space: bits
        // 15:12 = 1100 with Rs = 11111 (capstone: any other Rs here is
        // unallocated). Plain load in this single-CPU model.
        setReg(rd, old, false);
        pc = nextPc; return true;
      }
      if (o3) { if (opc !== 0) return undef(insn); nv = opnd; }                  // SWP
      else if (opc === 0) nv = (old + opnd) & m;                                 // LDADD
      else if (opc === 1) nv = old & ~opnd & m;                                  // LDCLR
      else if (opc === 2) nv = old ^ opnd;                                       // LDEOR
      else if (opc === 3) nv = old | opnd;                                       // LDSET
      else if (opc === 4) nv = sgn(old) >= sgn(opnd) ? old : opnd;               // LDSMAX
      else if (opc === 5) nv = sgn(old) <= sgn(opnd) ? old : opnd;               // LDSMIN
      else if (opc === 6) nv = old >= opnd ? old : opnd;                         // LDUMAX
      else nv = old <= opnd ? old : opnd;                                        // LDUMIN
      writeMem(addr, nv, bytes);
      setReg(rd, old, false);
      pc = nextPc; return true;
    }
    if (((insn & 0xFFA00400) >>> 0) === 0xF8200400) {
      // LDRAA / LDRAB (f496): load with pointer authentication, 64-bit only.
      // Offset = sign-extended imm9 << 3; bit 22 = key A/B (keys not
      // modelled — both strip identically); bit 11 = pre-index writeback
      // of the effective address. Without this handler the word fell into
      // the generic load/store space below and executed as a pre-index
      // STR with imm = imm9: dyld's authenticated vtable dispatch
      // (LDRAA x9, [x8, #0x78]!) stored a stale register into the vtable
      // and launchd called through 0x5. Authentication = pacStrip, the
      // same no-key model as AUTIA / BLRAA.
      let imm = BigInt((insn >> 12) & 0x1FF);
      if (imm & 0x100n) imm -= 0x200n;
      const addr = (getReg(rn, true) + ((imm << 3n) & M64)) & M64;
      setReg(rd, pacStrip(readMem(addr, 8)), false);
      if ((insn >> 11) & 1) setReg(rn, addr, true);
      pc = nextPc; return true;
    }
    if ((insn & 0x3B000000) === 0x39000000 || (insn & 0x3B000000) === 0x38000000) {
      const size = (insn >>> 30) & 3, opc = (insn >>> 22) & 3;
      const bytes = 1 << size;
      if (size === 3 && opc === 3 && ((insn & 0x3B000000) === 0x39000000)) { pc = nextPc; return true; } // PRFM
      const base = getReg(rn, true);
      let addr, writeback = null;
      if ((insn & 0x3B000000) === 0x39000000) {                                   // unsigned offset
        addr = base + BigInt(((insn >> 10) & 0xFFF) * bytes);
      } else if (((insn >> 21) & 1) && ((insn >> 10) & 3) === 2) {               // register offset
        const opt = (insn >> 13) & 7, sh = ((insn >> 12) & 1) ? size : 0;
        let ext = getReg(rm, false);
        if (opt === 2) ext &= 0xFFFFFFFFn;
        else if (opt === 6) ext = sext(ext & 0xFFFFFFFFn, 32);
        else if (opt !== 3 && opt !== 7) return undef(insn);
        addr = (base + ((ext << BigInt(sh)) & M64)) & M64;
      } else {
        let imm = BigInt((insn >> 12) & 0x1FF);
        if (imm & 0x100n) imm |= ~0x1FFn;
        const mode = (insn >> 10) & 3;
        if (mode === 0) addr = base + imm;                                       // unscaled
        else if (mode === 3) { addr = base + imm; writeback = addr; }            // pre-index
        else if (mode === 1) { addr = base; writeback = base + imm; }            // post-index
        else return undef(insn);
      }
      if (opc === 0) {
        writeMem(addr, getReg(rd, false), bytes);
      } else {
        const raw = readMem(addr, bytes);
        let val;
        if (opc === 1) val = raw;
        else if (opc === 2) val = sext(raw, bytes * 8) & (sf ? M64 : 0xFFFFFFFFn);
        else val = sext(raw, bytes * 8);
        setReg(rd, (sf || opc === 3) ? val : val & 0xFFFFFFFFn, false);
      }
      if (writeback !== null) setReg(rn, writeback, true);
      pc = nextPc; return true;
    }
    if ((insn & 0x3F000000) === 0x08000000) {                                    // exclusives + CAS (stage-5 frontier 6)
      // This space was originally a "simple model" that treated every word
      // as a plain load or store — including CAS, which it executed as a
      // load that never stored. A CAS-based lock acquire then "succeeded"
      // without ever writing the lock word, and the matching
      // lck_rw_unlock_exclusive panicked: lock held in wrong mode.
      // Single-CPU model: exclusives always succeed, CAS is exact.
      // Field layout calibrated against capstone decodes.
      const size = (insn >>> 30) & 3, bytes = 1 << size, addr = getReg(rn, true);
      const rs = (insn >> 16) & 31, rt2 = (insn >> 10) & 31;
      const m = (1n << BigInt(bytes * 8)) - 1n;
      const kind = (insn >> 21) & 3, bit23 = (insn >> 23) & 1, o3 = (insn >> 15) & 1;
      // This space also holds LDAR/STLR, which the old simple model
      // handled by luck via bit 21; a CAS-first decode misroutes them.
      // True layout (capstone-calibrated): with bit 23 set, kind 1 = CAS,
      // kind 3 = CASA (bit 15 = release for both), kind 0 + bit 15 +
      // Rs/Rt2 = 11111 = STLR, kind 2 + bit 15 + Rs/Rt2 = 11111 = LDAR.
      if (bit23 === 1 && (kind === 1 || kind === 3)) {                           // CAS / CASL / CASA / CASAL
        if (rt2 !== 31) return undef(insn);
        // ARM semantics: compare [Rn] against Rs; on match store Rt;
        // the OLD value is written back to **Rs**, not Rt (stage-5
        // frontier 15: writing it to Rt made every `casal Rs, Rt, [Rn];
        // cmp Rs, #0` retry loop spin forever, since Rs never changed).
        const expected = getReg(rs, false) & m;
        const old = readMem(addr, bytes) & m;
        if (old === expected) writeMem(addr, getReg(rd, false) & m, bytes);
        setReg(rs, old, false);
        pc = nextPc; return true;
      }
      if (bit23 === 1 && kind === 0 && o3 === 1 && rs === 31 && rt2 === 31) { writeMem(addr, getReg(rd, false), bytes); pc = nextPc; return true; }  // STLR
      if (bit23 === 1 && kind === 2 && o3 === 1 && rs === 31 && rt2 === 31) { setReg(rd, readMem(addr, bytes), false); pc = nextPc; return true; }  // LDAR
      if (bit23 === 1 && kind === 0 && o3 === 0 && rs === 31 && rt2 === 31) { writeMem(addr, getReg(rd, false), bytes); pc = nextPc; return true; }  // STLLR (LORelease)
      if (bit23 === 1 && kind === 2 && o3 === 0 && rs === 31 && rt2 === 31) { setReg(rd, readMem(addr, bytes), false); pc = nextPc; return true; }  // LDLAR (LOAcquire)
      if (bit23 === 1) return undef(insn);
      // exclusives: kind 0 STXR, 1 STXP, 2 LDXR, 3 LDXP (bit 15 = acquire/release variant)
      if (kind === 0) { writeMem(addr, getReg(rd, false), bytes); if (rs !== 31) setReg(rs, 0n, false); }
      else if (kind === 1) { writeMem(addr, getReg(rd, false), bytes); writeMem(addr + BigInt(bytes), getReg(rt2, false), bytes); if (rs !== 31) setReg(rs, 0n, false); }
      else if (kind === 2) setReg(rd, readMem(addr, bytes), false);
      else { setReg(rd, readMem(addr, bytes), false); setReg(rt2, readMem(addr + BigInt(bytes), bytes), false); }
      pc = nextPc; return true;
    }

    // --- data-processing register ---
    if ((insn & 0x1FE00000) === 0x0B200000) {                                    // ADD/SUB extended reg
      const isSub = (insn >>> 30) & 1, setF = (insn >>> 29) & 1;
      const opt = (insn >> 13) & 7, sh = (insn >> 10) & 7;
      let ext = getReg(rm, false);
      const from = [8, 16, 32, 64][opt & 3];
      ext &= (1n << BigInt(from)) - 1n;
      if (opt >= 4) ext = sext(ext, from);
      ext = (ext << BigInt(sh)) & M64;
      const a = getReg(rn, true) & wmask;
      const r = isSub ? (a - ext) & M64 : (a + ext) & M64;
      if (setF) { if (isSub) flagsSub(a, ext, r, bits); else flagsAdd(a, ext, r, bits); }
      if (!(setF && rd === 31)) setReg(rd, r & wmask, !setF);
      pc = nextPc; return true;
    }
    if ((insn & 0x1F200000) === 0x0B000000) {                                    // ADD/SUB shifted reg
      const isSub = (insn >>> 30) & 1, setF = (insn >>> 29) & 1;
      const sht = (insn >> 22) & 3, amt = (insn >> 10) & 0x3F;
      if (sht === 3) return undef(insn);
      const b = shiftReg(getReg(rm, false), sht, amt, bits);
      const a = getReg(rn, false) & wmask;   // shifted-reg form: Rn/Rd 31 = XZR, never SP
      const r = isSub ? (a - b) & M64 : (a + b) & M64;   // (SP is only reachable in the imm/extended forms;
      if (setF) { if (isSub) flagsSub(a, b, r, bits); else flagsAdd(a, b, r, bits); }   // NEG = SUB Rd, XZR, Rm depends on this)
      if (!(setF && rd === 31)) setReg(rd, r & wmask, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x1F000000) === 0x0A000000) {                                    // logical shifted reg
      const opc = (insn >>> 29) & 3, sht = (insn >> 22) & 3, Nin = (insn >> 21) & 1;
      let b = shiftReg(getReg(rm, false), sht, (insn >> 10) & 0x3F, bits);
      if (Nin) b = (~b) & wmask;
      const a = getReg(rn, false) & wmask;
      let r = opc === 1 ? (a | b) : opc === 2 ? (a ^ b) : (a & b);
      r &= wmask;
      if (opc === 3) flagsLogic(r, bits);
      if (!(opc === 3 && rd === 31)) setReg(rd, r, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x1FE00000) === 0x1A000000) {                                    // ADC / SBC
      const isSub = (insn >>> 30) & 1, setF = (insn >>> 29) & 1;
      const a = getReg(rn, false) & wmask;
      let b = getReg(rm, false) & wmask;
      if (isSub) b = (~b) & wmask;
      // Stage-5 frontier 31: the carry-in must be captured BEFORE any
      // flag write. The old code called flagsAdd first (clobbering C)
      // and then read C for the "exact" computation, so ADCS/SBCS used
      // the carry of (a+b) instead of the true carry-in whenever the
      // two differed — corrupting long carry chains in ccn bignum
      // arithmetic (the FIPS POST RSA-2048 modexp came out wrong and
      // the kernel panicked "FIPS Kernel POST Failed (-6072)!").
      const cin = BigInt(C);
      const r = (a + b + cin) & M64;
      if (setF) {                                                                // exact NZCV for ADC/SBC
        const mask = wmask, sign = bits === 64 ? 0x8000000000000000n : 0x80000000n;
        const full = (a & mask) + (b & mask) + cin;
        N = (r & sign) ? 1 : 0; Z = ((r & mask) === 0n) ? 1 : 0;
        C = (full >> BigInt(bits)) & 1n ? 1 : 0;
        V = ((~(a ^ b) & (a ^ r)) & sign) ? 1 : 0;
      }
      setReg(rd, r & wmask, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x3FE00000) === 0x3A400000) {                                    // CCMP / CCMN (register + immediate)
      const isSub = (insn >>> 30) & 1;                                           // 1 = CCMP, 0 = CCMN
      const cond = (insn >> 12) & 0xF, nzcv = insn & 0xF;
      const a = getReg(rn, false) & wmask;
      const b = ((insn >> 11) & 1) === 1 ? BigInt((insn >> 16) & 0x1F) : (getReg(rm, false) & wmask);
      if (condHolds(cond)) {
        if (isSub) { const r = (a - b) & M64; flagsSub(a, b, r, bits); }
        else { const r = (a + b) & M64; flagsAdd(a, b, r, bits); }
      } else { N = (nzcv >> 3) & 1; Z = (nzcv >> 2) & 1; C = (nzcv >> 1) & 1; V = nzcv & 1; }
      pc = nextPc; return true;
    }
    if ((insn & 0x1FE00000) === 0x1A800000) {                                    // CSEL family
      const op = (insn >>> 30) & 1, op2 = (insn >> 10) & 3;
      const cond = (insn >> 12) & 0xF;
      const a = getReg(rn, false) & wmask, b = getReg(rm, false) & wmask;
      let alt;
      if (op === 0 && op2 === 0) alt = b;                                        // CSEL
      else if (op === 0 && op2 === 1) alt = (b + 1n) & M64;                      // CSINC
      else if (op === 1 && op2 === 0) alt = (~b) & M64;                          // CSINV
      else if (op === 1 && op2 === 1) alt = (-b) & M64;                          // CSNEG
      else return undef(insn);
      setReg(rd, (condHolds(cond) ? a : alt) & wmask, false);
      pc = nextPc; return true;
    }
    if (((insn & 0xFFFF0000) >>> 0) === 0xDAC10000) {
      // PACIA/PACIB/PACDA/PACDB/AUTIA/AUTIB/AUTDA/AUTDB (+Z forms) + XPACI/XPACD.
      // Signing is a no-op (keys are not modelled). Authentication and XPAC return
      // the canonical pointer, which is what hardware yields for a correctly signed
      // pointer (H-PAC): signed pointers that reach the core already carrying a PAC
      // field must be stripped, or the next load faults on a non-canonical address.
      // Must sit before DP 2-source, whose mask also matches 0xDAC1xxxx.
      const pop = (insn >> 10) & 0x3F;
      if ((pop >= 4 && pop <= 7) || (pop >= 12 && pop <= 15) || pop === 16 || pop === 17) setReg(rd, pacStrip(getReg(rd, false)), false);
      pc = nextPc; return true;
    }
    if ((insn & 0x5FE00000) === 0x5AC00000) {                                    // DP 1-source — must precede DP 2-source:
      const opc = (insn >> 10) & 0x3F;                                          // DP2's mask lacks the S bit and steals these
      const a = getReg(rn, false) & wmask;
      let r;
      if (opc === 0) {                                                           // RBIT
        r = 0n;
        for (let i = 0; i < bits; i++) if ((a >> BigInt(i)) & 1n) r |= 1n << BigInt(bits - 1 - i);
      } else if (opc === 1) {                                                    // REV16
        r = 0n;
        for (let i = 0; i < bits; i += 16) r |= ((a >> BigInt(i)) & 0xFFn) << BigInt(i + 8) | ((a >> BigInt(i + 8)) & 0xFFn) << BigInt(i);
      } else if (opc === 2 || opc === 3) {                                       // REV (32-bit / 64-bit forms)
        r = 0n;
        const nb = bits / 8;
        for (let i = 0; i < nb; i++) r |= ((a >> BigInt(8 * i)) & 0xFFn) << BigInt(8 * (nb - 1 - i));
      } else if (opc === 4) {                                                    // CLZ
        r = BigInt(bits);
        for (let i = bits - 1; i >= 0; i--) if ((a >> BigInt(i)) & 1n) { r = BigInt(bits - 1 - i); break; }
      } else if (opc === 5) {                                                    // CLS
        const sign = (a >> BigInt(bits - 1)) & 1n;
        r = BigInt(bits - 1);
        for (let i = bits - 2; i >= 0; i--) {
          if (((a >> BigInt(i)) & 1n) !== sign) { r = BigInt(bits - 2 - i); break; }
          if (i === 0) r = BigInt(bits - 1);
        }
      } else return undef(insn);
      setReg(rd, r & wmask, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x1FE00000) === 0x1AC00000) {                                    // DP 2-source
      const opc = (insn >> 10) & 0x3F;
      const a = getReg(rn, false) & wmask, b = getReg(rm, false) & wmask;
      let r;
      if (opc === 2) r = b === 0n ? 0n : a / b;                                  // UDIV
      else if (opc === 3) {                                                      // SDIV
        if (b === 0n) r = 0n;
        else {
          const sa = sval(a, bits), sb = sval(b, bits);
          const q = sa / sb;                                                     // BigInt division truncates toward zero
          r = q & wmask;
        }
      }
      else if (opc === 8) r = shiftReg(a, 0, Number(b & BigInt(bits - 1)), bits);   // LSLV
      else if (opc === 9) r = shiftReg(a, 1, Number(b & BigInt(bits - 1)), bits);   // LSRV
      else if (opc === 10) r = shiftReg(a, 2, Number(b & BigInt(bits - 1)), bits);  // ASRV
      else if (opc === 11) r = shiftReg(a, 3, Number(b & BigInt(bits - 1)), bits);  // RORV
      else return undef(insn);
      setReg(rd, r & wmask, false);
      pc = nextPc; return true;
    }
    if ((insn & 0x1FE00000) === 0x1B000000) {                                    // MADD / MSUB
      const ra = (insn >> 10) & 31, o0 = (insn >> 15) & 1;
      const prod = (getReg(rn, false) & wmask) * (getReg(rm, false) & wmask);
      const acc = getReg(ra, false) & wmask;
      setReg(rd, (o0 ? acc - prod : acc + prod) & wmask, false);
      pc = nextPc; return true;
    }
    if (((insn >>> 31) & 1) === 1 &&
        ((insn & 0x1FE00000) === 0x1B200000 || (insn & 0x1FE00000) === 0x1B400000 ||
         (insn & 0x1FE00000) === 0x1BA00000 || (insn & 0x1FE00000) === 0x1BC00000)) {
      // Multiply long / high: SMADDL/SMSUBL (op31 1), SMULH (2), UMADDL/UMSUBL (5), UMULH (6)
      const op31 = (insn >>> 21) & 7, o0 = (insn >> 15) & 1, ra = (insn >> 10) & 31;
      let r;
      if (op31 === 2 || op31 === 6) {                                           // SMULH / UMULH
        if (ra !== 31) return undef(insn);
        const a = getReg(rn, false), b = getReg(rm, false);
        if (op31 === 2) {
          const sa = (a & (1n << 63n)) ? a - (1n << 64n) : a;
          const sb = (b & (1n << 63n)) ? b - (1n << 64n) : b;
          r = (sa * sb) >> 64n;
        } else r = (a * b) >> 64n;
      } else {                                                                  // SMADDL / UMADDL family (32-bit sources)
        const a32 = getReg(rn, false) & 0xFFFFFFFFn, b32 = getReg(rm, false) & 0xFFFFFFFFn;
        let prod;
        if (op31 === 1) {
          const sa = (a32 & 0x80000000n) ? a32 - (1n << 32n) : a32;
          const sb = (b32 & 0x80000000n) ? b32 - (1n << 32n) : b32;
          prod = sa * sb;
        } else prod = a32 * b32;
        r = o0 ? getReg(ra, false) - prod : getReg(ra, false) + prod;
      }
      setReg(rd, r & M64, false);
      pc = nextPc; return true;
    }

    return undef(insn);
  }

  return {
    // Snapshot / restore (host tooling): the complete architectural + model state, so a run
    // can resume at a frontier instead of replaying ~460M instructions. Device models keep
    // their own state through optional d.snapshot()/d.restore(). Caches (TLB, fetch page)
    // are dropped, not saved: they refill from the restored tables.
    snapshot() {
      const pg = [];
      for (const [k, p] of pages) pg.push([k, p.slice()]);
      return { pages: pg, x: x.slice(), v: v.slice(), sp, pc, spsel, spAlt, curEl, N, Z, C, V, icount, status, trapInfo,
        mmuOn, sysregs: [...sysregs], gxfBank: [...gxfBank], inGL, gxfEnters, uartRxQueue: uartRxQueue.slice(),
        cntvDeadline, zvaSize, excCount, lastExc, daif, irqPin, idleSkip, asyncCount,
        devices: devices.map(d => d.snapshot ? d.snapshot() : null) };
    },
    restore(s) {
      pages.clear(); for (const [k, p] of s.pages) pages.set(k, p.slice());
      for (let i = 0; i < 31; i++) x[i] = s.x[i];
      for (let i = 0; i < 32; i++) v[i] = s.v[i];
      sp = s.sp; pc = s.pc; spsel = s.spsel; spAlt = s.spAlt; curEl = s.curEl ?? 1; N = s.N; Z = s.Z; C = s.C; V = s.V;
      icount = s.icount; status = s.status; trapInfo = s.trapInfo; mmuOn = s.mmuOn;
      sysregs.clear(); for (const [k, val] of s.sysregs) sysregs.set(k, val);
      gxfBank.clear(); for (const [k, val] of s.gxfBank) gxfBank.set(k, val);
      inGL = s.inGL; gxfEnters = s.gxfEnters;
      uartRxQueue.length = 0; uartRxQueue.push(...s.uartRxQueue);
      cntvDeadline = s.cntvDeadline; zvaSize = s.zvaSize; excCount = s.excCount; lastExc = s.lastExc;
      daif = s.daif ?? 0x3C0; irqPin = !!s.irqPin; idleSkip = s.idleSkip || 0; asyncCount = s.asyncCount || 0; recomputeTimer();
      (s.devices || []).forEach((ds, i) => { if (ds && devices[i] && devices[i].restore) devices[i].restore(ds); });
      devices.forEach(d => { if (d.afterRestore) d.afterRestore(); });
      tlb.clear(); tlbVa = -1; lpKey = -1; lpPage = undefined; fetchPaBase = -1n; fetchPage = null;
    },
    loadBytes, readMem, writeMem,
    get pc() { return pc; }, set pc(v) { pc = v & M64; },
    get sp() { return sp; }, set sp(v) { sp = v & M64; },
    get vregs() { return v; },
    get status() { return status; },
    get trapInfo() { return trapInfo; },
    get icount() { return icount; },
    get mmioLog() { return mmioLog; },
    get mmuOn() { return mmuOn; },
    addDevice(d) { devices.push(d); },
    setIrqPin(b) { irqPin = !!b; },
    get daif() { return daif; },
    get asyncExceptions() { return asyncCount; },
    get idleSkip() { return idleSkip; },
    get vtime() { return icount + idleSkip; },
    get ticksPerInsn() { return Number(tpi); },
    setTicksPerInsn(n) { tpi = BigInt(n); recomputeTimer(); },
    setJit(on) { jitOn = !!on; jitCache.clear(); jitPages.clear(); },
    get jitStats() { return jitStats; },
    jitCompileOne(word, at) { return jitInsn(word >>> 0, BigInt(at), 0); },
    jitRun, jitCache,
    get nzcv() { return (N << 3) | (Z << 2) | (C << 1) | V; },
    get devices() { return devices; },
    get inGL() { return inGL; },
    get gxfEnters() { return gxfEnters; },
    get exceptions() { return excCount; },
    get lastException() { return lastExc; },
    get undefLog() { return undefLog; },
    get curEl() { return curEl; },
    regs: x,
    sysregs, readPhys, writePhys,
    step,
    run(max) {
      let n = 0;
      if (status === "breakpoint") { status = "ready"; if (!step()) return status; n++; }
      while (n < max) {
        if (status === "halted" || status === "trap" || status === "undefined" || status === "wfi") break;
        if (breakpoints.size !== 0 && breakpoints.has(pc.toString(16))) {
          status = "breakpoint";
          trapInfo = "breakpoint at PC 0x" + pc.toString(16);
          break;
        }
        if (daif !== 0x3C0) {
          if (!(daif & 0x40) && (icount + idleSkip) >= fireAtVt && deliverAsync("fiq")) { /* FIQ taken */ }
          else if (!(daif & 0x80) && irqPin) deliverAsync("irq");
        }
        if (jitOn) { const k = jitRun(); if (k > 0) { n += k; continue; } }
        if (!step()) break;
        n++;
      }
      return status;
    },
    // ---- backdoor: open access to the fake phone ----
    getReg, setReg,
    breakpoints,
    watchVAs, watchLog, watchPAs, watchPALog,
    readWatchVAs, readWatchLog,
    addWatch(lo, hi) { watchVAs.push({ lo, hi }); },
    addWatchPA(lo, hi) { watchPAs.push({ lo, hi }); },
    addReadWatch(lo, hi) { readWatchVAs.push({ lo, hi }); },
    addBreakpoint(addr) { breakpoints.add((addr & M64).toString(16)); },
    clearBreakpoints() { breakpoints.clear(); },
    peekBytes(addr, len) {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) out[i] = Number(readMem(addr + BigInt(i), 1));
      return out;
    },
    peekQuiet(addr, len) {               // backdoor reads that never disturb the CPU state
      const s = status, t = trapInfo;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) out[i] = Number(readMem(addr + BigInt(i), 1));
      status = s; trapInfo = t;
      return out;
    },
    pokeQuiet(addr, bytes) {
      const s = status, t = trapInfo;
      for (let i = 0; i < bytes.length; i++) writeMem(addr + BigInt(i), BigInt(bytes[i]), 1);
      status = s; trapInfo = t;
    },
    lastPcs(n) {
      const out = [];
      for (let i = 0; i < Math.min(n, 64); i++) out.push(pcRing[(pcRingIdx - 1 - i + 128) & 63]);
      return out.reverse();
    },
    resume() { if (status === "breakpoint" || status === "wfi") status = "ready"; },
    queueUartRx(text) { for (const ch of String(text)) uartRxQueue.push(ch.charCodeAt(0) & 0xFF); },
    reset() {
      pages.clear(); sysregs.clear(); gxfBank.clear(); inGL = false; spsel = 1; spAlt = 0n; curEl = 1; gxfEnters = 0; mmioLog.clear(); fetchPaBase = -1n; fetchPage = null; cntvDeadline = null; daif = 0x3C0; irqPin = false; idleSkip = 0; fireAtVt = Infinity; asyncCount = 0;
      x.fill(0n); v.fill(0n); sp = 0n; pc = 0n; N = Z = C = V = 0;
      icount = 0; status = "ready"; trapInfo = ""; mmuOn = false;
    }
  };
}

if (typeof module !== "undefined") module.exports = { createMachine, DRAM_BASE, UART_BASE };
