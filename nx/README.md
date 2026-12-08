# FakeDevice NX — the emulator core rebuilt in WebAssembly

FakeDevice NX is an experiment forked from FakeDevice: the ARM64 CPU core
that runs the real iOS 14.8 kernel in a browser tab — previously the
JavaScript interpreter in `build/emu.js` (+ `build/simdx.js`) — is rebuilt
as a **WebAssembly module written in C**, with a **JIT tier** on top. The
page shell, the IPSW/kernelcache extraction pipeline (`build/boot.js`),
pack loading, and the device models (`build/devices.js`) stay in
JavaScript, exactly as in the source repo. Only the CPU core crossed into
Wasm, behind the narrowest bridge that keeps MMIO/device calls correct:
device reads/writes, UART transmit, and logging are imports the JS host
services; everything else — fetch/decode/execute, page-table walks, the
TLB, exception delivery, timers, GXF, PAuth, the full integer + AdvSIMD/FP
instruction set — is inside the module.

## The two tiers

**Tier 1 — Wasm interpreter.** `nx/src/nxcore.c` (~2,900 lines, one file)
is a faithful port of the repo's interpreter, quirk for quirk: the same
fault model (a failed walk yields dummy zeros and the instruction
continues; the machine stops after the step), the same timer arithmetic,
the same GXF bank swap, even the same dead barrier mask. It compiles with
freestanding clang — no libc, no Emscripten runtime:

```
nx/build.sh   # clang --target=wasm32 -O2 -nostdlib -> nx/nxcore.wasm
```

**Tier 2 — the "native JIT".** Hot ARM64 basic blocks are translated to
small WebAssembly modules that are instantiated at runtime
(`nx/js/nxjit.js`). Be precise about what "native JIT" means on the web:
**a web page cannot emit raw machine code.** What it can do — and what
this does — is generate WebAssembly at runtime; the browser's Wasm engine
(V8, JavaScriptCore, SpiderMonkey) compiles that to native code. That is
the native path available to a web page, and it is the one used here.
Translated blocks are cached per physical page (with VA variants, like
the repo's JS JIT), invalidated when the guest writes to a compiled page,
and flushed with the TLB. Coverage mirrors the repo JS JIT's instruction
set exactly (branches, ALU imm/shifted, MOV-wide, unsigned-imm
loads/stores, LDP/STP, RET); everything else executes through a generic
tail that runs the one instruction in the Tier-1 interpreter, and blocks
never cross a physical page boundary. The interpreter remains the
correctness fallback for untranslated and self-modifying code.

The JS bridge is `nx/js/nxemu.js`: it exposes the same machine API as
`build/emu.js` (`createMachine`-shaped), so `boot.js`, `devices.js`,
snapshots, and the page UI work unchanged. Snapshot format is shared with
the JS core — a snapshot taken by one core restores on the other
(verified).

## Equivalence (the oracle is the repo's own JS core)

`nx/tools/equiv.cjs` boots the same 14.8 kernelcache (18H17, SHA-256
`2bf684f4…`, kept locally, never committed — Apple's binary) on both
cores and compares a full fingerprint: instruction count, PC, status,
every register, page count, a SHA-256 over all of RAM, and the UART
stream.

| Check | Result |
|---|---|
| NX interpreter vs JS interpreter, 100M insns | identical fingerprint, UART byte-identical |
| NX interpreter vs JS interpreter, 500M insns | identical (RAM SHA-256 `3bbe0af4…`, UART 243 bytes, hash `faa567f6…`) |
| NX JIT vs NX interpreter, aligned counts (100M / 500M) | identical |
| JS snapshot → NX restore, 20M insns | identical |

## Benchmarks

the project's standing benchmark rules: same kernel, same starting state, all tiers back-to-back in
one session (`nx/tools/bench.cjs`), median of 3 runs, wall-time to a
fixed 50M-instruction milestone. Measured in this sandbox (Node 24, shared
CPU throttled to ~1.5 vCPU — absolute numbers will be higher on a real
machine; the ratios are the result):

| Tier | Median time to 50M | Median instructions/sec |
|---|---|---|
| JS interpreter (repo `emu.js`) | 47.45 s | 1,053,657 |
| JS JIT (repo `emu.js`) | 24.79 s | 2,017,283 (≈1.9× its interpreter) |
| **NX Wasm interpreter** | **3.51 s** | **14,227,682 (≈13.5× the JS interpreter)** |
| NX Wasm JIT | 3.77 s | 13,269,307 (≈6.6× the JS JIT) |

**The honest part: the NX JIT does not beat the NX Wasm interpreter.**
It beats the repo's JS JIT by ~6.6× in absolute throughput, but it lands
at ~93% of the Tier-1 Wasm interpreter in this environment. The reason is
measured, not guessed: in the kernel's hot phases the average translated
block is only ~5 instructions (branch-dense idle/driver code), so the
per-block costs — JS↔Wasm boundary crossings for block lookup, entry, and
commit, plus a helper call for every memory access — outweigh the
per-instruction savings of native code. The interpreter, living entirely
inside one Wasm module, pays none of that. The JIT is real, correct, and
faster than the JS JIT it replaces; on this workload the Wasm interpreter
is simply already fast enough that block translation doesn't pay. A
future lever, if anyone wants it: inline the TLB/RAM fast path into
translated blocks instead of calling the shared helpers.

## The site

`docs/` is the same page as the source repo's, rebuilt by
`build/build_site_nx.mjs`: the embedded core script is the NX bridge
(`nxjit.js` + `nxemu.js` + unchanged `boot.js` + a small page adapter)
and `docs/nxcore.wasm` sits next to it. The header carries an
**"NX — WebAssembly core"** pill, and the stats area has a **Core** card
showing the live backend (`Wasm · interpreter` / `Wasm · JIT`, following
the page's existing JIT checkbox). Pack auto-download and IPSW drop-in
extraction work exactly as before.

CI (`.github/workflows/nx.yml`) rebuilds the wasm from source with
freestanding clang — no Emscripten is needed because the core is
`-nostdlib` with its own tiny runtime — runs the repo's JS test suites,
and checks the shipped site script parses and the shipped wasm matches a
fresh build. The full boot-equivalence check needs the kernelcache, which
is never committed, so it runs locally via `nx/tools/equiv.cjs`.

## Bugs the port found (all fixed, all verified against the sources)

- The repo JS JIT is bit-identical to its interpreter at 100M insns —
  confirmed, so it was a valid equivalence target.
- In the C port: a flags-carry computation that silently wrapped (u64
  shift-by-64 is mod-64 in Wasm) — caught by lockstep comparison at
  instruction 86,778 of a boot; a sysreg key packing that aliased two
  distinct registers; a JIT sync path that zeroed SP because the core's
  physical-swap SP model was applied as if it were the JS banked model.
  Each is the kind of bug only a byte-exact oracle catches, which is why
  the oracle came first.
