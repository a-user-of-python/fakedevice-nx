"use strict";
/*
 * FakeDevice NX — Tier-2 JIT translator.
 *
 * Translates hot ARM64 basic blocks into small WebAssembly modules that share
 * the core module's linear memory. The browser's Wasm engine compiles those
 * modules to native machine code — that is the "native JIT" available to a
 * web page (web pages cannot emit raw machine code themselves).
 *
 * Coverage and safety rules mirror emu.js's JS JIT (jitInsn/jitRun): blocks of
 * <= 64 instructions inside one physical page, the same covered instruction
 * classes, a generic interpreter fallback for everything else, PC+count
 * published before every memory access, invalidation on writes to compiled
 * pages, and refusal to run across a pending unmasked timer/IRQ point. The
 * interpreter remains the correctness fallback.
 *
 * Register/flag state lives in the core's JST array (nx_jit_state_ptr):
 *   [0..30] X   [31] SP   [32] NZCV   [33] published PC   [34] count
 *   [35] fault  [36] next PC          [37] stop status    [40+2i] V lo/hi
 * Block locals: 0=$a 1=$b 2=$r 3=$v1 4..7=flag temps 8=$t 9=$v2
 */
const JM64 = 0xFFFFFFFFFFFFFFFFn;

/* ---------- wasm byte emitter ---------- */
function uleb(n) { const o = []; do { let b = n & 0x7F; n >>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; }
function sleb(v) {
  const o = []; let more = true;
  while (more) {
    const b = Number(v & 0x7Fn);
    v >>= 7n;
    if ((v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40))) { o.push(b); more = false; }
    else o.push(b | 0x80);
  }
  return o;
}
class Emit {
  constructor() { this.b = []; }
  op(...bs) { for (const x of bs) this.b.push(x & 0xFF); return this; }
  u(n) { this.b.push(...uleb(n)); return this; }
  c64(v) { this.op(0x42); this.b.push(...sleb(BigInt.asIntN(64, BigInt(v)))); return this; }
  c32(v) { this.op(0x41); this.b.push(...sleb(BigInt.asIntN(32, BigInt(v)))); return this; }
  getL(i) { return this.op(0x20).u(i); }
  setL(i) { return this.op(0x21).u(i); }
  load(slot, S) { this.c32(S); return this.op(0x29, 0x00).u(slot * 8); }
  storeOp(slot) { return this.op(0x37, 0x00).u(slot * 8); }   // expects [addr(i32), value(i64)] on the stack
  call(f) { return this.op(0x10).u(f); }
  bytes() { return this.b; }
}
const F_JR = 0, F_JW = 1, F_JG = 2;

/* ---------- codegen primitives (values are i64) ---------- */
function emitGetReg(e, S, r, isSP) {
  if (r === 31) { if (isSP) e.load(31, S); else e.c64(0n); }
  else e.load(r, S);
}
function emitStoreVal(e, S, slot) {   // value on stack -> JST[slot]; local 8 is the scratch
  e.setL(8); e.c32(S); e.getL(8); e.storeOp(slot);
}
function emitSetReg(e, S, r, isSP) {
  if (r === 31) { if (isSP) emitStoreVal(e, S, 31); else e.op(0x1A); }   // store or drop
  else emitStoreVal(e, S, r);
}
function emitPackFlags(e, S) {   // stack (bottom..top): N Z C V, each i64 0/1
  e.setL(7).setL(6).setL(5).setL(4);
  e.getL(4).c64(3n).op(0x86).getL(5).c64(2n).op(0x86).op(0x84).getL(6).c64(1n).op(0x86).op(0x84).getL(7).op(0x84);
  emitStoreVal(e, S, 32);
}
function emitFlagsAdd(e, S, bits) {   // $a=0, $b=1, $r=2
  e.getL(2).c64(bits === 64 ? 63n : 31n).op(0x88).c64(1n).op(0x83);                       // N
  e.getL(2).c64(0n).op(0x51).op(0xAD);                                                     // Z
  if (bits === 64) e.getL(2).getL(0).op(0x54).op(0xAD);                                    // C = r <u a
  else e.getL(0).getL(1).op(0x7C).c64(32n).op(0x88).c64(1n).op(0x83);                      // C = (a+b)>>32
  e.getL(0).getL(1).op(0x85).c64(-1n).op(0x85).getL(0).getL(2).op(0x85).op(0x83)
    .c64(bits === 64 ? 63n : 31n).op(0x88).c64(1n).op(0x83);                               // V
  emitPackFlags(e, S);
}
function emitFlagsSub(e, S, bits) {
  e.getL(2).c64(bits === 64 ? 63n : 31n).op(0x88).c64(1n).op(0x83);                       // N
  e.getL(2).c64(0n).op(0x51).op(0xAD);                                                     // Z
  e.getL(0).getL(1).op(0x5A).op(0xAD);                                                     // C = a >=u b
  e.getL(0).getL(1).op(0x85).getL(0).getL(2).op(0x85).op(0x83)
    .c64(bits === 64 ? (1n << 63n) : (1n << 31n)).op(0x83).c64(0n).op(0x52).op(0xAD);      // V
  emitPackFlags(e, S);
}
function emitFlagsLogic(e, S, bits) {   // $r=2; C=V=0
  e.getL(2).c64(bits === 64 ? 63n : 31n).op(0x88).c64(1n).op(0x83);
  e.getL(2).c64(0n).op(0x51).op(0xAD);
  e.c64(0n).c64(0n);
  emitPackFlags(e, S);
}
function emitCond(e, S, cond) {   // leaves an i32 (0/1)
  const bit = (s) => { e.load(32, S).c64(BigInt(s)).op(0x88).c64(1n).op(0x83); };          // i64 0/1
  const pair = cond >> 1, inv = (cond & 1) && cond !== 15;
  switch (pair) {
    case 0: bit(2); break;
    case 1: bit(1); break;
    case 2: bit(3); break;
    case 3: bit(0); break;
    case 4: bit(1); e.c64(1n); bit(2); e.op(0x7D).op(0x7E); break;                          // C * (1-Z)
    case 5: e.c64(1n); bit(3); bit(0); e.op(0x85).op(0x7D); break;                          // 1 - (N^V)
    case 6: e.c64(1n); bit(3); bit(0); e.op(0x85).op(0x7D); e.c64(1n); bit(2); e.op(0x7D).op(0x7E); break;
    default: e.c64(1n); break;
  }
  if (inv) e.c64(1n).op(0x85);
  e.op(0xA7);
}
function emitShift(e, type, amt, bits) {   // value on stack -> shifted value on stack
  if (amt === 0) { if (bits === 32) e.c64(0xFFFFFFFFn).op(0x83); return; }
  if (bits === 64) {
    if (type === 0) e.c64(BigInt(amt)).op(0x86);
    else if (type === 1) e.c64(BigInt(amt)).op(0x88);
    else if (type === 2) e.c64(BigInt(amt)).op(0x87);
    else e.c64(BigInt(amt)).op(0x8A);
  } else if (type === 0) e.c64(BigInt(amt)).op(0x86).c64(0xFFFFFFFFn).op(0x83);
  else if (type === 1) e.c64(0xFFFFFFFFn).op(0x83).c64(BigInt(amt)).op(0x88);
  else if (type === 2) e.c64(32n).op(0x86).c64(32n).op(0x87).c64(BigInt(amt)).op(0x87).c64(0xFFFFFFFFn).op(0x83);
  else { e.setL(8); e.getL(8).c64(BigInt(amt)).op(0x88); e.getL(8).c64(BigInt(32 - amt)).op(0x86).op(0x84).c64(0xFFFFFFFFn).op(0x83); }
}
function emitPublish(e, S, va, count) { e.c32(S); e.c64(va); e.storeOp(33); e.c32(S); e.c64(BigInt(count)); e.storeOp(34); }
function emitReturnCount(e, S) { e.load(34, S); e.op(0xA7).op(0x0F); }
function emitCheckFault(e, S) {   // return published count when fault/stop was flagged
  e.load(35, S).op(0x50); e.load(37, S).op(0x50).op(0x71);   // fault==0 && stop==0 (i32)
  e.op(0x04, 0x40, 0x05); emitReturnCount(e, S); e.op(0x0B);
}
function emitExitTo(e, S, n) {    // next PC already computed on stack -> slot36, count, return
  emitStoreVal(e, S, 36); e.c32(S); e.c64(BigInt(n + 1)); e.storeOp(34); emitReturnCount(e, S);
}

/* ---------- per-instruction translation (mirrors emu.js jitInsn) ---------- */
// returns {ends} | {} | null (block ends before this insn)
function translateInsn(e, S, insn, ipc, n) {
  const rd = insn & 31, rn = (insn >> 5) & 31, rm = (insn >> 16) & 31;
  const sf = (insn >>> 31) & 1, bits = sf ? 64 : 32;
  const WM = sf ? JM64 : 0xFFFFFFFFn;
  const next = ipc + 4n;
  if (insn === 0xD503201F) return {};                                              // NOP
  if (((insn >>> 23) & 0x3F) === 0x22) {                                           // ADD/SUB imm
    const op = (insn >>> 30) & 1, Sf = (insn >>> 29) & 1, sh = (insn >> 22) & 1;
    const imm = BigInt((insn >> 10) & 0xFFF) << (sh ? 12n : 0n);
    emitGetReg(e, S, rn, true); e.c64(WM).op(0x83); e.setL(0);
    e.c64(imm); e.setL(1);
    e.getL(0).getL(1).op(op === 0 ? 0x7C : 0x7D).c64(WM).op(0x83); e.setL(2);
    if (Sf) { if (op === 0) emitFlagsAdd(e, S, bits); else emitFlagsSub(e, S, bits); }
    e.getL(2); emitSetReg(e, S, rd, !Sf);
    return {};
  }
  if (((insn >>> 23) & 0x3F) === 0x25) {                                           // MOVN/MOVZ/MOVK
    const opc = (insn >>> 29) & 3, hw = BigInt(((insn >> 21) & 3) * 16), imm = BigInt((insn >> 5) & 0xFFFF);
    if (opc === 2) { e.c64((imm << hw) & WM); emitSetReg(e, S, rd, false); return {}; }
    if (opc === 0) { e.c64((~(imm << hw)) & WM); emitSetReg(e, S, rd, false); return {}; }
    if (opc === 3) {
      emitGetReg(e, S, rd, false); e.c64((~(0xFFFFn << hw)) & JM64).op(0x83); e.c64(imm << hw).op(0x84); e.c64(WM).op(0x83);
      emitSetReg(e, S, rd, false); return {};
    }
    return null;
  }
  if ((insn & 0x1F000000) === 0x10000000) {                                        // ADR / ADRP
    const immlo = (insn >>> 29) & 3, immhi = (insn >> 5) & 0x7FFFF;
    let imm = BigInt((immhi << 2) | immlo); if (imm & (1n << 20n)) imm -= 1n << 21n;
    const v = (insn >>> 31) ? ((ipc & ~0xFFFn) + (imm << 12n)) : (ipc + imm);
    e.c64(v & JM64); emitSetReg(e, S, rd, false);
    return {};
  }
  if ((insn & 0x1F000000) === 0x0A000000) {                                        // logical shifted reg
    const opc = (insn >>> 29) & 3, Nn = (insn >> 21) & 1, type = (insn >> 22) & 3, amt = (insn >> 10) & 63;
    if (!sf && amt > 31) return null;
    emitGetReg(e, S, rm, false); e.c64(WM).op(0x83); emitShift(e, type, amt, bits);
    if (Nn) { e.c64(-1n).op(0x85); e.c64(WM).op(0x83); }
    e.setL(1);
    emitGetReg(e, S, rn, false); e.c64(WM).op(0x83); e.getL(1);
    e.op(opc === 0 || opc === 3 ? 0x83 : opc === 1 ? 0x84 : 0x85).c64(WM).op(0x83); e.setL(2);
    if (opc === 3) { emitFlagsLogic(e, S, bits); if (rd !== 31) { e.getL(2); emitSetReg(e, S, rd, false); } }
    else { e.getL(2); emitSetReg(e, S, rd, false); }
    return {};
  }
  if ((insn & 0x1F200000) === 0x0B000000) {                                        // ADD/SUB shifted reg
    const op = (insn >>> 30) & 1, Sf = (insn >>> 29) & 1, type = (insn >> 22) & 3, amt = (insn >> 10) & 63;
    if (type === 3 || (!sf && amt > 31)) return null;
    emitGetReg(e, S, rn, false); e.c64(WM).op(0x83); e.setL(0);
    emitGetReg(e, S, rm, false); e.c64(WM).op(0x83); emitShift(e, type, amt, bits); e.c64(WM).op(0x83); e.setL(1);
    e.getL(0).getL(1).op(op === 0 ? 0x7C : 0x7D).c64(WM).op(0x83); e.setL(2);
    if (Sf) { if (op === 0) emitFlagsAdd(e, S, bits); else emitFlagsSub(e, S, bits); }
    e.getL(2); emitSetReg(e, S, rd, false);
    return {};
  }
  if ((insn & 0x3B000000) === 0x39000000 && ((insn >> 26) & 1) === 0) {            // LDR/STR unsigned imm
    const size = (insn >>> 30) & 3, opc = (insn >> 22) & 3, bytes = 1 << size;
    if (opc > 1) return null;
    const off = BigInt(((insn >> 10) & 0xFFF) * bytes);
    emitPublish(e, S, ipc, n + 1);
    if (opc === 1) {
      emitGetReg(e, S, rn, true); e.c64(off).op(0x7C); e.c32(bytes); e.call(F_JR);
      emitCheckFault(e, S);
      emitSetReg(e, S, rd, false);
    } else {
      emitGetReg(e, S, rn, true); e.c64(off).op(0x7C);
      emitGetReg(e, S, rd, false);
      e.c32(bytes); e.call(F_JW);
      emitCheckFault(e, S);
    }
    return {};
  }
  if ((insn & 0x7A000000) === 0x28000000 && ((insn >> 26) & 1) === 0) {            // LDP/STP
    const opc = (insn >>> 30) & 3, L = (insn >> 22) & 1, mode = (insn >>> 23) & 7;
    if (opc === 1 || opc === 3 || mode < 1 || mode > 3) return null;
    const size = opc === 2 ? 8 : 4, rt2 = (insn >> 10) & 31;
    let imm = BigInt((insn >> 15) & 0x7F); if (imm & 0x40n) imm -= 0x80n; imm *= BigInt(size);
    emitPublish(e, S, ipc, n + 1);
    emitGetReg(e, S, rn, true); e.setL(0);                                        // base
    e.getL(0); e.c64(imm & JM64).op(0x7C); e.setL(1);                              // base+imm
    if (mode === 1) e.getL(0); else e.getL(1);
    e.setL(8);                                                                    // access addr
    if (L) {
      e.getL(8); e.c32(size); e.call(F_JR); emitCheckFault(e, S); e.setL(3);
      e.getL(8); e.c64(BigInt(size)).op(0x7C); e.c32(size); e.call(F_JR); emitCheckFault(e, S); e.setL(9);
      e.getL(3); emitSetReg(e, S, rd, false);
      e.getL(9); emitSetReg(e, S, rt2, false);
    } else {
      emitGetReg(e, S, rd, false); e.setL(3);
      emitGetReg(e, S, rt2, false); e.setL(9);
      e.getL(8); e.getL(3); e.c32(size); e.call(F_JW); emitCheckFault(e, S);
      e.getL(8); e.c64(BigInt(size)).op(0x7C); e.getL(9); e.c32(size); e.call(F_JW); emitCheckFault(e, S);
    }
    if (mode !== 2) { e.getL(1); emitSetReg(e, S, rn, true); }
    return {};
  }
  if (((insn >>> 26) & 0x1F) === 0x05) {                                           // B / BL
    let imm = BigInt(insn & 0x3FFFFFF); if (imm & (1n << 25n)) imm -= 1n << 26n;
    const t = (ipc + imm * 4n) & JM64;
    if (insn >>> 31) { e.c64(next); emitSetReg(e, S, 30, false); }
    e.c64(t); emitExitTo(e, S, n);
    return { ends: true };
  }
  if (((insn & 0xFF000010) >>> 0) === 0x54000000) {                                // B.cond
    let imm = BigInt((insn >> 5) & 0x7FFFF); if (imm & (1n << 18n)) imm -= 1n << 19n;
    const t = (ipc + imm * 4n) & JM64;
    emitCond(e, S, insn & 15);
    e.op(0x04, 0x7E); e.c64(t); e.op(0x05); e.c64(next); e.op(0x0B);
    emitExitTo(e, S, n);
    return { ends: true };
  }
  if ((insn & 0x7E000000) === 0x34000000) {                                        // CBZ / CBNZ
    let imm = BigInt((insn >> 5) & 0x7FFFF); if (imm & (1n << 18n)) imm -= 1n << 19n;
    const t = (ipc + imm * 4n) & JM64, nz = (insn >> 24) & 1;
    emitGetReg(e, S, rd, false); e.c64(WM).op(0x83); e.op(0x50);                 // isZero (i32)
    if (nz) e.op(0x45);                                                           // i32.eqz -> isNonZero
    e.op(0x04, 0x7E); e.c64(t); e.op(0x05); e.c64(next); e.op(0x0B);
    emitExitTo(e, S, n);
    return { ends: true };
  }
  if ((insn & 0x7E000000) === 0x36000000) {                                        // TBZ / TBNZ
    let imm = BigInt((insn >> 5) & 0x3FFF); if (imm & (1n << 13n)) imm -= 1n << 14n;
    const t = (ipc + imm * 4n) & JM64;
    const bit = ((insn >>> 31) << 5) | ((insn >> 19) & 31), nz = (insn >> 24) & 1;
    emitGetReg(e, S, rd, false); e.c64(BigInt(bit)).op(0x88).c64(1n).op(0x83);    // bit value (i64 0/1)
    e.op(0x50);                                                                   // i64.eqz: bit==0
    if (nz) e.op(0x45);
    e.op(0x04, 0x7E); e.c64(t); e.op(0x05); e.c64(next); e.op(0x0B);
    emitExitTo(e, S, n);
    return { ends: true };
  }
  if (((insn & 0xFFFFFC1F) >>> 0) === 0xD65F0000) {                               // RET
    emitGetReg(e, S, rn, false);
    emitExitTo(e, S, n);
    return { ends: true };
  }
  // Generic: one instruction through the interpreter with the pre-fetched word.
  const sys = ((insn >>> 24) === 0xD5) || ((insn >>> 24) === 0xD4) || ((insn & 0xFFFE0000) >>> 0) === 0x00200000 || ((insn >>> 25) === 0x6B);
  emitPublish(e, S, ipc, n);
  e.c32(insn >>> 0); e.call(F_JG);
  e.op(0x1A);                                                                     // drop jg result; state carries the outcome
  emitCheckFault(e, S);
  if (sys) { e.c32(S); e.c64(BigInt(n + 1)); e.storeOp(34); emitReturnCount(e, S); return { ends: true, generic: true }; }
  e.load(36, S); e.c64(next); e.op(0x52);                                         // nextPC != fallthrough?
  e.op(0x04, 0x40); e.c32(S); e.c64(BigInt(n + 1)); e.storeOp(34); emitReturnCount(e, S); e.op(0x0B);
  return { generic: true };
}

/* ---------- module builder ---------- */
function buildBlockModule(S, bodyBytes) {
  const vec = (items) => { const out = [...uleb(items.length)]; for (const it of items) out.push(...it); return out; };
  const sec = (id, payload) => [id, ...uleb(payload.length), ...payload];
  const types = sec(1, vec([
    [0x60, 0x00, 0x01, 0x7F],                    // () -> i32
    [0x60, 0x02, 0x7E, 0x7F, 0x01, 0x7E],        // (i64, i32) -> i64
    [0x60, 0x03, 0x7E, 0x7E, 0x7F, 0x00],        // (i64, i64, i32) -> ()
    [0x60, 0x01, 0x7F, 0x01, 0x7F],              // (i32) -> i32
  ]));
  const name = (s) => [...uleb(s.length), ...[...s].map(c => c.charCodeAt(0))];
  const imports = sec(2, vec([
    [...name("env"), ...name("memory"), 0x02, 0x00, 0x01],
    [...name("env"), ...name("jr"), 0x00, 0x01],
    [...name("env"), ...name("jw"), 0x00, 0x02],
    [...name("env"), ...name("jg"), 0x00, 0x03],
  ]));
  const funcs = sec(3, vec([[0x00]]));
  const exportsS = sec(7, vec([[...name("run"), 0x00, 0x03]]));
  const locals = [...uleb(1), ...uleb(10), 0x7E];              // 10 i64 locals
  const body = [...locals, ...bodyBytes, 0x0B];
  const code = sec(10, vec([[...uleb(body.length), ...body]]));
  return new Uint8Array([0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00, ...types, ...imports, ...funcs, ...exportsS, ...code]);
  void S;
}

/* ---------- controller ---------- */
function createNxJit(raw, memory) {
  const S = raw.nx_jit_state_ptr();
  const stats = { compiled: 0, blocks: 0, insns: 0, fallbacks: 0 };
  const cache = new Map();       // PA (Number) -> [{va, run}]
  const vaFast = new Map();      // Number(pc & 2^44-1) -> {va, run}
  const imports = {
    memory,
    jr: raw.nx_jit_read,
    jw: raw.nx_jit_write,
    jg: raw.nx_jit_generic,
  };
  function compile(va, pa) {
    const e = new Emit();
    let p = va, q = pa, n = 0, ended = false;
    compile.hadGeneric = false;
    while (n < 64 && !ended) {
      if (n > 0 && (q & 0xFFFn) === 0n) break;                       // never run into the next PA page
      if (!raw.nx_jit_page_exists(q)) break;
      const w = Number(raw.nx_read_phys(q, 4));
      const r = translateInsn(e, S, w, p, n);
      if (r === null) break;
      if (r.generic) compile.hadGeneric = true;
      n++;
      if (r.ends) ended = true;
      p += 4n; q += 4n;
    }
    if (n === 0) return null;
    if (!ended) { e.c32(S); e.c64(p & JM64); e.storeOp(36); e.c32(S); e.c64(BigInt(n)); e.storeOp(34); emitReturnCount(e, S); }
    try {
      const mod = new WebAssembly.Module(buildBlockModule(S, e.bytes()));
      const inst = new WebAssembly.Instance(mod, { env: imports });
      return { run: inst.exports.run, syncV: compile.hadGeneric ? 1 : 0 };
    } catch (err) {
      return null;
    }
  }
  function abortPrep() { raw.nx_jit_commit(); }   // JST[34]=0, JST[36]=va: undoes prep side effects
  let memoVa = -1n, memoEnt = null;
  function tryRunOnce() {
    const pc = raw.nx_pc();
    if (pc === memoVa && memoEnt) {
      raw.nx_jit_set_sync_v(memoEnt.syncV);
      raw.nx_jit_prep_fast(pc);
      memoEnt.run();
      const k = raw.nx_jit_commit();
      stats.blocks++; stats.insns += k;
      return { k, clean: raw.nx_status() === 0 };
    }
    const vk = Number(pc & 0xFFFFFFFFFFFn);
    const hit = vaFast.get(vk);
    let ent = null, pa = null;
    if (hit && hit.va === pc) {
      if (!hit.run) { stats.fallbacks++; return { k: 0, clean: false }; }   // known-uncompilable start: free re-entry
      ent = hit;
      raw.nx_jit_set_sync_v(ent.syncV);
      raw.nx_jit_prep_fast(pc);
    } else {
      pa = raw.nx_jit_prep(pc);
      if (pa < 0n) return { k: 0, clean: false };
      const key = Number(pa);
      let slot = cache.get(key);
      if (slot) for (const f of slot) if (f.va === pc) { ent = f; break; }
      if (ent && !ent.run) { raw.nx_jit_set_sync_v(1); abortPrep(); stats.fallbacks++; return { k: 0, clean: false }; }
      if (!ent) {
        ent = compile(pc, pa);
        if (ent) {
          if (!slot) { slot = []; cache.set(key, slot); }
          slot.push({ va: pc, run: ent.run, syncV: ent.syncV });
          raw.nx_jit_mark_page(pa);
          stats.compiled++;
        }
      }
      if (!ent) {
        // negative-cache the uncompilable start so re-entry is free (mirrors
        // emu.js caching fn=null in the PA slot)
        if (!slot) { slot = []; cache.set(key, slot); }
        slot.push({ va: pc, run: null, syncV: 1 });
        vaFast.set(vk, { va: pc, run: null, syncV: 1 });
        raw.nx_jit_set_sync_v(1); abortPrep(); stats.fallbacks++; return { k: 0, clean: false };
      }
      vaFast.set(vk, { va: pc, run: ent.run, syncV: ent.syncV });
      memoVa = pc; memoEnt = { run: ent.run, syncV: ent.syncV };
      raw.nx_jit_set_sync_v(ent.syncV);
      // prep already synced with the previous syncV setting; re-sync correctly:
      raw.nx_jit_prep_fast(pc);
    }
    ent.run();
    const k = raw.nx_jit_commit();
    stats.blocks++; stats.insns += k;
    return { k, clean: raw.nx_status() === 0 };
  }
  function tryRun() {
    if (raw.nx_jit_blocked()) return 0;
    let total = 0;
    for (let i = 0; i < 256; i++) {
      const r = tryRunOnce();
      total += r.k;
      if (!r.clean || r.k === 0) break;
      if (raw.nx_jit_blocked()) break;
    }
    return total;
  }
  function invalidate(paPage) {
    memoVa = -1n; memoEnt = null;
    const pg = Number(paPage >> 12n);
    for (const k of cache.keys()) if (Math.floor(k / 4096) === pg) cache.delete(k);
    vaFast.clear();
    raw.nx_jit_unmark_page(paPage);
  }
  function flushVa() { vaFast.clear(); memoVa = -1n; memoEnt = null; }
  function clearAll() { cache.clear(); vaFast.clear(); memoVa = -1n; memoEnt = null; }
  return { tryRun, invalidate, flushVa, clearAll, stats };
}

if (typeof module !== "undefined") module.exports = { createNxJit };
