"use strict";
/*
 * AdvSIMD / FP extensions for the FakeDevice core (frontier H-SIMDX).
 *
 * A static census executed every distinct word of the kernel's __TEXT_EXEC and
 * __PPLTEXT once on a scratch machine. Every encoding the core rejected that
 * decodes as a real instruction is implemented here, so the boot stops paying
 * one full run per missing opcode. Semantics follow the Arm ARM pseudocode
 * (FPCR defaults: round-to-nearest-even, no flush-to-zero, default NaN off).
 *
 * makeSimdX(ctx) returns exec(insn) -> true when it executed the instruction.
 * ctx = { v (128-bit BigInt regs), getReg, setReg }.
 */
const SIMDX = (() => {
  const M64 = 0xFFFFFFFFFFFFFFFFn;
  const M128 = (1n << 128n) - 1n;

  // ---- float <-> bits ----
  const dv = new DataView(new ArrayBuffer(8));
  function f64(b) { dv.setBigUint64(0, b & M64); return dv.getFloat64(0); }
  function b64(f) { dv.setFloat64(0, f); return dv.getBigUint64(0); }
  function f32(b) { dv.setUint32(0, Number(b & 0xFFFFFFFFn)); return dv.getFloat32(0); }
  function b32(f) { dv.setFloat32(0, f); return BigInt(dv.getUint32(0)); }
  function f16(b) {
    const h = Number(b & 0xFFFFn), s = h >> 15, e = (h >> 10) & 31, m = h & 1023;
    let v;
    if (e === 0) v = m * 2 ** -24; else if (e === 31) v = m ? NaN : Infinity; else v = (1 + m / 1024) * 2 ** (e - 15);
    return s ? -v : v;
  }
  function b16(f) {                                   // round-to-nearest-even
    if (Number.isNaN(f)) return 0x7E00n;
    const s = (f < 0 || Object.is(f, -0)) ? 0x8000 : 0; f = Math.abs(f);
    if (f === Infinity) return BigInt(s | 0x7C00);
    if (f >= 65520) return BigInt(s | 0x7C00);
    if (f < 2 ** -14) {                               // subnormal
      let m = f / 2 ** -24; const r = Math.round(m); m = (Math.abs(m - Math.trunc(m) - 0.5) < 1e-12) ? (Math.trunc(m) % 2 ? Math.trunc(m) + 1 : Math.trunc(m)) : r;
      return BigInt(s | m);
    }
    let e = Math.floor(Math.log2(f)); if (2 ** e > f) e--; if (2 ** (e + 1) <= f) e++;
    let m = f / 2 ** e - 1; let mm = m * 1024; let r = Math.floor(mm); const fr = mm - r;
    if (fr > 0.5 || (fr === 0.5 && (r & 1))) r++;
    if (r === 1024) { r = 0; e++; }
    if (e + 15 >= 31) return BigInt(s | 0x7C00);
    return BigInt(s | ((e + 15) << 10) | r);
  }
  const FMT = {
    16: { get: f16, put: b16 },
    32: { get: f32, put: b32 },
    64: { get: f64, put: b64 },
  };
  function lane(x, i, es) { return (x >> BigInt(i * es)) & ((1n << BigInt(es)) - 1n); }
  function setLane(x, i, es, val) {
    const sh = BigInt(i * es), m = ((1n << BigInt(es)) - 1n) << sh;
    return (x & ~m & M128) | ((val << sh) & m);
  }
  function sext(x, bits) { const b = BigInt(bits); return (x >> (b - 1n)) & 1n ? x - (1n << b) : x; }
  // VFPExpandImm
  function fpImm(imm8, N) {
    const E = N === 16 ? 5 : N === 32 ? 8 : 11, F = N - E - 1;
    const sign = (imm8 >> 7) & 1, b6 = (imm8 >> 6) & 1;
    let exp = (b6 ^ 1) << (E - 1); for (let i = 0; i < E - 3; i++) exp |= b6 << (E - 2 - i); exp |= (imm8 >> 4) & 3;
    // the low two exponent bits are imm8<5:4>
    exp = ((b6 ^ 1) << (E - 1)) | ((b6 ? (1 << (E - 3)) - 1 : 0) << 2) | ((imm8 >> 4) & 3);
    const frac = BigInt(imm8 & 15) << BigInt(F - 4);
    return (BigInt(sign) << BigInt(N - 1)) | (BigInt(exp) << BigInt(F)) | frac;
  }
  // AdvSIMDExpandImm
  function simdImm(op, cmode, imm8) {
    const b = BigInt(imm8), rep = (val, es) => { let r = 0n; for (let i = 0; i < 64 / es; i++) r |= val << BigInt(i * es); return r; };
    switch (cmode >> 1) {
      case 0: return rep(b, 32);
      case 1: return rep(b << 8n, 32);
      case 2: return rep(b << 16n, 32);
      case 3: return rep(b << 24n, 32);
      case 4: return rep(b, 16);
      case 5: return rep(b << 8n, 16);
      case 6: return (cmode & 1) === 0 ? rep((b << 8n) | 0xFFn, 32) : rep((b << 16n) | 0xFFFFn, 32);
      case 7:
        if ((cmode & 1) === 0 && op === 0) return rep(b, 8);
        if ((cmode & 1) === 0 && op === 1) { let r = 0n; for (let i = 0; i < 8; i++) if ((imm8 >> i) & 1) r |= 0xFFn << BigInt(8 * i); return r; }
        if ((cmode & 1) === 1 && op === 0) return rep(fpImm(imm8, 32), 32);
        return fpImm(imm8, 64);
    }
  }
  function toInt(f, bits, unsigned) {               // FPToFixed, round toward zero, saturating
    if (Number.isNaN(f)) return 0n;
    let t = Math.trunc(f);
    const lo = unsigned ? 0 : -(2 ** (bits - 1)), hi = unsigned ? 2 ** bits - 1 : 2 ** (bits - 1) - 1;
    if (t < lo) t = lo; if (t > hi) t = hi;
    let r = BigInt(t);
    return r & ((1n << BigInt(bits)) - 1n);
  }

  function makeSimdX(ctx) {
    const { v, getReg, setReg } = ctx;
    return function exec(insn) {
      const rd = insn & 31, rn = (insn >> 5) & 31, rm = (insn >> 16) & 31;
      const Q = (insn >>> 30) & 1, U = (insn >>> 29) & 1, width = Q ? 128 : 64;
      const clearHi = x => Q ? x : (x & M64);

      // ---- FP three-same, single/double: 0 Q U 01110 a sz 1 Rm opc(5) 1 Rn Rd ----
      if (((insn & 0x9F200400) >>> 0) === 0x0E200400 && ((insn >> 11) & 0x18) === 0x18) {
        const a = (insn >> 23) & 1, sz = (insn >> 22) & 1, opc = (insn >> 11) & 31;
        const es = sz ? 64 : 32; if (sz && !Q) return false;
        const F = FMT[es], n = width / es;
        let op = null;
        if (U === 0 && a === 0 && opc === 0x1A) op = (x, y) => x + y;                 // FADD
        else if (U === 0 && a === 1 && opc === 0x1A) op = (x, y) => x - y;            // FSUB
        else if (U === 1 && a === 0 && opc === 0x1B) op = (x, y) => x * y;            // FMUL
        else if (U === 1 && a === 0 && opc === 0x1F) op = (x, y) => x / y;            // FDIV
        else if (U === 0 && a === 0 && opc === 0x1F) op = (x, y) => 2 - x * y;        // FRECPS
        else if (U === 1 && a === 1 && opc === 0x1C) op = (x, y) => (x > y ? -1 : 0); // FCMGT (mask)
        else if (U === 1 && a === 0 && opc === 0x1C) op = (x, y) => (x >= y ? -1 : 0);// FCMGE
        else if (U === 0 && a === 0 && opc === 0x1C) op = (x, y) => (x === y ? -1 : 0);// FCMEQ
        else if (U === 0 && a === 0 && opc === 0x19) op = "fmla";
        else if (U === 0 && a === 1 && opc === 0x19) op = "fmls";
        else if (U === 1 && a === 0 && opc === 0x1A) op = "faddp";
        else if (U === 0 && a === 0 && opc === 0x1E) op = (x, y) => Math.max(x, y);   // FMAX
        else if (U === 0 && a === 1 && opc === 0x1E) op = (x, y) => Math.min(x, y);   // FMIN
        if (op === null) return false;
        let r = 0n;
        for (let i = 0; i < n; i++) {
          const x = F.get(lane(v[rn], i, es)), y = F.get(lane(v[rm], i, es));
          let out;
          if (op === "fmla") out = F.put(Math.fround(F.get(lane(v[rd], i, es)) + x * y));
          else if (op === "fmls") out = F.put(F.get(lane(v[rd], i, es)) - x * y);
          else if (op === "faddp") {
            const src = i < n / 2 ? v[rn] : v[rm], j = (i % (n / 2)) * 2;
            out = F.put(F.get(lane(src, j, es)) + F.get(lane(src, j + 1, es)));
          } else {
            const res = op(x, y);
            out = (op.length === 2 && (res === -1 || res === 0) && opc === 0x1C) ? (res ? (1n << BigInt(es)) - 1n : 0n) : F.put(res);
          }
          if (es === 64 && op === "fmla") out = F.put(F.get(lane(v[rd], i, es)) + x * y);
          r = setLane(r, i, es, out);
        }
        v[rd] = clearHi(r); return true;
      }
      // ---- FP16 three-same: 0 Q U 01110 a 10 Rm 00 opc(3) 1 Rn Rd ----
      if (((insn & 0x9F60C400) >>> 0) === 0x0E400400) {
        const a = (insn >> 23) & 1, opc = (insn >> 11) & 7, n = width / 16;
        let op = null;
        if (U === 0 && a === 0 && opc === 2) op = (x, y) => x + y;
        else if (U === 0 && a === 1 && opc === 2) op = (x, y) => x - y;
        else if (U === 1 && a === 0 && opc === 3) op = (x, y) => x * y;
        else if (U === 1 && a === 0 && opc === 7) op = (x, y) => x / y;
        else if (U === 0 && a === 0 && opc === 1) op = "fmla";
        else if (U === 0 && a === 1 && opc === 1) op = "fmls";
        if (op === null) return false;
        let r = 0n;
        for (let i = 0; i < n; i++) {
          const x = f16(lane(v[rn], i, 16)), y = f16(lane(v[rm], i, 16)), d = f16(lane(v[rd], i, 16));
          r = setLane(r, i, 16, b16(op === "fmla" ? d + x * y : op === "fmls" ? d - x * y : op(x, y)));
        }
        v[rd] = clearHi(r); return true;
      }
      // ---- FP / integer by element: 0 Q U 01111 size L M Rm opc H 0 Rn Rd ----
      if (((insn & 0x9F000400) >>> 0) === 0x0F000000) {
        const size = (insn >> 22) & 3, L = (insn >> 21) & 1, M = (insn >> 20) & 1, H = (insn >> 11) & 1, opc = (insn >> 12) & 15;
        const fpOps = { 1: "fmla", 5: "fmls", 9: "fmul" };
        if (U === 0 && fpOps[opc]) {
          let es, idx, rmm = rm & 15 | (M << 4);
          if (size === 0) { es = 16; idx = (H << 2) | (L << 1) | M; rmm = rm & 15; }
          else if (size === 2) { es = 32; idx = (H << 1) | L; }
          else if (size === 3 && L === 0) { es = 64; idx = H; }
          else return false;
          const F = FMT[es], n = width / es, e = F.get(lane(v[rmm], idx, es));
          let r = 0n;
          for (let i = 0; i < n; i++) {
            const x = F.get(lane(v[rn], i, es)), d = F.get(lane(v[rd], i, es));
            const k = fpOps[opc];
            r = setLane(r, i, es, F.put(k === "fmul" ? x * e : k === "fmla" ? d + x * e : d - x * e));
          }
          v[rd] = clearHi(r); return true;
        }
        // integer MUL / MLA / MLS by element (opc 8 / 0 / 4 with U)
        if ((opc === 8 && U === 0) || (opc === 0 && U === 1) || (opc === 4 && U === 1)) {
          let es, idx, rmm = rm & 15 | (M << 4);
          if (size === 1) { es = 16; idx = (H << 2) | (L << 1) | M; rmm = rm & 15; }
          else if (size === 2) { es = 32; idx = (H << 1) | L; }
          else return false;
          const n = width / es, mask = (1n << BigInt(es)) - 1n, e = lane(v[rmm], idx, es);
          let r = 0n;
          for (let i = 0; i < n; i++) {
            const p = lane(v[rn], i, es) * e, d = lane(v[rd], i, es);
            r = setLane(r, i, es, (opc === 8 ? p : opc === 0 ? d + p : d - p) & mask);
          }
          v[rd] = clearHi(r); return true;
        }
        return false;
      }
      // ---- FMOV (scalar, immediate): 000 11110 ftype 1 imm8 100 00000 Rd ----
      if (((insn & 0xFF201FE0) >>> 0) === 0x1E201000) {
        const ft = (insn >> 22) & 3, imm8 = (insn >> 13) & 0xFF;
        const N = ft === 0 ? 32 : ft === 1 ? 64 : ft === 3 ? 16 : 0; if (!N) return false;
        v[rd] = fpImm(imm8, N); return true;
      }
      // ---- SCVTF / UCVTF (scalar, same-size SIMD form): 01 U 11110 0 sz 100001 110110 Rn Rd ----
      if (((insn & 0xDFBFFC00) >>> 0) === 0x5E21D800) {
        const es = (insn >> 22) & 1 ? 64 : 32, x = lane(v[rn], 0, es);
        const val = U ? Number(x) : Number(sext(x, es));
        v[rd] = FMT[es].put(es === 32 ? Math.fround(val) : val); return true;
      }
      // ---- SCVTF / UCVTF (vector) ----
      if (((insn & 0x9FBFFC00) >>> 0) === 0x0E21D800) {
        const es = (insn >> 22) & 1 ? 64 : 32, n = width / es; let r = 0n;
        for (let i = 0; i < n; i++) { const x = lane(v[rn], i, es); r = setLane(r, i, es, FMT[es].put(U ? Number(x) : Number(sext(x, es)))); }
        v[rd] = clearHi(r); return true;
      }
      // ---- FCVTZS / FCVTZU (scalar, fixed-point -> GPR): sf 0 0 11110 ftype 0 11 00x scale Rn Rd ----
      if (((insn & 0x7F3E0000) >>> 0) === 0x1E180000) {
        const sf = (insn >>> 31) & 1, ft = (insn >> 22) & 3, uns = (insn >> 16) & 1, fbits = 64 - ((insn >> 10) & 63);
        const N = ft === 0 ? 32 : ft === 1 ? 64 : ft === 3 ? 16 : 0; if (!N) return false;
        const f = FMT[N].get(lane(v[rn], 0, N)) * 2 ** fbits;
        setReg(rd, toInt(f, sf ? 64 : 32, uns === 1), false); return true;
      }
      // ---- SCVTF / UCVTF (scalar, fixed-point from GPR): sf 0 0 11110 ftype 0 00 01x scale Rn Rd ----
      if (((insn & 0x7F3E0000) >>> 0) === 0x1E020000) {
        const sf = (insn >>> 31) & 1, ft = (insn >> 22) & 3, uns = (insn >> 16) & 1, fbits = 64 - ((insn >> 10) & 63);
        const N = ft === 0 ? 32 : ft === 1 ? 64 : ft === 3 ? 16 : 0; if (!N) return false;
        const x = getReg(rn, false) & (sf ? M64 : 0xFFFFFFFFn);
        v[rd] = FMT[N].put((uns ? Number(x) : Number(sext(x, sf ? 64 : 32))) / 2 ** fbits); return true;
      }
      // ---- FCVT (scalar precision change): 000 11110 ftype 1 0001 opc 10000 Rn Rd ----
      if (((insn & 0xFF3E7C00) >>> 0) === 0x1E224000) {
        const ft = (insn >> 22) & 3, opc = (insn >> 15) & 3;
        const N = { 0: 32, 1: 64, 3: 16 }, src = N[ft], dst = N[opc];
        if (!src || !dst || src === dst) return false;
        v[rd] = FMT[dst].put(FMT[src].get(lane(v[rn], 0, src))); return true;
      }
      // ---- FCVTL(2) / FCVTN(2): 0 Q 0 01110 0 sz 100001 0111/0110 10 Rn Rd ----
      if (((insn & 0xBFBFFC00) >>> 0) === 0x0E217800) {                    // FCVTL: widen half of Vn
        const sz = (insn >> 22) & 1, es = sz ? 32 : 16, de = es * 2, n = 64 / es, base = Q ? n : 0;
        let r = 0n;
        for (let i = 0; i < n; i++) r = setLane(r, i, de, FMT[de].put(FMT[es].get(lane(v[rn], base + i, es))));
        v[rd] = r; return true;
      }
      if (((insn & 0xBFBFFC00) >>> 0) === 0x0E216800) {                    // FCVTN: narrow into half of Vd
        const sz = (insn >> 22) & 1, de = sz ? 32 : 16, es = de * 2, n = 64 / de, base = Q ? n : 0;
        let r = Q ? (v[rd] & M64) : 0n;
        for (let i = 0; i < n; i++) r = setLane(r, base + i, de, FMT[de].put(FMT[es].get(lane(v[rn], i, es))));
        v[rd] = r; return true;
      }
      // ---- ZIP / UZP / TRN: 0 Q 001110 size 0 Rm 0 opc 10 Rn Rd ----
      if (((insn & 0xBF208C00) >>> 0) === 0x0E000800) {
        const es = 8 << ((insn >> 22) & 3), opc = (insn >> 12) & 7, n = width / es, half = n / 2;
        if (es === 64 && !Q) return false;
        const A = i => lane(v[rn], i, es), B = i => lane(v[rm], i, es);
        let r = 0n;
        for (let i = 0; i < n; i++) {
          let val;
          if (opc === 1 || opc === 5) { const p = opc === 5 ? 1 : 0, j = 2 * i + p; val = j < n ? A(j) : B(j - n); }                       // UZP1/2
          else if (opc === 2 || opc === 6) { const p = opc === 6 ? 1 : 0, k = (i >> 1) * 2 + p; val = (i & 1) ? B(k) : A(k); }            // TRN1/2
          else if (opc === 3 || opc === 7) { const base = opc === 7 ? half : 0, k = base + (i >> 1); val = (i & 1) ? B(k) : A(k); }       // ZIP1/2
          else return false;
          r = setLane(r, i, es, val);
        }
        v[rd] = clearHi(r); return true;
      }
      // ---- INS (element): 01101110000 imm5 0 imm4 1 Rn Rd ----
      if (((insn & 0xFFE08400) >>> 0) === 0x6E000400) {
        const imm5 = (insn >> 16) & 31, imm4 = (insn >> 11) & 15, sz = 31 - Math.clz32(imm5 & -imm5);
        if (sz > 3) return false;
        const es = 8 << sz, di = imm5 >> (sz + 1), si = imm4 >> sz;
        v[rd] = setLane(v[rd], di, es, lane(v[rn], si, es)); return true;
      }
      // ---- SMOV: 0 Q 0 01110000 imm5 0 0101 1 Rn Rd ----
      if (((insn & 0xBFE0FC00) >>> 0) === 0x0E002C00) {
        const imm5 = (insn >> 16) & 31, sz = 31 - Math.clz32(imm5 & -imm5);
        if (sz > 2) return false;
        const es = 8 << sz, x = sext(lane(v[rn], imm5 >> (sz + 1), es), es);
        setReg(rd, x & (Q ? M64 : 0xFFFFFFFFn), false); return true;
      }
      // ---- XTN(2): 0 Q 0 01110 size 100001 001010 Rn Rd ----
      if (((insn & 0xBF3FFC00) >>> 0) === 0x0E212800) {
        const de = 8 << ((insn >> 22) & 3), es = de * 2, n = 64 / de, base = Q ? n : 0;
        if (de === 64) return false;
        let r = Q ? (v[rd] & M64) : 0n;
        for (let i = 0; i < n; i++) r = setLane(r, base + i, de, lane(v[rn], i, es) & ((1n << BigInt(de)) - 1n));
        v[rd] = r; return true;
      }
      // ---- NOT / MVN: 0 Q 101110 00 100000 010110 Rn Rd ----
      if (((insn & 0xBFFFFC00) >>> 0) === 0x2E205800) { v[rd] = clearHi(~v[rn] & M128); return true; }
      // ---- REV64: 0 Q 0 01110 size 100000 000010 Rn Rd ----
      if (((insn & 0xBF3FFC00) >>> 0) === 0x0E200800) {
        const es = 8 << ((insn >> 22) & 3); if (es === 64) return false;
        const per = 64 / es, n = width / es; let r = 0n;
        for (let i = 0; i < n; i++) { const blk = Math.floor(i / per), j = blk * per + (per - 1 - (i % per)); r = setLane(r, i, es, lane(v[rn], j, es)); }
        v[rd] = clearHi(r); return true;
      }
      // ---- modified immediate: MOVI / MVNI / ORR / BIC (vector) / FMOV (vector) ----
      if (((insn & 0x9FF80400) >>> 0) === 0x0F000400) {
        const op = (insn >> 29) & 1, cmode = (insn >> 12) & 15, o2 = (insn >> 11) & 1;
        if (o2) return false;
        const imm8 = (((insn >> 16) & 7) << 5) | ((insn >> 5) & 31);
        if (op === 1 && cmode === 15 && !Q) return false;
        let imm = simdImm(op, cmode, imm8); imm = imm | (imm << 64n);
        const isOrrBic = (cmode < 12 && (cmode & 1) === 1);
        let r;
        if (isOrrBic) r = op ? (v[rd] & ~imm & M128) : (v[rd] | imm);      // BIC / ORR
        else if (op === 1 && cmode !== 14 && cmode !== 15) r = ~imm & M128;  // MVNI
        else r = imm;                                                        // MOVI / FMOV
        v[rd] = clearHi(r); return true;
      }
      // ---- SADDLP / UADDLP / SADALP / UADALP: 0 Q U 01110 size 100000 0 op 010 10 Rn Rd ----
      if (((insn & 0x9F3FBC00) >>> 0) === 0x0E202800) {
        const es = 8 << ((insn >> 22) & 3), de = es * 2, acc = (insn >> 14) & 1, n = width / de;
        if (es === 64) return false;
        const ext = x => U ? x : sext(x, es), mask = (1n << BigInt(de)) - 1n;
        let r = 0n;
        for (let i = 0; i < n; i++) {
          let s = ext(lane(v[rn], 2 * i, es)) + ext(lane(v[rn], 2 * i + 1, es));
          if (acc) s += lane(v[rd], i, de);
          r = setLane(r, i, de, s & mask);
        }
        v[rd] = clearHi(r); return true;
      }
      // ---- three-different: [SU]ADDL/W, [SU]SUBL/W, ADDHN, [SU]ABDL, [SU]MLAL/MLSL, [SU]MULL ----
      if (((insn & 0x9F200C00) >>> 0) === 0x0E200000) {
        const es = 8 << ((insn >> 22) & 3), de = es * 2, opc = (insn >> 12) & 15, n = 64 / es, base = Q ? n : 0;
        if (es === 64) return false;
        const ext = x => U ? x : sext(x, es), mask = (1n << BigInt(de)) - 1n;
        if (opc === 4 || opc === 6) {                                        // ADDHN/RADDHN (U=1) / SUBHN
          const ne = es; let r = Q ? (v[rd] & M64) : 0n;
          for (let i = 0; i < n; i++) {
            let s = opc === 4 ? lane(v[rn], i, de) + lane(v[rm], i, de) : lane(v[rn], i, de) - lane(v[rm], i, de);
            if (U) s += 1n << BigInt(ne - 1);
            r = setLane(r, base + i, ne, (s >> BigInt(ne)) & ((1n << BigInt(ne)) - 1n));
          }
          v[rd] = r; return true;
        }
        let r = 0n;
        for (let i = 0; i < n; i++) {
          const b = ext(lane(v[rm], base + i, es));
          const aw = (opc === 1 || opc === 3) ? lane(v[rn], i, de) : ext(lane(v[rn], base + i, es));
          const d = lane(v[rd], i, de);
          let s;
          if (opc === 0 || opc === 1) s = aw + b;                            // ADDL / ADDW
          else if (opc === 2 || opc === 3) s = aw - b;                       // SUBL / SUBW
          else if (opc === 7) s = aw > b ? aw - b : b - aw;                  // ABDL
          else if (opc === 5) s = d + (aw > b ? aw - b : b - aw);            // ABAL
          else if (opc === 8) s = d + aw * b;                                // MLAL
          else if (opc === 10) s = d - aw * b;                               // MLSL
          else if (opc === 12) s = aw * b;                                   // MULL
          else return false;
          r = setLane(r, i, de, s & mask);
        }
        v[rd] = r; return true;
      }
      // ---- integer three-same pairwise / misc: ADDP, [SU]MINP, [SU]MAXP, UHADD, SABA ----
      if (((insn & 0x9F200400) >>> 0) === 0x0E200400) {
        const es = 8 << ((insn >> 22) & 3), opc = (insn >> 11) & 31, n = width / es, half = n / 2;
        if (es === 64 && !Q) return false;
        const mask = (1n << BigInt(es)) - 1n, ext = x => U ? x : sext(x, es);
        const pair = f => { let r = 0n; for (let i = 0; i < n; i++) { const src = i < half ? v[rn] : v[rm], j = (i % half) * 2; r = setLane(r, i, es, f(ext(lane(src, j, es)), ext(lane(src, j + 1, es))) & mask); } return r; };
        if (opc === 0x17 && U === 0) { v[rd] = clearHi(pair((a, b) => a + b)); return true; }               // ADDP
        if (opc === 0x15) { v[rd] = clearHi(pair((a, b) => a < b ? a : b)); return true; }                   // [SU]MINP
        if (opc === 0x14) { v[rd] = clearHi(pair((a, b) => a > b ? a : b)); return true; }                   // [SU]MAXP
        if (opc === 0x00) {                                                                                   // [SU]HADD
          let r = 0n; for (let i = 0; i < n; i++) r = setLane(r, i, es, ((ext(lane(v[rn], i, es)) + ext(lane(v[rm], i, es))) >> 1n) & mask);
          v[rd] = clearHi(r); return true;
        }
        if (opc === 0x0F) {                                                                                   // [SU]ABA
          let r = 0n; for (let i = 0; i < n; i++) { const a = ext(lane(v[rn], i, es)), b = ext(lane(v[rm], i, es)); r = setLane(r, i, es, (lane(v[rd], i, es) + (a > b ? a - b : b - a)) & mask); }
          v[rd] = clearHi(r); return true;
        }
        return false;
      }
      // ---- scalar D: ADD Dd, Dn, Dm / SHL Dd, Dn, #imm ----
      if (((insn & 0xFFE0FC00) >>> 0) === 0x5EE08400) { v[rd] = ((v[rn] + v[rm]) & M64); return true; }
      if (((insn & 0xFFC0FC00) >>> 0) === 0x5F405400) { const sh = BigInt(((insn >> 16) & 0x7F) - 64); v[rd] = ((v[rn] & M64) << sh) & M64; return true; }
      return false;
    };
  }

    return { makeSimdX, f16, b16, fpImm, simdImm };

})();
var makeSimdX = SIMDX.makeSimdX;
if (typeof module !== "undefined") module.exports = SIMDX;
