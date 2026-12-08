# STAGE5-LOG (repo continuation)

The original STAGE5-LOG.md lives in the owner's local workspace and is not in
this repository. This file continues the frontier record from inside the repo.
It starts from the newest core the repo actually held: the one embedded in
`docs/index.html` (site build of 2026-11-30), which is older than the
frontier-48 checkpoint described in HANDOFF.md.

All numbers below are host runs (Node 22, cloud container), JS core, real
iOS 14.8 18H17 kernelcache (SHA-256 2bf684f4…f246, re-fetched from Apple's
IPSW by HTTP range reads, never committed).

## Baseline (repo core as found)

- 900M instructions, 0 exceptions, UART 243 B (ends after the AppleImage4
  nonce-seeds lines).
- From ~460M the CPU spins in the PPL dispatcher (0xFFFFFFF00997A2xx).
  PC/LR/x15 sampled every 250k over 600M–650M: LR constant 0xFFFFFFF007A9B0A8,
  x15 = 2 in every sample. Ring buffer: GEXIT at 0xFFFFFFF00997A380 is
  followed by 0xFFFFFFF0081BAC8C (the instruction after a GENTER), not by the
  ELR the PPL just wrote (0xFFFFFFF0081BACAC).

## Frontier H-GXF — Apple GXF GENTER/GEXIT semantics

- Hypothesis (logged before the run): 0x00201420 is GENTER (six sites, all in
  kernel __TEXT_EXEC trampolines; the core treated it as an AMX no-op) and
  0x00201400 is GEXIT (six sites, all __PPLTEXT; the core jumped to
  GXF_ENTER_EL1). GENTER must save the return PC/PSTATE into the guarded bank
  and jump to S3_6_C15_C8_1. GEXIT must return through ELR/SPSR of that bank.
  In GL1 the EL1 encodings of ELR/SPSR/ESR/FAR/VBAR address the guarded bank.
  Evidence: the only C8_1 writers are locore (which sets the PPL bootstrap
  0xFFFFFFF00997D65C) and that bootstrap (which re-points it at
  0xFFFFFFF0081BAC8C and programs "VBAR_EL1" to the PPL vector page).
- Predicted signature: the dispatcher spin disappears and PPL calls return to
  0xFFFFFFF0081BACAC.
- Result: transitions verified by a transition trace. Every PPL call returns
  to 0xFFFFFFF0081BACAC with x15 = 0 (success). A new failure appears at
  ~465M: an instruction abort at VA 0 (retab with LR = 0 at
  0xFFFFFFF007BD6A58), with SP inside the PPL stack. → next frontier.

## Frontier H-SPSEL — SP_EL0 / SP_EL1 banking

- Hypothesis (logged before the run): the core had one stack pointer and
  dropped `msr SPSel, #imm`. XNU runs threads on SP_EL0 (13 `msr SPSel, #0`
  sites) and the PPL trampoline switches stacks, so every PPL return left the
  kernel on the PPL stack. The fix banks SP_EL0/SP_EL1, switched by SPSel
  (imm and register forms), exception entry (always SP_EL1; vector group
  +0x000 when taken on SP_EL0, +0x200 on SP_ELx), ERET (SPSR.M[0]), GENTER
  (enter on SP_EL1) and GEXIT (SPSR_GL1.M[0]). SP_EL0 mrs/msr is banked.
- Predicted signature: no abort at ~465M; UART grows past 243 B.
- Result: MET. 10 GENTERs complete. UART 243 → 346 B. The next stop is a real
  kernel panic at ~460M:
  `panic(cpu 0 caller 0xfffffff00810a110): "Unable to find driver for this platform: \"apple,t8030\"."`
- Targeted suites: test_emu PASS, simd 30/30, mul 14/14, keytest OK.

## Frontier H-ROOT — root node compatible

- Hypothesis (logged before the run): the pack's root `compatible`
  ("apple,t8030") was a guess. The real N104AP root is
  "N104AP\0iPhone12,1\0AppleARM", and the platform driver matches
  IONameMatch "AppleARM".
- Predicted signature: the "Unable to find driver for this platform" panic
  disappears and UART grows past 346 B.
- Result: MET. The platform panic is gone; 120+ PPL calls. UART reached
  3,695 B (now past AUC / ACM / AppleARMBootPerf / CoreAnalyticsHub), then a
  real kernel data abort at 0xFFFFFFF0082B1F00 on 0x56B7FFF00776E800: a
  PAC-signed pointer used as an address. → H-PAC.

## Frontier H-PAC — authentication returns the canonical pointer

- Hypothesis (logged before the run): the core modelled every PAuth op as a
  no-op, so signed pointers reaching registers kept their PAC field.
  AUTxx/XPACx (incl. the hint-space forms on x30/x17) and the authenticating
  branches (BRAA/BLRAA/RETAA...) must yield the canonical pointer (PAC field
  replaced by the sign extension of bit 55; VA size from TCR T0SZ/T1SZ), which
  is what hardware produces for a correctly signed pointer. Signing stays a
  no-op.
- Predicted signature: no abort at 0xFFFFFFF0082B1F00; UART grows.
- Result: MET (checked from a 440M snapshot). Next stop: a NULL virtual call
  in the same function. Its getProperty("usbphy-frequency") on arm-io is cast
  to OSData with no NULL check, and our arm-io lacked the property. → H-ARMIO.

## Frontier H-ARMIO — real arm-io properties

- Hypothesis (logged before the run): carry the real N104AP arm-io properties
  verbatim (usbphy-frequency, soc-generation "H12", chip-revision,
  iommu-present). The pmgr-referencing function-* properties and the IMPL
  windows are left out.
- Predicted signature: no fetch abort at PC 0; UART grows past 3,707 B.
- Result: MET. Clean boot: 900M instructions, 0 exceptions, UART 2,633 B, and
  the kernel goes quiet. This is byte-for-byte the frontier-48 measurement in
  HANDOFF.md (800M, 0 exceptions, 2,633 B): the repo core now reproduces the
  frontier-48 state.

## Frontier H-IRQ — interrupt model (prerequisite for F49)

- The core had no DAIF state and no asynchronous exceptions at all; WFI
  stopped the machine. RTBuddy's mailbox and any timed sleep need them.
- Added: PSTATE.DAIF (DAIFSet/Clr immediates, DAIF register, saved/restored
  through SPSR on exceptions/ERET/GENTER/GEXIT); an IRQ input pin; the
  virtual timer as an FIQ source; async delivery to the correct vector group
  (+0x80 IRQ / +0x100 FIQ, SP_EL0 or SP_ELx group); WFI wakes on a pending
  interrupt or lets virtual time skip to the next armed deadline (tracked as
  idleSkip; icount stays an instruction count).
- devices.js: AIC model (documented AIC1 register layout: EVENT with
  auto-mask, MASK/SW set/clear, IPI send/ack/mask, TARGET) attached at the
  pack's aic address; every reg window of every mirrored node (9 ANS windows
  + sart-ans) is a logged device, so the kernel's first ANS touch is
  recorded.

## Frontier 49 — item 1 (pack: ANS IOP region slots)

- Pack gains `armIoMirror`: the real /arm-io/ans subtree (ans `iop,ascwrap-v2`,
  role ANS2, 9 reg regions, child iop-ans-nub `iop-nub,rtbuddy-v2`) and
  /arm-io/sart-ans, verbatim from DeviceTree.n104ap.im4p (IPSW). One phandle
  reference is remapped: ans `interrupt-parent` 26 (real aic) → 4 (pack aic),
  recorded as `remappedFrom`.
- Pack gains `iopRegions`: the fake iBoot fills iop-ans-nub region-base/size
  with a DRAM carveout at 0x800000000, size 0x1000000. That range lies below
  kernelPhysBase (boot_args physBase = 0x801004000), so it is outside the
  kernel's managed memory, as an iBoot carveout is.
- ADT 10,800 B, consistent. packcheck: build JSON, docs JSON and BUILTIN_PACK
  identical.
- emu.js gains a device-model hook (`addDevice`) on the MMIO path for the
  ASCWrap / mailbox / NVMe models (items 2–3).

## Frontier H-SIMDX — census of unimplemented instructions

- With interrupts live, the kernel took new paths and hit undefined-instruction
  panics one per run (ADDP Dd; LDPSW; INS element). Every distinct word of
  __TEXT_EXEC + __PPLTEXT (1,057,261) was executed once on a scratch machine:
  7,149 were rejected. About 1,600 are udf padding and about 2,300 do not
  decode (data); the rest were real gaps (vector FP arithmetic, FMOV imm, FP
  conversions, ZIP/UZP/TRN, INS/SMOV, XTN, NOT, REV64, the modified-immediate
  class, pairwise/long integer ops, LDLAR/STLLR, LDPSW, ADDP scalar).
- simdx.js implements them; test_simdx.mjs checks 30 LLVM-assembled cases
  against hand-computed results (30/30).
- Re-census: 4,016 rejected, of which 125 decode as instructions. Those are rare
  forms (dot products, SHA3, saturating ops) plus non-canonical
  LDAR/STLR-space words (data).
- build_site.mjs regenerates the site core from build/ (emu + simdx + boot);
  checked in Chromium: the core loads, and the only errors are file:// fetches.

## Frontier H-ANDSP — logical immediate writes SP

- Observed (H-IRQ run, from the 440M snapshot): the first legitimate kernel
  page fault (a write to freshly allocated 0xFFFFFFE80DB4C000) is followed by
  `Kernel instruction fetch abort at pc 0x0, lr 0x0`. A per-instruction trace
  of the faulting function (0xFFFFFFF007CC94A4) shows its saved x29/x30 slot
  zeroed by `stp q0, q0, [sp, #80]`, because the preceding
  `and sp, x9, #0xffffffffffffffc0` left SP unchanged.
- Hypothesis (logged before the fix): AND/ORR/EOR (immediate) with Rd = 31
  must write SP (ANDS writes XZR). The core wrote XZR for all of them.
- Checked: the ADD/SUB immediate and extended forms with SP were already
  correct.
- Predicted signature: no PC-0 panic; UART grows past 1,317 B.
- Result: MET (clean boot, 2.0B instructions). The page fault is handled
  (1 exception, recovered), and the boot continues through AppleSSE, AUC
  start, AppleSEPKeyStore, APFS sysctl registration, AppleCredentialManager
  start, L2TP, and then:

      Waiting on <dict ID="0"><key>IOProviderClass</key><string ID="1">IOMedia</string>
        <key>Content</key><string ID="2">Apple_HFS</string></dict>
      Still waiting for root device   (repeating)

  UART 4,819 B at 2.0B instructions; ~50.6k timer FIQs taken.

## MILESTONE — full kernel boot (v1.3 gate)

The kernel finishes its own initialization with the serial console alive and
stops only for want of a root filesystem ("Still waiting for root device").
This is the v1.3 gate as HANDOFF.md §7 defines it. Host evidence, JS core,
clean boot from the real 18H17 kernelcache: 2.0B instructions, 1 handled
exception, UART 4,819 B. No kernel patches. (The full gate suite on the final
state comes with the next commit's checks: test_emu, simd, simdx, mul,
keytest, adtcheck, packcheck.)

## Frontier 49 (storage) — the arm-io driver never finished starting

- Measured: through 2.0B instructions, zero accesses to the AIC, to any of
  the 9 ANS windows, or to sart-ans. Nothing under arm-io gets a driver.
- The match chain read from the prelinked personalities: AppleT803xIO
  (IONameMatch arm-io,t8030, on the platform expert's IOPlatformDevice)
  publishes the AppleARMIODevice children that AppleInterruptController
  (aic,1), AppleASCWrapV2 (iop,ascwrap-v2), AppleSART (sart,t8030), …
  match on. RTBuddyV2 (iop-nub,rtbuddy-v2) sits on AppleA7IOPNub, and
  AppleANS2NVMeController on RTBuddyService role ANS2.
- AppleT803xIO::start (0xFFFFFFF0090A2C4C, located via the string xref) is
  entered at ~488M and never returns. A call trace shows it blocked in
  IOService::mapDeviceMemoryWithIndex(0) on arm-io. The pack's arm-io "reg" was
  one 4 GiB window, so that single mapping means ~262k PPL page-table calls.
- Hypothesis H-ARMIOREG (logged before the run): use the real arm-io reg (eight
  0x2000 implementation-register windows) and ranges (two entries) verbatim.
- Predicted signature: AppleT803xIO::start returns; the AIC sees its first
  register accesses; arm-io children start probing (ANS windows touched).
- Result: MET. AppleT803xIO::start passes the mapping and stops at a real
  panic: "AppleT803xIO::start: can't find 'function-clock_gate', update
  Device Tree".

## Frontier H-PMGR — the power manager

- Hypothesis (logged before the run): mirror the real /arm-io/pmgr subtree
  verbatim, add the real arm-io properties AppleT803xIO requires
  (function-clock_gate / function-power_gate → pmgr, clock-frequencies,
  acc-impl, cpm-impl), and model the PMGR power-state registers (TARGET in
  bits 3:0, ACTUAL in bits 7:4, settling immediately). Tool: build/mkmirror.py
  (reads the IPSW device tree, writes all pack copies).
- Predicted signature: no function-clock_gate panic; AppleT803xIO starts;
  arm-io children probe.
- Result: MET. The children start. Next stop: the SART driver (sart-ans)
  panics "iommu register address … (pa 0x27ac50000) is not PPL-protected".

## Frontier H-IORANGES — PPL-protected I/O ranges

- Hypothesis (logged before the run): PPL only accepts IOMMU registers listed
  in /defaults pmap-io-ranges, which the pack lacked. Carry the real
  property (DART, SMMU, DSID, NVMe and SRT1 ranges; SRT1 = 0x27ac50000,
  len 0x8000).
- Result: MET. Next stop: "ApplePMGR: AppleT8030PMGR::commonSramCheck()
  Incorrect sram state 0".

## Frontier H-PMGRSRAM — SRAM power state

- From the check's code: PMGR reg 0x23b0f0010, bits 15:12 must read 5 (SRAM
  on, as iBoot leaves it). Hypothesis: that register resets to 0x5000.
  Reset values are pack data (pack.pmgrModel.resetValues), not core constants.
- Result: MET. The kernel now reaches "Still waiting for root device" at
  ~587M (was ~1B). Next stop: "ApplePMGR::initDriver: REQUIRE failed:
  _optionalBridges & (0x1 << i)".

## Frontier H-BRIDGES — bridge settings iBoot adds

- From the code: for each of the 18 pmgr bridges the driver reads
  "bridge-settings-%d" from the pmgr node (a list of 8-byte register/value
  tunables), and a missing one must be optional (optional-bridge-mask 0xe00).
  The IPSW device tree has none: iBoot adds them at boot.
- Hypothesis (logged before the run): provide them as iBoot would if it
  programmed no tunables (empty lists), recorded in pack.iBootAddedProps.
  On silicon the tunables affect performance and power, not function.
- Predicted signature: no REQUIRE panic; PMGR init continues.
- Result: MET. Next stop: "voltage-states0 not found".

## Frontiers H-VSTATES … H-DVFMFILL — iBoot's DVFM data

Each frontier was diagnosed from the driver's own code. Each hypothesis and
its predicted signature were logged here before the run. All values are boot
data or device-model reset values in the pack; no kernel state is touched.

- H-VSTATES: ApplePMGR reads voltage-states<perf-domain id> (u32 frequency
  word, u32 mV) for each perf-domains entry (SOC 0, ECPU 1, DCS 2, PCPU 5,
  ANE 8, AVE 10, DISP 11). CPU domains count entries with a non-zero first
  word (< 16). iBoot adds these at boot; plausible tables were synthesized.
  MET.
- H-VSRAM: perfStateToVoltage asserts voltageStatesSRAM: a -sram companion
  table per domain. MET.
- H-DVFM: initACCDPE derives each cluster state's frequency from the ACC
  DVFM slot registers 0x2X0e70040 + 0x20*state (bit 21 enable, M bits 12:4,
  P bits 3:0; f = ref*M/(P+1)). Every P-cluster state must match an
  ifane-max row exactly. Its MHz column is the real A13 P-core set (540, 912,
  1296, 1860, 2184, 2400, 2592, 2664). The integer-ratio rows were used:
  912/1296/2184/2400/2592/2664. E-cluster: 600–1728 MHz. MET (with H-DVFMFILL).
- H-DVFMFILL: the slot table ends where a slot repeats the state-0 value
  (iBoot fills unused slots that way). Without it, slots read 0 → extra
  states → "state < perfStateCount". MET.
- P-cluster reference is 12 MHz (a fixed /2), so the P-cluster M values are
  doubled to land on the table frequencies. MET: ApplePMGR init completes.
  AppleCLPCv3, AppleBTM, AppleT8030BTM and AppleT8030PPM start.

## Frontier H-FPIMM — SIMD/FP load/store with large immediates

- Next stop: a data abort in ApplePPMCPMS::initLocal at `str d0, [x21,
  #31528]`. Isolated test: the core stored at +0. The decoder tested bit 21
  (register offset) before the unsigned-offset class, but in that class
  bit 21 is imm12[11]. Every SIMD/FP LDR/STR with imm12 >= 0x800 was wrong.
- Fix: register offset only in class 0x3C with bits 11:10 = 10.
- Predicted signature: no data abort in ApplePPMCPMS; boot continues.
- Result: (pending clean run)


## Frontier H-AIC / H-AICN — interrupt controller

- AppleInterruptController::start ran but returned at once: no
  "InterruptControllerName" on its nub, because the pack's synthesized aic node
  differed from the real one (device_type "aic" vs "interrupt-controller",
  aic-version 1 vs 2, one reg window instead of two, no ipid-mask /
  #main-cpus / target-destinations).
- H-AIC: build the aic node from the real properties verbatim (pack keeps
  phandle 4). MET: start proceeds, then panics "ipid-mask property length is
  72 but should be 112".
- H-AICN: the AIC INFO register must report 576 IRQs (72 B = 18 words), not
  896. MET: AIC driver starts (4 reads, 596 writes). The boot still reaches
  the root-device wait.

## Frontier 49 — current position

- AppleA7IOP::start (0xFFFFFFF0083918EC) runs on the ANS node at ~549M. It
  calls IOInterruptEventSource::interruptEventSource (0xFFFFFFF0080E7CC8) for
  the mailbox interrupt, and that call does not return by 1.0B. So the code
  that creates the AppleA7IOPNub (0xFFFFFFF0083921D8 → 0xFFFFFFF008398A4C)
  never runs, and RTBuddy never starts. Note: the AIC driver starts later
  (~572M) than this registration.
- Next: find where registerInterrupt waits (interrupt-controller lookup vs.
  ANS interrupt specifier), then build the ASC/RTKit IOP model.

## Frontier H-CPUS1 / H-NOCLPC / H-SEGMENTS / H-IOP — the storage chain comes alive

- H-CPUS1: AppleInterruptController::start blocked registering its input
  with IOCPUInterruptController, which is created only after all CPUs check in.
  The emulator runs one CPU, but the tree lists six. Hypothesis: boot-arg
  `cpus=1` (standard XNU option). MET: AIC start completes. AppleA7IOP's
  interrupt registration returns, AppleA7IOPNub is created, and
  `RTBuddy(ANS2): start` runs. AppleANS2NVMeController and
  AppleANS2CGNVMeController probe the ANS2 provider (console lines
  logged). First panic after that: AppleCLPC power_map assertion
  (virus_power monotonicity) on the synthesized DVFM tables.
- H-NOCLPC: pmgr/clpc left out of the ADT (pack.omitNodes; this machine has
  no CLPC characterisation). MET: no panic; boot reaches the root wait.
- AppleANS2NVMeController::start (0xFFFFFFF0094495AC) blocks in
  waitForMatchingService("ANS2Endpoint1"), the RTBuddy endpoint service
  published once the IOP's RTKit endpoint map arrives.
- H-SEGMENTS: iBoot adds segment-ranges/segment-names to the IOP nub (32-byte
  entries {phys, iova, remap, size, flags}; names ';'-separated). Added for a
  __TEXT/__DATA pair in the carveout. MET: RTBuddy's segment parse returns
  an object.
- RTBuddy setPowerState(2) (0xFFFFFFF0083A7AC0) runs at ~602M. Its gated
  action marks a power transition pending and returns kIOReturnNotReady. The
  boot routines (0xFFFFFFF0083A82E8 / 0xFFFFFFF0083A8404) never run, and no
  ASC register is ever touched.
- H-IOP: devices.js gains the ASC/RTKit IOP model (CPU running, apple-mailbox
  layout, RTKit endpoint-0 handshake: HELLO → EPMAP(0x20,0x21) → power acks;
  level IRQ on ans interrupts[2] = AIC 419). It sits idle: the AIC shows
  IRQ 419 registered (MASK_SET 0x4134 bit 3, TARGET 0x368c) but never
  enabled (no MASK_CLR 0x41b4). Nobody listens on the mailbox yet.
- Next: follow RTBuddy's pending power transition to what is meant to
  complete it.

## Frontier H-RUNNING / H-PRELOADED — how iBoot hands the IOP over

- RTBuddy's config routine (0xFFFFFFF0083A60FC) reads rtb_* boot-args and nub
  properties: disable, power-managed, dont-power-on, stand-alone,
  no-shutdown, watchdog-enable, timeout, pre-loaded (→ cfg+76), running
  (→ cfg+77), no-firmware-service, asc-dram-mask, sram-index, … Without
  pre-loaded/running, setPowerState(2) defers the boot (kIOReturnNotReady
  path) and waits for a firmware service that, for ANS, never comes.
- H-RUNNING (pre-loaded=1 + running=1 on iop-ans-nub): behaviour changes.
  AppleANS2NVMeController::start now runs earlier (~616M) and takes a data abort
  in IOService::getProvider on RTBuddy's service: the parent registry object
  has a zero vtable word (0xFFFFFFE4CCAB0000). Panic backtrace taken by
  frame-pointer walk: 0x80911244 ← 0x808F018 ← 0x80977D0 ← 0x94497D4
  (controller start). The mailbox is still never read.
- H-PRELOADED (pre-loaded only): no crash, same deferred behaviour as before.
  Kept as the committed state.
- Next: with running=1, find what replaces or frees RTBuddy's service before the
  controller uses it (RTBuddy takeover path vs an emulator memory fault). Then
  the IOP model's HELLO/EPMAP handshake.

## Frontier H-XPAGE — page-crossing loads/stores

- With running=1, RTBuddy's object (vtable 0xFFFFFFF00781D368) had only the
  low 32 bits of its vtable pointer zeroed at ~589.7M. A watchpoint found the
  writer: `stp x1, x1, [x3, #32]` at 0xFFFFFFF00995CB88 (a zeroing loop) storing
  to 0x…70BFFC. The store crosses a page boundary, and the core wrote all
  8 bytes to consecutive physical addresses after translating only the first
  byte. The upper half landed in the next physical page: RTBuddy's object.
- Fix (logged before the run): any access crossing a 4 KiB boundary is split per byte
  and translated per byte. Targeted suites: test_emu, simd 30/30, mul 14/14,
  simdx 30/30.
- running=1 restored on iop-ans-nub. Predicted signature: no controller-start crash;
  RTBuddy proceeds to the IOP.
- Result: (pending)
- Result: MET (H-XPAGE). With running=1 there's no corruption, RTBuddy logs
  "RTBuddy(ANS2): Resuming...", and **the first-ever accesses to the ANS
  registers** happen (the frontier-49 signature predicted in HANDOFF.md).

## Frontier H-MBOX* / H-PWRACK — the RTKit handshake completes

Each step was diagnosed from the kernel's own code or RTBuddy's own debug dump.
Each hypothesis and its predicted signature were logged before the run.
- Register map from RTBuddy's panic dump: IDLE_STATUS 0x8000, MAILBOX_SET
  0x8100, MAILBOX_CLR 0x8104, INBOX_CTRL 0x8108 (AP→IOP), OUTBOX_CTRL 0x810C
  (IOP→AP). Send 0x8800/0x8808, receive 0x8830/0x8838.
- From AppleA7IOPV2::_getOutboxEmpty: EMPTY = bit 17, bits 18–19 = error.
  From the receive routine (0xFFFFFFF008397F30): pending count in bits 23:20
  of OUTBOX_CTRL. Each message's RECV1 upper word bits 23:20 = messages
  remaining (the loop stops at 1). The AP writes bit 0 to enable the interrupt.
- Mailbox interrupt: AIC 419 (ans interrupts[2]), the line AppleA7IOP unmasks
  (416 was tried and rejected).
- H-PWRACK: an IOP resuming from iBoot reports power ON (type 7, 0x20) after the
  final EPMAP reply (bit 51 = LAST).
- Result: the full handshake runs: HELLO(v11) → HELLO_REPLY → EPMAP(eps 0x20,
  0x21) → EPMAP reply → IOP_PWR_ACK 0x20 → AP_PWR_STATE 0x20 → ack. The console
  shows `AppleANS2NVMeController::start::394: Found the ANS2Endpoint1`, and there's
  no panic through 850M instructions.
- Next: the ANS2 endpoint protocol and NVMe controller registers (ans reg window 3,
  0x27ACC0000), then serving the rootfs image read-only.

## Frontier H-ANSBOOT — NVMe block boot status

- After the handshake, AppleANS2NVMeController programs the SART (48
  accesses), ANS window 4 (0x279000000: +0x1410/0x1420/0x1430 = 0x1000,
  +0x8000 = 9, +0x1810 = 0x80, +0x8008 = 7, +0x8014 = 1) and windows 1/2, then
  polls window 3 (0x27ACC0000, the NVMe block) at +0x1300.
- Hypothesis (logged before the run): +0x1300 = ANS BOOT_STATUS, and the firmware reports
  BOOT_STATUS_OK 0xde71ce55 (mainline Linux apple nvme). Pack data:
  iopModel.windowResets.
- Result: MET. One read, then
  `AppleEmbeddedNVMeController::SetNamespacesStruct(): Obtained 7 namespaces from DT`
  and `CreateDeviceInterrupt: ANS2 NVMe interrupt index - 0x4`.
  The controller then goes quiet (no MMIO, no endpoint messages) through 1.1B.
- Next: find what the controller waits on (thread trace from its start), then the
  NVMe register model (CAP/CC/CSTS/AQA/ASQ/ACQ, Apple linear SQ + NVMMU TCBs) and
  admin commands (identify), then I/O reads from the rootfs image.

## Frontier H-NOSPI — SPI pin functions on ans

- The controller start blocked resolving ans `function-spi0_sclk_config`
  (a GPIO pin-mux function on phandle 0x23, a GPIO controller this machine
  doesn't have). The code tolerates the property being absent.
- Hypothesis (logged before the run): leave function-spi0_sclk_config / _mosi_config
  off the mirrored ans node (pack.omitProps).
- Result: MET. The controller proceeds into NVMe init: Identify-data
  assertions (`ReleaseIDNode: 0 != data`, no NVMe command model yet), then
  `InitializeWallTime: IOBSD didn't show up in 60 secs` →
  panic "Could not initialize wall time".
- Diagnosis: clock scale. The core charges 41 timer ticks per instruction, so
  60 s of kernel time ≈ 35M instructions, too little for BSD to publish IOBSD.
  Next hypothesis (H-CLOCK): a configurable, more realistic ticks-per-instruction
  ratio (pack data), relying on WFI idle-skip for sleeping waits. It needs a full
  re-validation of the boot (the 41 came from early frontiers). Then the NVMe
  command model (admin Identify, linear SQ / NVMMU TCBs, I/O reads).

## Frontier H-CLOCK — instruction-to-time ratio

- Hypothesis (logged before the run): timer ticks per instruction becomes pack data
  (timing.ticksPerInsn) and moves from 41 to 4 (60 s ≈ 360M instructions);
  sleeping waits still skip ahead via WFI idle-skip.
- Result: MET. Clean boot to 1.8B: the wall-time step passes, and the NVMe
  driver reaches controller init. It reads NVMe CAP (+0x0/+0x4 of ans#3) = 0,
  SetNVMeProperties fails (0xE00002C9), `InitializeController Failed`. The
  cleanup path panics:
  "pmap_remove_range_options: attempt to remove mapping of writable
  PPL-protected I/O address 0x27ace8000" (the error path itself).
- Next: the NVMe controller model in ans#3. Registers (CAP, VS, CC, CSTS,
  AQA, ASQ, ACQ, doorbells), Apple's linear submission queue + NVMMU TCBs
  (mainline Linux apple nvme as behaviour reference), the admin commands
  (Identify controller/namespace, create I/O queues, features), then
  read-only I/O against the rootfs image.

## Frontier H-NVME / H-INTMS — the kernel enumerates the emulated SSD

- devices.js makeNvme: an NVMe controller in ans window 3 (0x27ACC0000).
  Registers: CAP/VS/CC/CSTS/AQA/ASQ/ACQ, doorbells, INTMS/INTMC, Apple linear-SQ
  doorbells. Admin commands: Identify ctrl/ns/list, features, create I/O CQ/SQ,
  log page, vendor accept. I/O: reads from a read-only backing (zeros without
  an image); writes refused. Completions are written to guest RAM with the phase
  bit; level IRQ on AIC 422 (ans nvme-interrupt-idx 4). Pack: nvmeModel.
- First run: IRQ storm on 422. The driver masks via INTMS and expects the
  line to drop. H-INTMS: line = completions pending AND NOT masked. MET.
- Kernel-side setup observed: linear-SQ/NVMMU programming (0x24xxx; TCB bases
  0x28108/0x28110, 0x28100 = 0x3F; TCB invalidate 0x28118 + status 0x28120 per
  command), AQA/ASQ/ACQ, CC = 0x460001, then the admin sequence: Identify ctrl,
  Set Features(7), Create IO CQ, Create IO SQ, Identify ctrl, Identify ns 1–7.
  Console:
    nvme: Vendor ID 0x106b / Model "APPLE SSD AP0128N (emulated)" /
    Serial FAKEDEVICE0000000001 / Found 7 namespaces / nsid[1..7] as nstype[0]
- Stop: `CreateEmbeddedBlockDevice: Start failure for NS 255` (Apple's NVRAM
  namespace: fNVRAMSize 0) → Initialize Controller Failed → cleanup panic
  (PPL I/O unmap of 0x27ACE8000).
- Next: Apple's vendor-specific Identify fields (namespace types, NVRAM
  namespace/size, NAND geometry: "S3E A0 Invalid 1x slc 1D 0 plane 0GB"),
  then I/O reads backed by the rootfs image (not in this container: fetch the
  18H17 rootfs from the IPSW and prepare it per ROOTFS-PREP).

## Frontier H-NVRAM — iBoot's NVRAM handoff

- /chosen nvram-total-size and nvram-proxy-data are zero in the IPSW template;
  iBoot fills them. Hypothesis (logged before the run): 0x10000 bytes, with the proxy data an empty
  CHRP NVRAM (one free 0x7F partition, header checksum per IODTNVRAM).
  Pack: chosenBlobs (image generated in boot.js).
- Result: MET. `AppleEmbeddedNVMeNVRAM::GetNVRAMSize: NVRAM size is 65536
  bytes`; AppleANS2CGNVMeController finishes init (now listed among the
  platform panic actions). Next stop: `panic: cannot find IOAESAccelerator`.
  The storage stack needs the SoC AES engine (aes node + driver). Content
  protection leads on to the SEP.

## Performance — profile and JIT v1 (in progress)

- Profile, 60M instructions of real boot (node --cpu-prof): stepBody decode/
  dispatch 37%, translate 15%, fetchInsn 7%, read/writePhys+readMem/writeMem
  ~14%, GC 4%, setReg 3%.
- JIT v1 (emu.js): basic blocks (≤64 instructions, one 4 KiB page) compiled
  to JavaScript functions over the interpreter's own helpers. Covers ADD/SUB
  imm/reg, MOVZ/N/K, ADR/ADRP, logical reg, LDR/STR unsigned imm, LDP/STP
  (x/w; offset/pre/post), B/BL/B.cond/CBZ/CBNZ/TBZ/TBNZ/RET. Precise faults
  (PC + count published before each memory access); invalidation on code-page
  writes. Off by default until differential tests pass.
- JIT v1, measured (host run, Node 22, first 100M instructions of the real
  boot): interpreter 41.1 s, JIT 28.7 s (1.43×). UART byte-identical.
  Lockstep (build/lockstep.cjs: interpreter and JIT machines compared after
  every JIT step): identical through 100,000,003 instructions / 19.95M steps.
  Differential (build/test_jit.cjs) on sampled kernel words: see result line
  below.
- Fixes found by lockstep: blocks embed VA constants, so the cache is keyed by
  VA within each PA slot (the identity-mapped alias reused a kernel-map block). Blocks
  never span a point where an unmasked timer could fire, nor run with an IRQ pending.
  Interrupt timing is identical to the interpreter's.
- The generic in-block path runs uncovered instructions through the
  interpreter with the pre-fetched word. A block ends at branches,
  system/exception instructions, or any PC change.
- Remaining cost: BigInt arithmetic and memory translation. The next step
  toward the order-of-magnitude goal is register/flag state as Numbers (or a
  WebAssembly backend with i64), not more dispatch work. Usage: JIT=1 for
  snap.cjs; m.setJit(true) in code. Off by default until a lockstep pass
  across the interrupt-driven part of the boot (>440M) is recorded.
- Differential result (test_jit.cjs, the interpreter run for exactly the JIT block's instruction
  count): 8,001 sampled kernel words, 21,860 random-state cases, 0 mismatches.

## Next frontier (recorded, not started): IOAESAccelerator

- Panic after NVMe init: `cannot find IOAESAccelerator`. Driver:
  AppleS8000AESAccelerator (IONameMatch aes,s8000). Real node /arm-io/aes:
  reg 0x235008000 + 0x23D2D0000 (0x4000 each), interrupts 0x1C7, aes-version 3,
  iommu-parent 0x59 = /arm-io/dart-sio/mapper-aes,
  clock-gates 0x55 = /arm-io/sio/iop-sio-nub.
- Chain to model: (1) DART (dart-sio) with real page-table walking for DMA;
  (2) the SIO IOP: a second RTKit coprocessor (reuse the ANS IOP model:
  mailbox map, handshake); (3) the AES engine (command FIFO, key slots,
  DMA). The system volume itself is unencrypted on iOS 14, but the kernel
  requires the service before continuing.

## Session 2026-12-07 (cloud) — repo-side reconstruction toward the f566 state

Context: the handoff-V3 working tree (log f447–f577, SEP-era devices, seeds, overlay tools)
was never pushed. This session rebuilds from what the repo holds. Numbering: r-entries
(r1, r2, …) for this lineage, so they never collide with the local f-series.

- r1 (assets). Kernelcache range-fetched from Apple's 18H17 IPSW (kernelcache.release.iphone12b):
  46,748,272 B, SHA-256 2bf684f4…e4f246 — matches HANDOFF-V3 §3. DeviceTree.n104ap.im4p
  extracted → build/devicetree-n104ap.bin. Rootfs: 018-61920-016.dmg (5.57 GB, UDIF, LZFSE
  chunks) → tools/udif_extract.py → rootfs/rootfs-18H17.img, the Apple_APFS partition only:
  8,483,758,080 B = 2,071,230 × 4 KiB; NXSB block_count 0x1f9abe = 2,071,230 agrees exactly.
  SHA-256 3daf5221…206cec0. (HANDOFF-V3 quotes 8,483,792,384 B / a 66-hex-digit SHA; the
  container's own block count is the authority here.) All local only, gitignored.
- r2 (core). docs/index.html carries the newest pushed core: emu.js (f491/f523/f537 era: EL0
  contexts, stage-1 permission faults) and boot.js (f469–f486 trust-cache handoff, f415–f445
  root-matching, f409 system-volume-auth-blob, f483 anchor gap). docs/translator-pack is the
  SEP-era pack (sepModel, aesModel, sio/pmp/smcModel, filesystemsMirror, trustCacheHex).
  Promoted all three into build/. packcheck 3 copies identical; test_emu, simd, simdx, mul,
  keytest, adtcheck green.
- r3 (devices). devices.js rebuilt for that pack: one makeAscIop per RTKit node (ans, sio,
  pmp, smc, sep) from the pack; SIO asio app (START→STARTED v9, else ACK, tag/ep echoed);
  SMC app (INIT 0x17 → SRAM base; other keys logged unanswered) + SRAM window; AES completion
  contract (+0x200 → IntStatus bit0, W1C, level IRQ 455); NVMe window 3 over a read-only
  image + RAM copy-on-write overlay (writes land in the overlay; overlay file load/save).
  All 63 devices attach. JIT run: 2.5–4 M instr/s.
- r4 (first boot b1). PANIC ~650M: `RTBuddy(SMC)::_handleEPRollCall … REQUIRE failed:
  kRtbIopStatusVersionOk == _processor->getIopStatus()`. SMC is the first IOP touched
  (iop-smc-nub omits pre-loaded → "RTBuddy(SMC): Resuming..."). Mailbox: AP pops reset
  HELLO; sends SET_IOP_PWR 0x220; model acked at once (7/0x220); AP sends HELLO_REPLY; model
  sends EPMAP → panic. Breakpoint trace (runs/probe_status.cjs) on setIopStatus
  0xFFFFFFF0083A89D0 (stores processor+212): status 4 at the power request; 5 (VersionOk) from
  the HELLO handler (lr …83B3D14); 8 from the IOP-power-state handler (…83B406C: power state
  0x20 → 8) — then roll call (…83B3DD0) sees 8. The AP processes queued messages in order, so
  an instant PWR_ACK is consumed before the EPMAP.
  Hypothesis r4: the IOP acks SET_IOP_PWR only after the HELLO/EPMAP handshake completes.
  Model change: during the handshake the ack is held and sent on the AP's final EPMAP reply
  (the existing H-PWRACK point). Predicted signature: no SMC roll-call panic; SMC reaches
  power-on; later IOPs (ANS, PMP, SIO, SEP) start their handshakes. Verdict: (b2, below).
- r5 (volumes). tools/author_volumes.py authors xART (0x100), Preboot (0x10), Data (0x40),
  Baseband-Data (0x80), Update (0xC0), Hardware (0x140) — names/roles from the
  /filesystems/fstab mirror — into rootfs/volumes.overlay (46 blocks). Same checkpoint
  (xid 55) edited in place: 40 blocks allocated from chunk 0 (bitmap bits + chunk/CIB/device
  free counts 158657 → 158617), container omap leaf gains the 6 superblocks (oids
  0xc348…0xc356), nx fs_oid[] + next_oid updated in block 0 and the checkpoint copy.
  Volumes: plain inode numbering (no VOLGRP system-ino-space feature), incompat
  normalization-insensitive (as System), unencrypted. Data = System's /private/var directory
  skeleton (85 dirs + the symlink; staged_system_apps and MobileAsset kept as empty dirs,
  files not copied) + wireless/baseband_data, MobileSoftwareUpdate, hardware.
  Host check (own reader, independent of the writer's code paths): every object checksum
  valid, each superblock resolves through the container omap, each fs tree walks fully in
  key order, free counts consistent. No kernel verdict yet.
- r4 verdict (b2, from snap-b1-500m): MET. No roll-call panic; "RTBuddy(SMC/PMP/ANS2/SIO):
  Resuming", "AppleSEPManager::start: registered", "AppleANS2NVMeController::start: Found the
  ANS2Endpoint1", ApplePMP started, AppleSmartIO start. New: "RTBuddy(SMC): WARNING: ping
  timeout" (repeating).
- r6: SMC EP0 traffic (tools/probe_iop.cjs) shows unanswered type-3 management messages
  (0x0030_6d6c_0000_0000, 0x0030_b568_0000_0001, …). Hypothesis: RTKit ping; the IOP answers
  type 4 with the payload echoed. Predicted: ping warnings stop. Verdict: MET — every type-3 now
  has its type-4 pair in the trace (4 pings by 800M, all acked).
- r7: SMC app endpoint: after INIT the AP issues key commands (0x13 GET_KEY_INFO CLKH, WKTP,
  RGEN, LGPE, battery B0*/CH*/BM*; 0x10 READ aDC#, MBSW; 0x11 WRITE NTAP, D1DR) and waits.
  The model holds no SMC keys; it now answers every key command with SMC result 0x84
  (key not found), command ID echoed. Predicted: AppleSMC proceeds past its key probe.
  Verdict: MET — the key walk runs to completion; drivers that need a key say so
  ("AppleSMCHighVoltageCharger::probe: failed (84)") and continue. A keyed SMC model
  (battery/thermal keys) is a later frontier if a consumer turns out to need real values.
- r5 kernel exam (b3, overlay loaded): no panic; boot reaches
  `Waiting on <dict>…IOMedia…UUID 13DA1632-A062-41AC-899D-0004762289A1…` → "Still waiting for
  root device". The UUID is the System volume's own (vol_uuid read from the image), so the
  matcher is right; the NVMe controller simply never ran: zero NVMe commands, zero disk reads
  after 1.0B. One register polled 960× in 10M instructions: NVMe window +0x1300 → 0.
- r8: +0x1300 is the ANS BOOT_STATUS already solved at H-ANSBOOT (0xde71ce55). The SEP-era pack
  copy carried no nvmeModel.resets (its separate nvme-model/nvme.js, never pushed, presumably
  held the value). Restored as pack data in all 3 copies (packcheck green). Predicted: the
  controller proceeds to "Obtained 7 namespaces", issues admin commands, then reads block 0 of
  ns1 and the APFS container probes. Verdict: (b4).
- r8 verdict (b5): MET once a harness bug was fixed — makeNvme.restore() cleared the register
  file without re-seeding the pack resets (b4 resumed from a pre-init snapshot and read 0
  again); restore now re-seeds resets and the queue state. b5: "Obtained 7 namespaces from
  DT", "ANS2 NVMe interrupt index - 0x4", "Successfully initialized NVMe CoastGuard".
- Asset note: DeviceTree.n104ap.im4p's payload is LZFSE-compressed; the first extraction
  wrote the compressed bytes. Re-extracted decompressed: 220,328 B.

### r9 — AES command FIFO + FLAG completion
Hypothesis: "cannot find IOAESAccelerator" happens because the AppleS8000AES self-test sleeps on an async completion that never arrives. The IRQ handler at …91e0118 takes the bit-5 path, reads the completion code from +0x30 and compares it with [obj+340]. Model: parse the FIFO words at +0x200 (lengths KEY1/IV5/DATA4/STORE_IV2/FLAG1); a FLAG with bit27 queues its low byte at +0x30 and sets IntStatus bit 5.
Predicted: no IOAESAccelerator panic; the boot moves on.
Verdict (b6): MET. The boot got past the AES self-test and the AES accelerator start, through ACM, SSE, PPM and AppleSEPKeyStore. New panic: "AppleS8000AESAccelerator::Powering Down AES Block while Commands still in FIFO" (…91e2700). It comes from `tbz [regs+0x24], #1` at …91e1de8.

### r10 — AES FIFO status register
Hypothesis: +0x24 is FIFO status. The driver reads bits 15:8 (fill level, polled <127), 15:11/15:12 (sub-levels) and bit 1 (empty, required before power-down). Commands execute synchronously in the model, so the register reads 0x2.
Predicted: no "Commands still in FIFO" panic.
Verdict r10 (b7, resumed from b1-500m; the first b7 resumed from a post-panic snapshot and was void): MET. There is no FIFO panic, and NVMe init completes (7 namespaces, NAND Ready). New stop: "Still waiting for root device" on IOMedia UUID 13DA1632-…. The NVMe log shows only 4 I/O reads on ns1: LBA 0 ×3, then LBA 1. Nothing follows.

### r11 — GPT on namespace 1
Hypothesis: on device, disk0 (ns1) carries a GUID partition table whose partition 1 (disk0s1) is the APFS container. The volumes are disk0s1sN. The LBA0/LBA1 reads are the partition-scheme probes (MBR, then GPT header). The model serves the bare container with no GPT, so no partition media is published, the APFS container scheme never matches, and the volume UUID never appears. Fix (environment, disk layout only): synthesize a protective MBR, a GPT header and entries at LBA 0–5. Partition 1 has APFS type 7C3457EF-0000-11AA-AA11-00306543ECAC and starts at LBA 6 with the image. A backup GPT sits at the end. Invented but consistent disk and partition GUIDs. The image and overlay stay container-relative.
Predicted: reads of LBA 2+ (entries), then LBA 6 (NXSB), then the checkpoint area (6+0x3a69…) and omap/volume reads. An APFS container gets published, then a root mount or the next stop.
Verdict r11 (b8): MET. The kernel found the GPT: "Got boot device = …/IOGUIDPartitionScheme/Container", "BSD root: disk0s1s1". apfs mountroot: checkpoint xid 55, mounted volume AzulSecuritySky18H17.N104N841OS (UUID 13DA1632-…), and launchd ran (initproc). New stop: NVMe assert "PRPEntryCount <= fPRPSize/8+1" (AppleNVMeRequest.cpp:779), then "disk0s1: resource shortage" on the 4 MB dyld shared cache read. initproc exits: "dyld cache load error: code signature registration for shared cache failed" / libSystem not loaded.

### r12 — NVMe MDTS
Diagnosis (bp at …947b904 via tools/snap_before.cjs + bp_mem.cjs): request length [req+208] = 0x40000 (64 pages), fPRPSize [req+424] = 0x100 = 8<<MDTS (MDTS=5 → 32 entries + 1). The block layer issues 256 KiB requests, independent of MDTS, while the PRP buffer is sized from MDTS. Hypothesis: the model's MDTS 5 is smaller than the real controller's. MDTS 8 (1 MiB, 2 KiB PRP buffer, one page) covers it.
Predicted: no PRPEntryCount assert, the shared cache read succeeds, and the boot moves past dyld in launchd.
Verdict r12 (b9): MET. No PRPEntryCount assert, and the dyld shared cache loads ("dyld: setting comm page"). New stop: initproc exits with reason namespace 2 (signal), subcode 4 = SIGILL.

### r13 — stale code fetched in launchd (JIT coherency)
Diagnosis (emu.undefLog + tools/probe_fault_page.cjs, deterministic in JIT mode from b1-500m): EL0 undefined instruction at VA 0x18e504000 (shared-cache text, file offset 0xa8000), insn 0x6562206f (ASCII "o be"). At the moment of the fault the page-table walk gives PA 0x80d2e8000, and that PA already holds the correct code (0x540004c0, matching the cache file). So the CPU executed stale bytes: the JIT block carries its words pre-fetched (`c.x(w)`), compiled when the page held old data.
Hypothesis r13: writePhys skipped invalidation because the per-array `.jit` flag was missing. Change: invalidate on `jitPages.has(pa>>12)`.
Verdict (b10): NOT MET. Same SIGILL. Next lead: `jitVa` hits are keyed by VA only (`hit.va === pc`) with no PA check. If the VA is remapped to a new PA without a TLBI that clears jitVa (an invalid→valid map needs no TLBI on ARM), the old block keeps running. Fix to try: store the PA in the jitVa entry and re-translate (or compare the TLB PA) before using a hit. Quick check: rerun b10 with JIT=0 past 1.03 G; if launchd survives, the bug is JIT-only.

### r14 — JIT VA cache PA check: NOT the cause
Change: re-translate on each jitVa hit and compare PA. Verdict (b11): same SIGILL. Reverted (it cost speed).

### r15 — JIT blocks ran into the physically-next page
Decisive test (tools/run_until.cjs from snap-prelaunchd, ~890M): with JIT=0, launchd does NOT fault; it runs to fsck. So the bug is JIT-only. Root cause: in jitCompile, the loop guard `(pa & 0xFFF) <= 4092` passes again when pa wraps to offset 0 of the next page. A block starting near a page end kept compiling words from the PA-contiguous page, which is not the page its VA maps to (fault VA = exact page start 0x18e504000). Fix: stop the block when pa reaches a page boundary (n > 0).
Verdict: MET. With the JIT on, launchd runs past the shared cache with no SIGILL. JIT differential test: 0 mismatches.

### r16 — fsck: authored omap nodes
fsck_apfs: "btn: invalid btn_table_space (0, 64), given btn_flags (0x7)". Apple sizes a fixed-kv node's TOC to the node's capacity rounded up to 8 entries (orig container omap root: 448 = 112×4; sysvol omap index root: 576). Fix in tools/author_volumes.py (fixed_cap / fixed_toc). Verdict: MET (object map check passes).

### r17 — fsck: volume superblocks; mount-phase-1: Preboot
fsck: "apfs_next_doc_id (0) should not be less than MIN_DOC_ID (3)". Set it to 3. Verdict: MET. fsck reports "QUICKCHECK ONLY; FILESYSTEM CLEAN", and xART (disk0s1s2) and Preboot (disk0s1s3) mount.
Next: mount-phase-1 exit(66), "failed to mount /private/preboot/<BMH>/usr/standalone/firmware". Authored <BMH>/usr/standalone/firmware and <BMH>/System/Library/Caches in Preboot, with BMH = pack deviceTree.bootManifestHashHex, the hash the fake iBoot publishes.
Also noted: kernel warning "fs_alloc_count mismatch … 6 != 11" for authored volumes (total_blocks_alloced too low); RTC is unset (fsck sees current time ≈ 207 s).
Iteration speed: snap-prelaunchd.gz (≈890M, taken just before the NVMe "NAND Ready" line) + tools/run_until.cjs (RELOAD_OVERLAY, SAVE_EVERY) cut one launchd iteration from a full replay to about 5 min.

### r18 — ID_AA64ISAR0_EL1 (speed)
Observation: after mount-phase-1 the boot is not crashing but crawling (1.5–2.2 M/s, JIT coverage 99.9%, average block 4.2 insns). The hottest kernel PCs (…832d694/…832d794) are corecrypto's NEON software SHA-256 (rev32 + vector adds): code-signing page hashes for every page paged in. ISAR0 was unmodelled and read 0, so the kernel and userspace see no AES/SHA/atomics and use the software paths, even though this core implements AESE/AESD/AESMC/AESIMC/PMULL, SHA1*/SHA256H/H2/SU0/SU1 and LSE atomics.
Hypothesis: advertise exactly those (ISAR0 = 0x201120; CRC32 left 0, not implemented). corecrypto then takes the hardware-instruction paths, with many fewer instructions per hashed page.
Predicted: a fresh boot reaches the same milestones (fsck clean, xART/Preboot mounted) at a lower icount and higher effective speed, with no new undefined instructions.
Verdict r18 (b12, fresh boot): no regressions. Same milestones (fsck clean, xART + Preboot mounted, no undefined instructions). Effective speed unchanged at ~1.7 M/s; the SHA-path effect is not yet measured, so speed is INCONCLUSIVE.

### State at end of session (2026-12-08)
No crash. After Preboot mounts (≈1.75 G) the UART is silent through 3.15 G. Sampling (tools/hotpc.cjs, snap-b12-3000m): 0/3000 samples in EL0, and the hot functions are scheduler and context-switch code (…81c1a60 thread-state PAC sign/switch, …7acc648 with a CNTVCT timestamp on switch, …7ac7bec). The kernel is cycling between waiting threads. Leading hypothesis (not yet proven): mount-phase-2 waits on the Data volume (disk0s1s4), which needs the keybag (MKB_INIT → SEP). SEP mailbox traffic in that window is ~1 message (tools/probe_ioplog.cjs). Next: identify the blocked launchd boot task, then answer the SEP per HANDOFF-V3 Part A.
Fast iteration: snap-b12-*.gz (fresh boot with ISAR0, current overlay) every 500M; tools/run_until.cjs with SAVE_EVERY for finer resume points.
