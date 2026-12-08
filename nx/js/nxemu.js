"use strict";
/*
 * FakeDevice NX — JS host wrapper for the WebAssembly core (nx/src/nxcore.c).
 *
 * Exposes the same machine API as build/emu.js's createMachine() so the boot
 * chain (build/boot.js), device models (build/devices.js) and host tooling
 * (build/snap.cjs, run.cjs) work unchanged: only the CPU core moved into Wasm.
 * Device models stay in JS; the core calls back through the js_* imports for
 * MMIO on registered windows, UART output and stub-MMIO logging, exactly
 * where emu.js consults its devices array / onUart callback.
 *
 * All u64 values cross the Wasm boundary as BigInt.
 */
const M64 = 0xFFFFFFFFFFFFFFFFn;
const STATUS_NAMES = ["ready", "halted", "trap", "undefined", "wfi", "breakpoint"];
const GXF_BANKED = ["3,0,4,0,1", "3,0,4,0,0", "3,0,5,2,0", "3,0,6,0,0", "3,0,12,0,0"];
const DRAM_BASE = 0x800000000n, DRAM_END = 0x1000000000n;

function srEncode(key) {
  const [op0, op1, crn, crm, op2] = key.split(",").map(Number);
  return ((op0 << 14) | (op1 << 11) | (crn << 7) | (crm << 3) | op2) >>> 0;
}

/* Build the import object first (it only touches JS-side state), then bind
 * the instantiated module to get the machine API. */
function createNxHost(onUart, onLog, opts = {}) {
  const devices = [];
  const mmioLog = new Map();
  const breakpoints = new Set();
  let tpi = opts.ticksPerInsn || 41;
  const enc = new TextEncoder(), dec = new TextDecoder();

  const imports = {
    env: {
      js_mmio_read(idx, off, size) {
        const d = devices[idx];
        return d ? (d.read(off, size) & M64) : 0n;
      },
      js_mmio_write(idx, off, val, size) {
        const d = devices[idx];
        if (d) d.write(off, val, size);
      },
      js_dev_claims(idx, addr) {
        const d = devices[idx];
        return d && d.claims ? (d.claims(addr) ? 1 : 0) : 1;
      },
      js_mmio_stub(addr, size) {
        const k = "0x" + addr.toString(16);
        mmioLog.set(k, (mmioLog.get(k) || 0) + 1);
        return 0n;
      },
      js_mmio_stub_write(addr, val, size) {
        const k = "0x" + addr.toString(16);
        mmioLog.set(k, (mmioLog.get(k) || 0) + 1);
      },
      js_uart_tx(byte) { onUart(byte); },
      js_log(code) {
        if (code === 1) onLog("kernel set SCTLR_EL1.M — MMU on; addresses now translate through the kernel's own page tables");
      },
      js_jit_try_run() { return jitRef ? jitRef.tryRun() : 0; },
      js_jit_invalidate(paPage) { if (jitRef) jitRef.invalidate(paPage); },
      js_jit_flush_va() { if (jitRef) jitRef.flushVa(); },
    },
  };
  let jitRef = null;

  function bind(instance) {
    const { createNxJit } = require("./nxjit.js");
    jitRef = createNxJit(instance.exports, instance.exports.memory);
    // Wasm i64 returns arrive in JS as SIGNED BigInts; every u64-semantic
    // export is masked back to its unsigned bit pattern here, once.
    const ex = {};
    for (const k of Object.keys(instance.exports)) {
      const v = instance.exports[k];
      ex[k] = typeof v === "function"
        ? (...a) => { const r = v(...a); return typeof r === "bigint" ? r & M64 : r; }
        : v;
    }
    const mem = instance.exports.memory;
    ex.nx_init(tpi);
    function readCStr(ptr) {
      const u8 = new Uint8Array(mem.buffer);
      let end = ptr;
      while (u8[end]) end++;
      return dec.decode(u8.subarray(ptr, end));
    }
    function setCStr(fn, s) {
      const b = enc.encode(s);
      const p = ex.nx_str_scratch();
      const u8 = new Uint8Array(mem.buffer);
      u8.set(b, p); u8[p + b.length] = 0;
      fn(p);
    }
    function getReg(i, isSP) { return i === 31 ? (isSP ? ex.nx_sp() : 0n) : ex.nx_reg(i); }
    function setReg(i, val, isSP) {
      val &= M64;
      if (i === 31) { if (isSP) ex.nx_set_sp(val); return; }
      ex.nx_set_reg(i, val);
    }
    function readMem(addr, size) { return ex.nx_read_mem(BigInt(addr), size); }
    function writeMem(addr, val, size) { ex.nx_write_mem(BigInt(addr), BigInt(val) & M64, size); }
    function isRam(a) { return a >= DRAM_BASE && a < DRAM_END; }
    function loadBytes(addr, bytes) {
      addr = BigInt(addr);
      if (isRam(addr) && bytes.length && isRam(addr + BigInt(bytes.length - 1))) {
        let off = 0;
        while (off < bytes.length) {
          const a = addr + BigInt(off);
          const ptr = ex.nx_page_ptr_create(a);
          const po = Number(a & 0xFFFn);
          const n = Math.min(4096 - po, bytes.length - off);
          new Uint8Array(mem.buffer).set(bytes.subarray ? bytes.subarray(off, off + n) : bytes.slice(off, off + n), ptr + po);
          off += n;
        }
        return;
      }
      for (let i = 0; i < bytes.length; i++) writeMem(addr + BigInt(i), BigInt(bytes[i]), 1);
    }
    function collectSysregs() {
      const out = [];
      const n = ex.nx_sysreg_count();
      for (let i = 0; i < n; i++) {
        if (!ex.nx_sysreg_at_full(i)) break;
        out.push([readCStr(ex.nx_scratch_parts()), ex.nx_scratch_val()]);
      }
      return out;
    }

    const machine = {
      snapshot() {
        const pg = [];
        ex.nx_page_cursor_reset();
        while (ex.nx_page_next()) {
          const ptr = ex.nx_scratch_ptr();
          pg.push([Number(ex.nx_scratch_key()), new Uint8Array(mem.buffer).slice(ptr, ptr + 4096)]);
        }
        const x = [], v = [];
        for (let i = 0; i < 31; i++) x.push(ex.nx_reg(i));
        for (let i = 0; i < 32; i++) v.push(ex.nx_vreg_lo(i) | (ex.nx_vreg_hi(i) << 64n));
        const gxfBank = [];
        for (let i = 0; i < 5; i++) if (ex.nx_scratch_flag(i)) gxfBank.push([GXF_BANKED[i], ex.nx_gxf_bank_val(i)]);
        const nzcv = ex.nx_nzcv();
        return {
          pages: pg, x, v,
          sp: ex.nx_sp(), pc: ex.nx_pc(), spsel: ex.nx_spsel(), spAlt: ex.nx_spalt(), curEl: ex.nx_curel(),
          N: (nzcv >> 3) & 1, Z: (nzcv >> 2) & 1, C: (nzcv >> 1) & 1, V: nzcv & 1,
          icount: Number(ex.nx_icount()), status: STATUS_NAMES[ex.nx_status()], trapInfo: readCStr(ex.nx_trapinfo()),
          mmuOn: !!ex.nx_mmuon(), sysregs: collectSysregs(), gxfBank, inGL: !!ex.nx_in_gl(), gxfEnters: Number(ex.nx_gxf_enters()),
          uartRxQueue: Array.from({ length: ex.nx_uart_rx_count() }, (_, i) => ex.nx_uart_rx_at(i)),
          cntvDeadline: ex.nx_cntv_has() ? ex.nx_cntv_deadline_val() : null,
          zvaSize: ex.nx_zva_size(), excCount: Number(ex.nx_exc_count()), lastExc: readCStr(ex.nx_lastexc()),
          daif: Number(ex.nx_daif()), irqPin: !!ex.nx_irq_pin(), idleSkip: Number(ex.nx_idle_skip()), asyncCount: Number(ex.nx_async_count()),
          devices: devices.map(d => d.snapshot ? d.snapshot() : null),
        };
      },
      restore(s) {
        ex.nx_restore_begin();
        for (const [k, p] of s.pages) {
          const ptr = ex.nx_page_ptr_create(BigInt(k) << 12n);
          new Uint8Array(mem.buffer).set(p, ptr);
        }
        for (let i = 0; i < 31; i++) ex.nx_set_reg(i, s.x[i]);
        for (let i = 0; i < 32; i++) ex.nx_set_vreg(i, s.v[i] & M64, (s.v[i] >> 64n) & M64);
        for (const [k, val] of s.sysregs) ex.nx_restore_sysreg(srEncode(k), val);
        for (const [k, val] of s.gxfBank) {
          const idx = GXF_BANKED.indexOf(k);
          if (idx >= 0) ex.nx_restore_gxf(idx, val, 1);
        }
        ex.nx_uart_rx_clear();
        for (const b of s.uartRxQueue) ex.nx_queue_uart_rx(b);
        ex.nx_restore_state(
          s.sp, s.spAlt, s.pc, s.spsel, s.curEl ?? 1, s.N, s.Z, s.C, s.V,
          BigInt(s.icount), STATUS_NAMES.indexOf(s.status), s.mmuOn ? 1 : 0, s.inGL ? 1 : 0, BigInt(s.gxfEnters),
          s.cntvDeadline === null || s.cntvDeadline === undefined ? 0n : BigInt(s.cntvDeadline),
          s.cntvDeadline === null || s.cntvDeadline === undefined ? 0 : 1,
          s.zvaSize, BigInt(s.excCount), BigInt(s.daif ?? 0x3C0), s.irqPin ? 1 : 0, BigInt(s.idleSkip || 0), BigInt(s.asyncCount || 0));
        setCStr(ex.nx_set_trapinfo, s.trapInfo || "");
        setCStr(ex.nx_set_lastexc, s.lastExc || "");
        (s.devices || []).forEach((ds, i) => { if (ds && devices[i] && devices[i].restore) devices[i].restore(ds); });
        devices.forEach(d => { if (d.afterRestore) d.afterRestore(); });
      },
      loadBytes, readMem, writeMem,
      get pc() { return ex.nx_pc(); }, set pc(v) { ex.nx_set_pc(BigInt(v) & M64); },
      get sp() { return ex.nx_sp(); }, set sp(v) { ex.nx_set_sp(BigInt(v) & M64); },
      get vregs() { const v = []; for (let i = 0; i < 32; i++) v.push(ex.nx_vreg_lo(i) | (ex.nx_vreg_hi(i) << 64n)); return v; },
      get status() { return STATUS_NAMES[ex.nx_status()]; },
      get trapInfo() { return readCStr(ex.nx_trapinfo()); },
      get icount() { return Number(ex.nx_icount()); },
      get mmioLog() { return mmioLog; },
      get mmuOn() { return !!ex.nx_mmuon(); },
      addDevice(d) {
        devices.push(d);
        ex.nx_add_device(BigInt(d.base), BigInt(d.size), d.claims ? 1 : 0);
      },
      setIrqPin(b) { ex.nx_set_irq(b ? 1 : 0); },
      get daif() { return Number(ex.nx_daif()); },
      get asyncExceptions() { return Number(ex.nx_async_count()); },
      get idleSkip() { return Number(ex.nx_idle_skip()); },
      get vtime() { return Number(ex.nx_icount()) + Number(ex.nx_idle_skip()); },
      get ticksPerInsn() { return tpi; },
      setTicksPerInsn(n) { tpi = n; ex.nx_set_ticks(n); },
      setJit(on) { ex.nx_set_jit(on ? 1 : 0); if (jitRef) jitRef.clearAll(); },
      get jitStats() { return jitRef ? jitRef.stats : { compiled: 0, blocks: 0, insns: 0, fallbacks: 0 }; },
      jitCompileOne() { return null; },
      jitRun() { return 0; },
      get nzcv() { return ex.nx_nzcv(); },
      get devices() { return devices; },
      get inGL() { return !!ex.nx_in_gl(); },
      get gxfEnters() { return Number(ex.nx_gxf_enters()); },
      get exceptions() { return Number(ex.nx_exc_count()); },
      get lastException() { return readCStr(ex.nx_lastexc()); },
      get undefLog() { return []; },
      get curEl() { return ex.nx_curel(); },
      get regs() {
        // Write-through view: boot.js does m.regs[0] = bootArgs and the repo's
        // differential tests assign m.regs[i] directly, so a snapshot copy
        // would silently drop those writes.
        if (!machine._regsProxy) {
          machine._regsProxy = new Proxy(new Array(31).fill(0n), {
            get(t, k) {
              if (k === "length") return 31;
              if (typeof k === "string" && /^\d+$/.test(k)) return ex.nx_reg(Number(k)) & M64;
              const v = t[k];
              return typeof v === "function" ? v.bind(machine._regsProxy) : v;
            },
            set(t, k, val) {
              if (typeof k === "string" && /^\d+$/.test(k)) { ex.nx_set_reg(Number(k), BigInt(val) & M64); return true; }
              t[k] = val; return true;
            },
          });
        }
        return machine._regsProxy;
      },
      get sysregs() { return new Map(collectSysregs()); },
      readPhys(addr, size) { return ex.nx_read_phys(BigInt(addr), size); },
      writePhys(addr, val, size) { ex.nx_write_phys(BigInt(addr), BigInt(val) & M64, size); },
      step() { return !!ex.nx_step_export(); },
      run(max) { ex.nx_run_export(max); return STATUS_NAMES[ex.nx_status()]; },
      getReg, setReg,
      breakpoints,
      watchVAs: [], watchLog: [], watchPAs: [], watchPALog: [], readWatchVAs: [], readWatchLog: [],
      addWatch() {}, addWatchPA() {}, addReadWatch() {},
      addBreakpoint(addr) { breakpoints.add((BigInt(addr) & M64).toString(16)); ex.nx_add_breakpoint(BigInt(addr) & M64); },
      clearBreakpoints() { breakpoints.clear(); ex.nx_clear_breakpoints(); },
      peekBytes(addr, len) {
        const out = new Uint8Array(len);
        for (let i = 0; i < len; i++) out[i] = Number(readMem(BigInt(addr) + BigInt(i), 1));
        return out;
      },
      peekQuiet(addr, len) {
        const s = ex.nx_status(), t = readCStr(ex.nx_trapinfo());
        const out = machine.peekBytes(addr, len);
        ex.nx_set_status(s); setCStr(ex.nx_set_trapinfo, t);
        return out;
      },
      pokeQuiet(addr, bytes) {
        const s = ex.nx_status(), t = readCStr(ex.nx_trapinfo());
        for (let i = 0; i < bytes.length; i++) writeMem(BigInt(addr) + BigInt(i), BigInt(bytes[i]), 1);
        ex.nx_set_status(s); setCStr(ex.nx_set_trapinfo, t);
      },
      lastPcs(n) {
        const out = [];
        for (let i = 0; i < Math.min(n, 64); i++) out.push(ex.nx_last_pc(i));
        return out.reverse();
      },
      resume() { ex.nx_resume(); },
      queueUartRx(text) { for (const ch of String(text)) ex.nx_queue_uart_rx(ch.charCodeAt(0) & 0xFF); },
      reset() { ex.nx_reset(); mmioLog.clear(); },
    };
    return machine;
  }
  return { imports, bind };
}

function createNxMachineSync(wasmBytes, onUart, onLog, opts = {}) {
  const host = createNxHost(onUart, onLog, opts);
  const mod = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(mod, host.imports);
  return host.bind(instance);
}

async function createNxMachine(wasmBytes, onUart, onLog, opts = {}) {
  const host = createNxHost(onUart, onLog, opts);
  const { instance } = await WebAssembly.instantiate(wasmBytes, host.imports);
  return host.bind(instance);
}

if (typeof module !== "undefined") module.exports = { createNxHost, createNxMachine, createNxMachineSync, STATUS_NAMES, srEncode };
