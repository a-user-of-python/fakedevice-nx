<div align="center">

# Krnl11\*

**A fake iPhone 11 that runs the *real* iOS kernel.**

The genuine iOS 14.8 `kernelcache` Mach-O — not converted, not recompiled —
executed instruction by instruction by a hand-written ARM64 interpreter,
with a fake boot chain (BootROM → LLB → iBoot) and emulated hardware
underneath it.

![iOS](https://img.shields.io/badge/iOS-14.8%20(18H17)-000000?style=flat-square)
![Device](https://img.shields.io/badge/device-iPhone%2011%20%C2%B7%20t8030%20(A13)-1f6feb?style=flat-square)
![Boot status](https://img.shields.io/badge/boot-root%20mounted%20%C2%B7%20launchd%20runs-brightgreen?style=flat-square)
![License](https://img.shields.io/badge/license-all%20rights%20reserved-lightgrey?style=flat-square)

[**▶ Live website**](https://a-user-of-python.github.io/fakedevice/) ·
[**Project state → HANDOFF-V3.md**](HANDOFF-V3.md)

</div>

---

## What is this?

Krnl11\* (formerly *FakeDevice* — *krnl* is the IM4P tag stamped on the
kernelcache; *11* is the iPhone 11 it performs) is a "fake device": an
ARM64 interpreter plus a model of the iPhone 11's hardware that boots
Apple's own XNU kernel exactly as shipped. Nothing about the kernel is
patched, translated ahead of time, or faked — every fix lands in the
*environment* (boot data, device tree, MMIO models, instruction
semantics), so what you see is the kernel's real behavior.

The kernel binary itself is **not** in this repository — it is Apple's.
See [`kernelcache/PROVENANCE.md`](kernelcache/PROVENANCE.md) for exactly
which kernel is used and how it was obtained.

## Where the boot stands

*Artifact-backed state as of 2026-12-07. Frontier numbers (fNNN, rNN)
refer to entries in the durable log [`build/STAGE5-LOG.md`](build/STAGE5-LOG.md).*

| | |
|---|---|
| **Kernel boot** | **Done.** The kernel finishes its own initialization and hands over to launchd (the v1.3 kernel-boot gate, 2026-12-01) |
| **Storage** | **Done.** The emulator stands in for the ANS2 storage processor. NVMe queues are served from the real 14.8 root filesystem image, wrapped in a synthesized GUID partition table (r11), so the kernel finds `disk0s1` exactly as on a device |
| **Root filesystem** | **Mounts.** `BSD root: disk0s1s1`: APFS mounts the System volume (`AzulSecuritySky18H17.N104N841OS`). The browser lineage also mounted all 7 volumes (f566). The headless harness authors the 6 data volumes into a copy-on-write overlay (`tools/author_volumes.py`) |
| **Writes persist** | **Proven.** A boot's writes land in a copy-on-write overlay, and a second boot adopts them (f559–f561) |
| **launchd** | **Runs.** pid 1 execs the real `/sbin/launchd`, and the dyld shared cache now loads (r12) |
| **Current work** | An emulator JIT cache-coherency bug: a code page refilled by storage DMA kept a stale compiled block, so launchd hits SIGILL. The first fix (r13) was not enough. The next lead (a VA-keyed JIT lookup with no PA check) is in the log. Behind it is the **SEP wall**: launchd's MKB_INIT needs the Secure Enclave to answer for real (HANDOFF-V3 Part A) |
| **SpringBoard** | Not yet. After the SEP: system daemons, then display (disp0), GPU (sgx / gfx-asc) and touch models, then backboardd → SpringBoard |

**Why the SEP is the wall:** MobileKeyBag needs the Secure Enclave
Processor. The emulator models the SEP's behavior: it has to answer the
mailbox and RTKit conversation, and keep key state that is real state
(a keybag created in one boot must open in the next). Nothing is
planted or patched in the kernel to get around it.

The complete, current state and the work plan live in
[**HANDOFF-V3.md**](HANDOFF-V3.md). Earlier handoffs are kept for
history: [`HANDOFF-V2.md`](HANDOFF-V2.md) and [`HANDOFF.md`](HANDOFF.md).

### What the emulated hardware covers

| Block | Model (`build/devices.js`) |
|---|---|
| AIC | Interrupt controller: masks, pending, IPIs, timers |
| PMGR | Power-state registers that read back what the kernel writes |
| RTKit IOPs (ANS2, SIO, PMP, SMC, SEP) | Mailbox handshake: HELLO, EPMAP, power state, ping, plus per-app endpoints |
| SMC | SRAM window, key reads answered "not found" |
| NVMe (ANS2) | Admin and I/O queues, PRP lists, 7 namespaces, MDTS 1 MiB, read-only image + COW overlay, synthesized GPT |
| AES | Command FIFO parser, FLAG completion interrupt, FIFO status (the IOAESAccelerator self-test passes) |
| Everything else in the ADT | Logged register windows with pack-defined reset values |

These models drive the headless Node harness. Porting the 2026-12-07 additions (AES, GPT, MDTS) into the website's in-page device layer is still pending.

## How it works

**Everything is separate.** The apps ship as a shell + an emulator core.
No kernel and no machine definition are baked in — the machine arrives
as two files:

1. **Translator pack** — [`build/translator-pack-iphone11.json`](build/translator-pack-iphone11.json)
   (schema in [`build/PACK.md`](build/PACK.md)): a JSON data file
   defining the machine — memory map, load bases, UART, CPU topology,
   device tree, `boot_args` layout. The web core and the native Swift
   core consume the same pack, so they cannot drift (`packcheck`
   proves they agree).
2. **Kernelcache** — the iOS 14.8 (18H17) kernel for iPhone 11,
   Apple's binary, never hosted here.

**First run is autonomous.** On first open, the app fetches both files
itself — no file hunting:

- the translator pack is downloaded from this repo and validated;
- the kernel is **extracted from Apple's own IPSW on Apple's CDN**: the
  app resolves the iOS 14.8 IPSW via the ipsw.me API, range-requests
  only the ~16 MB kernelcache entry (not the ~6 GB IPSW), inflates it,
  unwraps the IM4P, LZFSE-decompresses it, and files it **only after**
  its size (46,748,272 bytes), Mach-O magic, and SHA-256 match the
  known 14.8 build.

Manual import of a kernelcache and a pack is always available as the
fallback (and is how other iOS versions will be tried later).

**A backdoor console** (web page and app) gives open access to the fake
phone: inspect and patch memory and registers, set breakpoints,
single-step, and type into its serial port.

**A JIT** (block compiler to JS) runs the same kernel byte-identically:
1.43× on the real boot, checked by differential and lockstep harnesses
(`test_jit.cjs`, `lockstep.cjs`).

## Deliverables

| Form | Status |
|---|---|
| **Website** — the emulator in a browser tab | [Live](https://a-user-of-python.github.io/fakedevice/) |
| **iPad app** — native Swift core, no JavaScript | v1.2 released. The v1.3 kernel-boot gate is met; the release waits on the usable shell (HANDOFF-V3 Parts A–C) |
| macOS app | Dropped — website + iPad only |

The native Swift core was in sync with the reference core through
frontier 34. Syncing the later frontiers (storage, overlay writes, the
SEP device model) is Part C1 of HANDOFF-V3.

## Roadmap

| Stage | Goal | State |
|---|---|---|
| 0 | Foundation — interpreter, boot chain, pack | ✅ Done |
| 1 | Full kernel boot (to launchd) | ✅ Done |
| 2 | Storage + root filesystem mounts | ✅ Done (mount and write mission closed f561) |
| 3 | SEP (Secure Enclave) | 🔄 In progress — HANDOFF-V3 Part A |
| 4 | Userspace — launchd, daemons, usable shell | 🔄 launchd runs and loads the shared cache; shell and toolset staged |
| 5 | Bootable UI — display, GPU, touch models → SpringBoard | ⬜ The milestone |
| 6 | An app running on it | ⬜ |
| 7 | Productize — v1.3, Krnl11\* rename everywhere | ⬜ (website and repo rename pending) |

After 14.8 boots end to end, the same machine steps up through newer
iPhone 11 kernels.

## Layout

- `build/` — the web implementation and reference core, with its test
  harnesses:
  - `emu.js` — the emulator core: ARM64 interpreter (integer +
    AdvSIMD/FP), the kernel's own page tables walked for translation,
    exception delivery, paged sparse RAM, t8030 UART + MMIO models.
  - `boot.js` — the fake boot chain (`stageBootROM` → `stageLLB` →
    `stageIBoot`), Mach-O loader, `boot_args` and ADT builders.
  - `devices.js` — device models (AIC, PMGR, ANS2 storage, SEP, and others).
  - `translator-pack-iphone11.json` + `PACK.md` — the machine
    definition as data (see above).
  - `STAGE5-LOG.md` — the durable boot log: every frontier, hypothesis,
    and verdict.
  - `snap.cjs`, `run.cjs` — the headless Node harness: boot or resume
    from a snapshot, stream the UART to `runs/<tag>-uart.log`, and save a
    snapshot every 500M instructions.
  - Tests: `test_emu`, `test_simd` (30 checks), `test_single`,
    `keytest`, `adtcheck` (ADT parse-back), `packcheck` (19 checks),
    `test_jit` (JIT vs interpreter), `lockstep`.
- `tools/` — investigation tools. Python: `ipsw_entry.py` (range-download
  one IPSW entry), `udif_extract.py` (APFS partition out of a DMG),
  `apfs.py` / `apfs_cat.py` (container reader, file extractor),
  `author_volumes.py` (authors the 6 data volumes into the overlay),
  `dis.py` / `xref.py` / `strref.py` (kernelcache disassembly,
  cross-references, string references). Node: `bp_regs`, `bp_mem`,
  `bp_args` (breakpoint probes), `snap_before` (snapshot just before a
  UART line appears), `probe_nvme`, `probe_undef`, `probe_fault_page`,
  `trace_fn`, `trace_thread`.
- `docs/` — the website (`index.html`) and its translator pack copy.
- `kernelcache/` — `PROVENANCE.md` only. `kernelcache.raw` is
  git-ignored and never committed. `rootfs/` (the root image and
  overlay) and `runs/` (logs and snapshots) are git-ignored too.
- `native/` — the iPad app: a SwiftUI shell hosting **FakeDeviceCore**,
  the native Swift emulator core (the same sources compile into the app
  and into the SwiftPM package whose `fakedevice-check` harness
  acceptance-tests them headlessly). See `native/README.md`.
- `HANDOFF-V3.md` — the current handoff: proven state, the Part A–D
  work plan, and the hard rules.

## Building and running

The website core is generated from `build/`. After any change to
`emu.js`, `simdx.js` or `boot.js`, run:

```sh
cd build
node build_site.mjs
```

Tests:

```sh
cd build
node test_emu.mjs
node test_simd.mjs
node keytest.mjs
node adtcheck.mjs
node packcheck.mjs
node test_jit.cjs
```

To run the headless boot you need, locally and never committed,
`kernelcache/kernelcache.raw` (see `kernelcache/PROVENANCE.md`) and
`rootfs/rootfs-18H17.img` (the Apple_APFS partition of the 18H17 root
filesystem DMG, from `tools/ipsw_entry.py` + `tools/udif_extract.py`).
Then:

```sh
mkdir -p runs && cd runs
JIT=1 node --max-old-space-size=12000 ../build/run.cjs b1 3000000000
```

The JIT runs at roughly 3–6 M instructions/s. The root mount happens
at about 0.9 G instructions.

The repo also ships a [CodeGraph](https://github.com/colbymchenry/codegraph)
MCP config (`.mcp.json`, version pinned, telemetry off) for code
navigation in agent sessions. Its index stays local (`.codegraph/`).

## Rules the project runs by

- **The kernel is never patched or faked.** Fixes land in the
  environment only; results are the kernel's real behavior. Any
  boot-time policy patch would have to be logged and approved; none
  has been used.
- **No milestone is declared from an instruction count alone** — a
  quiet kernel is a hypothesis, not a boot. Milestones are claimed only
  when the boot's own logs and artifacts prove them.
- **Apple's binaries are never hosted here.** The kernel, root
  filesystem, and SEP firmware travel Apple → device directly.

## License

All rights reserved — published for viewing only. See `LICENSE`. The
iOS kernelcache used with this project is the property of Apple Inc.
and is not included here.
