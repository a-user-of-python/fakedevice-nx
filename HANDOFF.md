# this is old and might be outdated

# HANDOFF — Krnl11* (FakeDevice) XNU boot grind

**Prompt for Claude, written 2026-12-01 ~14:50 ET.** You are picking up a
long-running project cold. Everything you need is in this file plus the
durable log. Read this whole file first, then read the log named below
before touching any code.

---

## 1. What this project is

**Krnl11\*** (the user's name, 2026-11-29; formerly "FakeDevice") runs the
**full, unmodified XNU kernel from iOS 14.8 (build 18H17, iPhone 11 /
iPhone12,1 / t8030 / A13)** inside a fake device: a hand-written ARM64
interpreter plus emulated iPhone hardware. The kernel's own machine code
executes as-is — it is NOT recompiled, converted, or reimplemented.

- JS core is canonical: `~/workspace/xnu-browser/build/emu.js` (the CPU /
  MMIO emulator) and `~/workspace/xnu-browser/build/boot.js` (the fake
  boot chain: BootROM → LLB → iBoot roles are faked host-side).
- A native Swift port exists for the eventual iPad app
  (`~/workspace/fakedevice-native/`), but it syncs LATER (see §8). Do not
  work on it during the boot grind.
- End goal, in order: (1) full kernel boot — the v1.3 gate; (2) rootfs
  mounts; (3) userspace; (4) SpringBoard on screen (the user's milestone).
  Roadmap: `~/workspace/xnu-browser/ROADMAP.md` (Stages 0–7).

## 2. Sources of truth — read before every session

- **`~/workspace/xnu-browser/build/STAGE5-LOG.md`** — THE durable record.
  Every frontier is logged there. Read it first; log every frontier you
  close (or fail) there. If this file and the log ever disagree, the log
  wins.
- `~/workspace/xnu-browser/build/translator-pack-iphone11.json` +
  `PACK.md` — the machine definition as DATA (t8030 memory map, DRAM,
  load bases, UART/MMIO, CPU topology, boot_args template, ADT). Machine
  constants live in the pack, never hardcoded in the emulator. The pack
  exists in two mirrored copies — keep both in sync; `packcheck` guards
  this.
- `~/workspace/xnu-browser/build/devicetree-n104ap.bin` — the real N104AP
  device tree the ADT is mirrored from.
- Lane reports (finished, read-only reference): rootfs prep in
  `~/workspace/xnu-browser/rootfs/ROOTFS-PREP.md`; SEP prep in
  `~/workspace/xnu-browser/sep/SEP-PREP.md`; F42 static analysis in
  `~/workspace/xnu-browser/build/F42-ANALYSIS.md`; driver references in
  `~/workspace/xnu-browser/build/DRIVERS-RESEARCH.md`.

## 3. The kernel binary — facts

- Path: `~/workspace/xnu-browser/kernelcache/kernelcache.raw`
- iOS 14.8 (18H17), iPhone12,1. Decompressed raw Mach-O:
  **46,748,272 bytes, SHA-256
  `2bf684f41f79bd309e70398b6116eb2054e217892daa52e919bdfd7634e4f246`**.
- virtBase `0xFFFFFFF007004000`; DRAM base `0x800000000`, 4 GiB;
  LC_UNIXTHREAD entry `0xFFFFFFF0081BC4E8`.
- boot_args: rev 2, struct size 1152, **commandLine at offset 108**
  (it was wrongly 112 for most of the project — frontier 40 fix).
  Default cmdline: `"-v debug=0xa serial=3"`. deviceTreeP is written as
  a phystokv VA.
- UART base `0x235200000`. Serial **TX is proven** (since F40); serial
  **RX is still UNPROVEN** — first proof opportunity is an interactive
  surface after boot.
- Disassembly: `/usr/lib/llvm-18/bin/llvm-mc --disassemble
  --triple=aarch64`. GNU objdump has NO aarch64 support here.
- **The kernel binary must NEVER be pushed to GitHub or hosted anywhere.**
  Apple's binary travels Apple → device only. Same for the rootfs image.

## 4. Hard rules (the user's, do not bend)

1. **Never patch or fake kernel state.** Fix only the environment: boot
   data, ADT contents, MMIO models, emulator instruction semantics.
   Results must be the kernel's real behavior. (One narrow relaxation,
   the user 2026-11-30: minimal boot-time policy patches — AMFI/debug,
   Inferno/KPF style — are authorized ONLY when genuinely needed for
   userspace bring-up, and every patch must be logged. **None have been
   used so far.** Wholesale changes and faked behavior remain forbidden.)
2. **Never put the user's name in anything public** — repos, docs, commits.
   The author identity is "user". Scan before every push, workflow files
   included.
3. **No fake results.** True data, true scale. Host/CI numbers are
   labelled as such; only device evidence is a verdict.
4. **Diagnose first.** One hypothesis per change, with the predicted
   observable signature logged in STAGE5-LOG.md BEFORE the run. An
   instruction counter climbing is NOT progress — sample the PC and
   prove what the CPU is actually doing. Do NOT single-step the lockdown
   window (it perturbs interrupt delivery).
5. **Gates:** during a fix loop run only the suites covering what
   changed. Run the FULL gate suite ONCE per milestone, on the final
   state. Full-suite counts at the F46 close (the last full pass):
   test_emu PASS, simd 30/30, single 31/31, keytest OK, adtcheck
   consistent, packcheck 19/19.
6. **Usage cycle (this grind only):** check `subscription-status status`
   at every frontier change and at least every ~20 minutes. The moment
   free weekly usage hits **95%**, checkpoint into STAGE5-LOG.md, set
   `GRIND=paused` in `~/hooks/state/fakedevice-usage-cycle.env`, and
   stop. The cycle ends only when (1) the full kernel boot is achieved
   AND (2) work has progressed into the drivers phase.
7. the user reads terse. Report exact status — instruction count, stop
   point, UART byte count — over narrative. Never invent an ETA. Own a
   miss plainly, in the same turn it lands.

## 5. Where the boot stands — frontier 48 checkpoint (2026-12-01 ~01:36 ET)

- Frontiers 1–48 are closed. The boot runs **800M instructions, 0
  exceptions**, full gate suite green on the final state.
- **The serial console is alive**: 2,633 bytes of real boot log (AUC,
  ACM, AppleARMBootPerf, CoreAnalyticsHub lines).
- The kernel finishes its initialization, then **blocks**. Frontier 47
  proved by measurement that the "Still waiting for root device"
  function is NEVER entered in an 820M boot — the boot thread blocks
  upstream of it, in the generic service wait under bsd_init /
  vfs_mountroot, because **no storage service ever publishes**.
- **The full-boot (v1.3) gate is deliberately NOT declared.** A quiet
  kernel is a hypothesis, not a milestone.
- Frontier 48 answered the storage question on four legs of evidence:
  **there is no ANS firmware artifact anywhere** — not in the IPSW
  inventory (136 entries; every other IOP's firmware is present and
  named), not in the BuildManifest (74 images; "ANS"/"NVMe" occur zero
  times), not embedded in the kernelcache (full Mach-O census), not in
  the rootfs (full-image scan; only userland AppleNVMe.framework hits).
  On real hardware the boot chain owns it: the iop-ans-nub's
  region-base/size slots are zeros that iBoot fills, RTBuddy consumes a
  handed-to-it firmware REGION (it never fetches a file), and iBoot
  leaves the ANS2 storage processor already running. Asahi's work
  corroborates.
- **ARCHITECTURE DECISION (F48): the emulator must BE the IOP.** No
  extraction, personalization, or signed artifact is needed: the fake
  boot chain fills the nub's region slots with emulator DRAM, the
  ASCWrap model presents the IOP as already running, and the emulator
  implements the RTKit handshake + ANS2 endpoint + NVMe queues behind
  the mailbox. (Contrast: SEP firmware IS a standalone personalized
  artifact because the SEP is a trust root — that story is §8, do not
  generalize the ANS result to it.)
- Working hypothesis **H48**: the stall is RTBuddy's firmware-region
  gate — region slots 0/0 → ANS2 service never publishes → no block
  device → bsd_init blocks in the generic wait upstream of the
  root-wait. Consistent with every F47–F48 observation.
- Already done toward F49: the real `/arm-io/ans` subtree (ans node with
  `iop,ascwrap-v2`, role ANS2, 9 reg regions; `iop-ans-nub` RTBuddy
  child; `sart-ans` sibling) is mirrored verbatim into both pack copies
  (ADT is now 11,268 B, checks green). A trace (f159) showed **zero
  MMIO accesses to the ANS regions** — the driver has never probed,
  because the nub's region slots are still 0/0.

## 6. THE TASK — Frontier 49: RTBuddy / IOP bring-up

Spec is also recorded at the end of STAGE5-LOG.md. Three work items:

1. **Pack:** allocate a DRAM region for the IOP firmware handoff and
   fill the iop-ans-nub region-base/size slots with it — in BOTH pack
   copies, kept in sync (packcheck must stay 19/19).
2. **emu.js — ASCWrap model:** implement AppleASCWrapV2 over the 9 ans
   reg regions plus sart-ans: CPU-control and boot-status registers
   following mainline Linux `drivers/soc/apple/apple.c` (the RUN bit,
   the BOOT_STATUS OK value, doorbells, NVMMU TCB bases). Behavior
   references ONLY: qemu-t8030 / Inferno, and mainline
   apple-mailbox / apple-rtkit / apple-sart. The model presents the IOP
   as already running, the way iBoot leaves it.
3. **RTKit handshake + ANS2 endpoint:** implement the RTKit mailbox
   handshake so the kernel's RTBuddy completes IOP boot, then serve
   the ANS2 endpoint with NVMe queues backed by the prepared rootfs
   image: `~/workspace/xnu-browser/rootfs/rootfs-18H17.img`
   (8,483,792,384 B, SHA-256
   `293bbcc9250f69e8f52f59d7b28a26ea24a5e3ca7dddb54c0b5415c6e39d1a9f`),
   presented as ONE whole block device, 16,569,907 sectors,
   **read-only first**. Preparation details: `rootfs/ROOTFS-PREP.md`.
   The image is pristine — do not modify it; if a writable device is
   ever needed, work on a copy.

**Predicted signature (logged in advance — judge the run against it):**
first-ever MMIO accesses to the ANS regions, then UART output growing
past 2,633 bytes with RTBuddy / ANS2 lines. If the signature does not
appear, stop, re-diagnose from traces, and log the new hypothesis
before changing anything else. When F49 lands: targeted suites during
iteration, then ONE full gate-suite pass on the final state, then log
the frontier in STAGE5-LOG.md with instruction count, stop point, and
UART byte count.

## 7. Milestone definitions — do not declare early

- **Full kernel boot (the v1.3 gate):** the kernel finishes its own
  initialization with the serial console alive on screen, stopping only
  for want of a root filesystem / userspace. Not yet achieved.
- After storage: rootfs mount (Stage 2), SEP (Stage 3), userspace
  (Stage 4), SpringBoard (Stage 5, the user's milestone), an app (Stage 6),
  productize (Stage 7).

## 8. Later phases — context, not current work

- **SEP:** our firmware is extracted at
  `~/workspace/xnu-browser/sep/sep-firmware.n104.RELEASE.im4p`
  (SHA-256 `4479968999ca751939874cffe9d7a4dfcf382ecc8033878110b3e40227b59425`;
  payload is KBAG-encrypted). the user says the 18H17 SEP keys are published
  online and he will hand them over — verify them against the IPSW's
  actual SEP firmware before trusting (procedure in SEP-PREP.md). SEP
  ROM source is DECIDED: the AppleSEPROM-Cebu-B1 dump from the same
  place Inferno got it. Not yet acquired; staged for the SEP phase.
- **Swift sync (for v1.3, after full boot):** the Swift core is in sync
  with JS only through frontier 34; the delta checklist is
  `~/workspace/fakedevice-native/SYNC-DELTA.md` (includes two traps:
  the new pack JSON hard-fails TranslatorPack.load until two Swift
  structs are updated, and the app's pack-download source serves a
  stale pre-F35 snapshot).
- **Rename (folds into the v1.3 pass):** repo `fakedevice` → `krnl11`,
  Pages URL likewise, bundle id `com.user.fakedevice` →
  `com.user.krnl11`, and the app's pack-download URL — all in one pass
  so nothing leans on GitHub redirects.
- **Version direction:** finish iOS 14.8 first, then step up through
  newer iPhone 11 kernels. Leaked iOS 9-era iBoot source is a
  structural reference only, never 14.8 ground truth.

## 9. Ops state at the moment of this handoff — READ CAREFULLY

- The grind is **STOPPED by the user's direct order** (2026-12-01 ~14:48
  ET), minutes after he had it started early. The interrupted agent
  made **no changes**: emu.js, boot.js, and STAGE5-LOG.md are untouched
  since the frontier-48 checkpoint.
- `~/hooks/state/fakedevice-usage-cycle.env` reads `GRIND=paused`.
- The weekly restart cron (`fakedevice-weekly-restart`, Tuesdays
  15:00 ET) is **DISABLED** at the user's order so it cannot auto-restart
  the grind.
- **Do not restart the grind, re-enable the cron, or spawn grind agents
  without the user's explicit fresh go-ahead.** When he gives it, resume at
  Frontier 49 (§6) under the rules in §4.

---

*End of handoff. Your first moves when the user says go: re-read
STAGE5-LOG.md end to end, verify the kernel hash and gate-suite counts
above, then start Frontier 49 item 1 (the pack region slots).*
