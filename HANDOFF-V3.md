# HANDOFF V3 — Krnl11*: usable shell → iPad shell app → experimental test UI

**Prompt for a fresh agent session, written 2026-12-07.** You are picking
up a long-running project cold. Everything you need is in this file plus
the durable log. Read this whole file first, then read the log named in
§2 before touching any code. This file supersedes HANDOFF.md and
HANDOFF-V2.md (both kept in the repo for history; where they disagree
with V3, V3 wins; where V3 and the log disagree, the log wins).

Your mission, in order — do not reorder, do not skip ahead:

- **Part A — finish the SEP session bring-up** so launchd completes
  initialization (§6).
- **Part B — deliver a usable shell** on the fake device, proven by a
  real command transcript (§7).
- **Part C — ship the iPad app** that runs the emulator natively and
  presents that shell (§8).
- **Part D — build the experimental UI for testing only** (§9).

---

## 1. What this project is

**Krnl11\*** (the user's coinage, 2026-11-29; formerly "FakeDevice")
runs the **full, unmodified XNU kernel from iOS 14.8 (build 18H17,
iPhone 11 / iPhone12,1 / t8030 / A13)** inside a fake device: a
hand-written ARM64 interpreter plus emulated iPhone hardware. The
kernel's own machine code executes as-is — it is NOT recompiled,
converted, reimplemented, or patched (see the hard rules, §4).

- The JS core is canonical: `~/workspace/xnu-browser/build/emu.js`
  (CPU/MMU/MMIO emulator) and `~/workspace/xnu-browser/build/boot.js`
  (fake boot chain; the BootROM → LLB → iBoot roles are modeled
  host-side). Device models live in `build/devices.js`; the machine
  definition is DATA in the translator pack (§2).
- A native Swift port exists for the iPad app
  (`~/workspace/fakedevice-native/`). It syncs in Part C — do not work
  on it during Parts A/B except to keep notes of core changes it will
  need.
- Deliverables are the **website** (the stage page, §9) and the
  **iPad app** (§8). Mac builds were scrapped; do not revive them.
- Roadmap: `~/workspace/xnu-browser/ROADMAP.md` (Stages 0–7). Parts
  A/B complete Stage 4's first milestone; Part C is Stage 6; the
  SpringBoard stage (Stage 5) is explicitly NOT part of this handoff's
  mission — it comes after a usable shell exists, on the user's fresh
  instruction.

## 2. Sources of truth — read before every session

- **`~/workspace/xnu-browser/build/STAGE5-LOG.md`** — THE durable
  record (~7,900 lines). Every frontier, hypothesis, verdict, and
  proof is logged there. Read it first; log every frontier you close
  (or fail) there, in the established format: hypothesis + predicted
  signature BEFORE the run, verdict after, citing artifact files.
- `~/workspace/xnu-browser/build/translator-pack-iphone11.json` +
  `PACK.md` — the machine definition as DATA (t8030 memory map, DRAM,
  load bases, UART/MMIO, CPU topology, boot_args template, ADT,
  device-model parameters). Machine constants live in the pack, never
  hardcoded in the emulator. The pack exists in THREE copies (build/,
  site/, and the app staging copy) — keep all in sync; `packcheck`
  guards this and must pass before any boot you draw conclusions from.
- `~/workspace/xnu-browser/build/devicetree-n104ap.bin` — the real
  N104AP device tree the ADT is mirrored from. Mirror nodes VERBATIM
  (the mkmirror tool); never hand-invent ADT properties.
- Lane reports (finished, read-only reference):
  `~/workspace/xnu-browser/rootfs/ROOTFS-PREP.md` (rootfs),
  `~/workspace/xnu-browser/sep/SEP-PREP.md` (SEP),
  `~/workspace/xnu-browser/build/USERSPACE-TRIAGE.md` (the 412-daemon
  census: 22 must-run / 201 likely / 51 needs-model / 138 exception;
  8 hard SEP-gated, incl. keybagd),
  `~/workspace/xnu-browser/build/DRIVERS-RESEARCH.md` (real-hardware
  driver references), `~/workspace/xnu-browser/build/F42-ANALYSIS.md`.
- This file, HANDOFF-V3.md (repo root + `build/`). The goal file
  `~/workspace/goals/fakedevice-xnu-in-a-browser-tab/GOAL.md` (or its
  successor slug) carries the standing summary on the assistant's side.

## 3. Assets — facts, hashes, handling

All assets are LOCAL ONLY. **The kernel binary, the rootfs image, and
the SEP artifacts must NEVER be pushed to GitHub or hosted anywhere.**
Apple's binaries travel Apple → device only.

- Kernelcache: `~/workspace/xnu-browser/kernelcache/kernelcache.raw`
  — iOS 14.8 (18H17), iPhone12,1, decompressed raw Mach-O:
  **46,748,272 bytes, SHA-256
  `2bf684f41f79bd309e70398b6116eb2054e217892daa52e919bdfd7634e4f246`**.
  virtBase `0xFFFFFFF007004000`; DRAM base `0x800000000`, 4 GiB;
  LC_UNIXTHREAD entry `0xFFFFFFF0081BC4E8`. boot_args rev 2, struct
  size 1152, **commandLine at offset 108**. Default cmdline
  `"-v debug=0xa serial=3"`. UART base `0x235200000`; serial TX and
  RX are both proven.
- Rootfs: `~/workspace/xnu-browser/rootfs/rootfs-18H17.img` —
  8,483,792,384 B, SHA-256
  `293bbcc9250f69e8f52f59d7b28a26ea26ea24a5e3ca7dddb54c0b5415c6e39d1a9f`.
  Contains ONLY the System APFS volume (restore creates the others;
  the missing volumes are authored into the COW overlay, §5). The
  image is pristine — NEVER open it writable; all writes go through
  the emulator's copy-on-write overlay. Re-verify the SHA after any
  boot series you report on.
- SEP firmware (decrypted locally):
  `~/workspace/xnu-browser/sep/sep-firmware.n104.decrypted.bin` —
  8,159,232 B, SHA-256
  `c082869f6b50e0145999098cab6abafee8a138e715abb0d14564a468770e9baf`.
  The published 18H17 SEP keys were VERIFIED 2026-12-05 by decrypting
  this firmware to genuine sepOS.
- SEP ROM: `~/workspace/xnu-browser/sep/AppleSEPROM-Cebu-B1.bin` —
  86,016 B, SHA-256
  `e3b11f624e3382a203c1f781b889b407554668936c86b0e2d41d229976317a1b`.
- TrustCache component: `~/workspace/xnu-browser/trustcache-18H17.im4p`
  (52,142-B payload, 2,369 CDHashes) — the stock cache is injected
  into DRAM by the boot harness; Part B adds our own module beside it.
- Disassembly: `/usr/lib/llvm-18/bin/llvm-mc --disassemble
  --triple=aarch64`. GNU objdump has NO aarch64 support here.

## 4. Hard rules (the user's, do not bend)

1. **Never patch or fake kernel state.** Fix only the environment:
   boot data, ADT contents, MMIO models, emulator instruction
   semantics. Results must be the kernel's real behavior. One narrow
   relaxation (user, 2026-11-30): minimal boot-time policy patches —
   AMFI/debug, Inferno/KPF style — ONLY when genuinely needed for
   userspace bring-up, each one logged. **None have been used so
   far; keep it that way if at all possible.** Wholesale changes and
   faked behavior are forbidden. This applies with full force to the
   SEP model (Part A): model the chip's BEHAVIOR faithfully and
   consistently (a keybag created in one boot must open in the next;
   state must be real state) — never a magic "always yes," and never
   a planted keybag or a patched launchd.
2. **Never put the user's real name in anything public** — repos,
   docs, file contents, commits. Commits are stamped with the user's
   GitHub account identity (`a-user-of-python
   <sokeefe0609@gmail.com>`) so the account shows under Contributors;
   the name itself never appears. Scan (tree + the file you are about
   to push) before EVERY push.
3. **No fake results, no announced-from-a-report milestones.** A
   milestone is real only when the artifacts prove it: the boot's own
   log lines, write counts in the overlay, a second boot adopting the
   first boot's state, the image fingerprint unchanged, gate suites
   actually run. (A false "mission complete" was announced 2026-12-05
   from a session report and retracted the same day. Do not repeat
   it.) Host/CI numbers are labelled as such; the user's device
   evidence is the final verdict for anything that runs on it.
4. **Diagnose first.** One hypothesis per change, predicted observable
   signature logged in STAGE5-LOG.md BEFORE the run. An instruction
   counter climbing is NOT progress — sample the PC, read the queues,
   prove what the CPU is actually doing. Do not single-step windows
   where it perturbs interrupt delivery.
5. **Gates:** during a fix loop run only the suites covering what
   changed; run the FULL gate suite ONCE per milestone on the final
   state (test_emu, simd, single, keytest, adtcheck, packcheck,
   test_jit — the f561 close had all green incl. test_jit 55,715
   cases / 0 mismatches). State in your report which suites ran.
6. **Real tools only in the shell** (user, 2026-12-06): the
   acceptance transcript must show REAL external binaries running
   against the real filesystem (the stock `/bin/df`, `/bin/ps`,
   `/usr/bin/vm_stat`, `/sbin/mount`, plus the Procursus set) with
   real output and real exit codes. No hand-written replacement
   commands. If a tool cannot run, report exactly which and why.
7. **Reporting:** the user reads terse. Lead with done/not-done and
   the artifact that proves it. Short, itemized status (a handful of
   concrete lines) beats narrative. Never invent an ETA. Own a miss
   plainly in the same turn it lands. His latest evidence outranks
   any theory.
8. **Usage cycle (the grind only):** work is currently STOPPED at the
   user's order (this handoff is the resume prompt). Do not start
   boots, sessions, or the weekly-restart cron without the user's
   fresh go-ahead. When he gives it: restart at weekly reset, stop
   and checkpoint at 95% (`~/hooks/state/fakedevice-usage-cycle.env`).

## 5. Where the project stands — proven state (2026-12-07)

Everything below is artifact-backed in STAGE5-LOG.md; frontier
numbers (fNNN) are log entries.

**Kernel boot: DONE.** The kernel finishes its own initialization
and hands over to launchd (true since the v1.3 gate, 2026-12-01;
root mount since f447).

**Storage: DONE.** The emulator IS the storage IOP (no ANS firmware
artifact exists — proven by exhaustion at F48): the ASCWrap model
presents the ANS2 processor as iBoot leaves it, serves RTKit + the
NVMe queues behind the mailbox, byte-verified reads, COW overlay
writes, JIT v1 real (1.43×, byte-identical).

**Mount + write mission: COMPLETE (closed f561, 2026-12-06).**
- f447: root filesystem mounts and reads.
- f559: a boot mounted the authored Preboot + Data volumes RW and
  issued **11 NVMe writes / 136 overlay sectors itself**.
- f560: a second boot adopted checkpoint **xid 59** created by the
  first boot's writes; fsck clean; it wrote again. Writes PERSIST.
- Pristine rootfs SHA re-verified after the series (§3).
- The missing APFS volumes (Preboot, Data, xART, Update, Hardware,
  Baseband-Data) were authored host-side into the overlay — the IPSW
  image holds only System. Authoring lessons are all in the log;
  the load-bearing ones: APFS object IDs 2 and 3 are PLAIN, all
  others private-tagged; drec keys sort by hash compared as a u32
  NUMBER; directory record order matters; every authored volume
  needs the private metadata directory.

**Mount-phase-2: COMPLETE (f566).** All **7 volumes mount**
(System, xART, Preboot, Data, Baseband-Data, Update, Hardware), the
FactoryData bind succeeds, pid 1 execs the real `/sbin/launchd`
from the System root, MSUEarlyBootTask runs, and **FIPSPOST_USER
passes all tests** (real userspace corecrypto executing). Two
refuted theories to not re-try: the baseband blocker was NOT the
media-key path (the "failed to migrate Media Keys" line is noise
present in every boot) — it was a missing two-level mountpoint
(`/private/var/wireless/baseband_data`) on Data; and NEVER rename a
volume's APSB role: role 0 flips root selection to Data (f564
panic), role 0x180 mangles the mount task's fstab list (f565).

**The current wall:** launchd stalls in **MKB_INIT** (MobileKeyBag
initialization). f567 proved to 4.34B instructions that there is NO
timeout and NO no-SEP fallback — the SEP is a hard dependency.
That is Part A.

**Shell staging: BUILT, host-verified, waiting on Part A.**
- `build/krnl11-sh/` — a real freestanding arm64 shell (67,040 B
  signed binary; raw syscalls; fork/exec, pipelines, redirection,
  tty line editing). Built-ins yield to real PATH binaries whenever
  one exists (rule 6).
- Seed chain f563 → f566 → f568 → **f569 (placement)**: shell at
  `/private/var/sh` on Data; launchd job
  `/System/Library/LaunchDaemons/com.krnl11.sh.plist` (stdio on
  /dev/console, RunAtLoad); record-verified in both volumes' trees.
- `build/f570_boot.cjs` — the proof harness: boots f569, injects
  the 2-module trust cache (stock cache byte-identical + our module
  carrying the shell's CDHash), waits for the `krnl11#` prompt,
  drives the acceptance set (§7).
- `build/procursus/` — the user's required default toolset,
  downloaded and audited: genuine iOS-14 (1700-pool) Procursus debs
  — coreutils 9.5, bash 5.2.21, dash, grep, sed, debianutils,
  OpenSSH 9.7p1 (server + client), and every library they link
  (libiosexec1, libintl8, libgmp10, libcrypt2, libncursesw6,
  libreadline8, libssl3, libpcre2-8, libedit0, libmd0, libpam2).
  Every binary: minos 14.0.0, real CodeDirectory, CDHashes computed
  (`build/procursus/inspect_macho.py`); linkage audit complete —
  every install name resolves inside the image's own dyld cache
  (verified by scanning its 2.24 GB extent) or the set itself.

**Networking assessment (honest, logged):** loopback exists.
External connectivity requires either a USB host-controller +
ECM/NCM device model (the only wired path the stock t8030 kernel
supports) or the Broadcom Wi-Fi stack (NOT realistic). No fake
interface may be presented as working. Part B sequences loopback
proof (sshd on localhost) before any external model.

**SEP phase (Part A's starting position):** see §6 — the device
exists, its manager registers; the block is named and the next step
is specified.

**Website:** live at https://a-user-of-python.github.io/fakedevice/
(served bytes verified == local build at launch; sources in
`~/workspace/xnu-browser/site/`). **Rename PENDING** (user,
2026-11-29): repo + Pages slug `fakedevice` → `krnl11`, bundle id
`com.user.fakedevice` → `com.user.krnl11`, the app's pack-download
URL — all in ONE pass so nothing leans on GitHub redirects. It
folds into Part C.

## 6. Part A — finish the SEP session bring-up

**Authorization (user, 2026-12-07):** build the SEP as a BEHAVIORAL
model first — mailbox-level answers keyed to the real ROM + decrypted
sepOS (§3), per the Inferno precedent (invented-but-consistent fused
keys; no public raw A13 UID/GID extraction exists — deep-research
report 2026-12-05, `~/workspace/research_notes/a13-sep-uid-gid-key-extraction-20261205-0617/report.md`).
A dedicated ROM-running SEP core may replace the model later behind
the same mailbox interface. The model joins the pattern of every
other device in this machine; what it may never do is fake RESULTS
(rule 1): its answers must be protocol-correct and state-consistent.

### What is implemented (pack + devices.js; zero kernel patches)

- Real ADT nodes mirrored verbatim from devicetree-n104ap.bin:
  `/arm-io/sep` (compatible `iop,t8030`/`iop,t8015`, reg arm-io
  offset 0x42400000 size 0x10000, interrupts [181,180,183,182] →
  mailbox IRQ = interrupts[2] = **183**, clock-gates 0x86) with child
  `iop-sep-nub` (children Lynx + xART), and `/arm-io/dart-sep` with
  child `mapper-sep` (the iommu-parent chain resolves).
- `pack.sepModel` = {node:'sep', mailboxIrq:183, a2iCtrl:33032,
  i2aCtrl:33036, appEps:[32..63]} on the stock `makeAscIop`
  transport (same code as ANS/SIO/PMP/SMC): mailbox regs +0x44
  CPU_CTRL, ctrl at 0x8108/0x810C, SEND 0x8800/0x8808, RECV
  0x8830/0x8838, EP0 RTKit management, full traffic log. The device
  queues the reset HELLO (type 1, min/max 11) like every IOP.
- `pack.iopRegions['iop-sep-nub']` shared region at
  0x820000000/0x800000; iBootAddedProps for iop-sep-nub
  (region-base/region-size, segment-ranges, segment-names
  `__TEXT;__DATA`, pre-loaded=1, running=1) cloned from the ANS
  pattern.
- `pack.iopModel.windowResets['dart-sep#0']` = the dart-sio values
  (reg0 0x0e000000 page-size shift + identity SID-remap table at
  0x80..0x8C). Without this the boot panics in AppleDART
  ("page size is incorrectly configured").

### Proven / refuted (boots f571–f577; artifacts f57N_boot.out,
### f57N-uart.log, snapshots snap-f573/f574-2000m.gz,
### snap-f575-opening.gz)

- f571: SEP node alone → data-protection waits 60 s for
  AppleSEPManager, times out, boot-task panic. (With NO SEP node,
  f566 printed "No SEP present" and skipped to the MKB stall.)
- f572: + dart-sep mirror → the SEP nub allocates (5 A7IOP nubs),
  the mailbox conversation begins; boot then panics in AppleDART on
  the un-reset dart-sep registers.
- f573: + dart windowResets → **AppleSEPManager starts, creates
  control endpoints, `_setPowerState: 0 -> 2`, REGISTERS;
  AppleCredentialManager matches it; "SEP memory IS coherent";
  data-protection takes the SEP path; xART + Preboot mount.** Then
  total quiescence.
- f574: announcing the full endpoint bitmap changed NOTHING —
  refuted as the trigger (and see f575: the EPMAP was never even
  sent in those boots).
- f575: the ENTIRE SEP traffic in every boot is exactly 7 register
  accesses — our reset HELLO; AP polls I2A_CTRL; reads + pops the
  HELLO; polls twice; sets the mailbox enable bit. **The AP never
  sends HELLO_REPLY**, so the stock EPMAP push (gated on it) never
  fired; the SEP side has been mute after HELLO in all boots. The
  SEP flow differs from ANS: the enable-bit write replaces
  HELLO_REPLY as the "I am listening" signal.
- f576: forcing EPMAP at the enable write → AP consumes it, then
  PANIC: `REQUIRE fail: _sep_state == SEP_ASLEEP @
  AppleSEPManager::_setPowerState:2197` — the SEP must read ASLEEP
  when the manager powers it on; **an EPMAP must never precede the
  manager's own power-on.** (epmapOnEnable reverted in all 3 pack
  copies, packcheck-verified; the sendEpmap() helper remains in
  devices.js, called only from the stock HELLO_REPLY branch.)
- f577: harness-injected fresh HELLO at ic 1,604,999,558 (AFTER the
  manager registered and power-cycled) → AP consumes it, sends
  NOTHING back across 225M further instructions. **"SEP speaks
  first after power-on" is REFUTED as the missing trigger.** HELLO
  consumption is just the core's attach-level drain.
- **Cross-IOP forensics (the conviction):** in the snap-f574
  written-register census, ANS/PMP/SIO all received CPU_CONTROL
  (0x44) writes and EP0 SENDs from the AP. **The SEP received ONLY
  the enable write.** At 2.0B the machine sits in a pure semaphore
  sleep (50M-ic restored probe: zero PMGR reads, zero SEP accesses;
  only SMC IRQ 273 events). **The AP's A7IOPV4 core never completes
  startProcessor for the SEP — no CPU release, no RTKit stack — so
  no AP↔SEP session can start regardless of what the SEP side
  sends. The keybag/MKB wall is BEHIND this block; no keybag
  protocol traffic has been exercised yet.**

### THE NEXT STEP (do this first; it is the only queued step)

Find what the core's startProcessor waits on for the SEP before CPU
release. Prime suspect: the nub's `function-wait_for_power_gate` —
PMGR fourcc 'Wait' on gate **0x86**; SEP is PMGR device-table index
**114**, field[2] = 0x0900001f; 'wait_for_power_gate' is referenced
from the manager's string cluster at 0xFFFFFFF0074DC3F0.

1. Decode the SEP PS-register address from the PMGR ps-regs/devices
   properties (or trace the 'Wait' call in AppleSEPManager/ApplePMGR
   code around that reference).
2. Set that PS register's reset value to ON in
   `pack.pmgrModel.resetValues` (the mechanism exists — 29 entries
   already) so the wait returns immediately. Pack-only change; all
   3 copies; packcheck green before the boot.
3. Re-run the standard boot (f566 seed lineage) as the exam.
   **Predicted signature:** the AP writes CPU_CONTROL (0x44) + an
   EP0 SEND to the SEP window, answers HELLO with HELLO_REPLY, and
   the stock EPMAP/discovery flow proceeds on its own.
4. Do NOT re-send EPMAP before `_setPowerState` (f576 panic) and do
   NOT re-try an unprompted HELLO (f577 refuted). If the signature
   does not appear, stop, re-diagnose from the written-register
   census + PC sampling, and log the new hypothesis before changing
   anything else.

### After startProcessor completes (expected sequence, not a script)

- The RTKit session establishes: HELLO/HELLO_REPLY, EPMAP, then the
  manager's discovery exchange (AppleSEPDiscovery) — capture it
  verbatim from the mailbox traffic log before answering anything.
- Endpoint services appear in the registry (the known set from the
  kernelcache __PRELINK_INFO personalities: artr, log, pair, hilo,
  xars, xarm, arts, debu, unit + the keystore path via
  AppleSEPKeyStore). Announce/model only what the AP actually asks
  for; log every request/response pair.
- The keybag conversation (AppleKeyStore → keybagd's other half):
  implement the SEP-side keybag service behaviorally from the real
  sepOS (decrypted, §3): keybag creation/load/unlock with REAL
  internal state — keys derived and stored by the model, wrapped
  with the model's consistent fused keys, persisted across boots
  exactly where sepOS persists them (xART). A keybag created in
  boot N MUST open in boot N+1 — that cross-boot test is part of
  the proof, not a nicety.
- **Part A acceptance:** a boot in which launchd passes MKB_INIT,
  MobileKeyBag reports the system keybag unlocked, launchd
  completes its initialization (daemon bring-up begins — the
  must-run set from USERSPACE-TRIAGE.md starts appearing in the
  UART log), and a second boot re-opens the same keybag. All from
  the boots' own logs. Then ONE full gate-suite pass on the final
  tree, logged.

## 7. Part B — the usable shell

Starts the moment Part A's acceptance holds. Almost everything is
already built (§5); this part is placement, proof, and hardening.

### B1. First shell (already staged — run it)

1. Boot the f569 seed under the f570 harness. Expected: launchd
   completes init, spawns the job, and the `krnl11#` prompt appears
   on /dev/console. The job lives in /System/Library/LaunchDaemons,
   so the shell runs as ROOT with the whole filesystem in reach —
   this shell is the device's full root access point, by design.
2. The acceptance transcript (the harness drives it; keep the full
   UART transcript as the artifact): REAL external binaries against
   the real filesystem — `/bin/df`, `/bin/ps`, `/usr/bin/vm_stat`,
   `/sbin/mount` — plus failing-command exit codes (a nonexistent
   path, a bad flag) and a `ps | cat` pipeline. Built-ins appear
   ONLY where no binary exists in the image (ls/cat/uname/pwd —
   the full /bin, /sbin, /usr/bin, /usr/sbin, /usr/libexec
   inventory is in the log), and the transcript labels built-in vs
   external honestly.
3. Persistence check: write a file in the shell, reboot, read it
   back. (Overlay persistence is proven for the boot's own writes;
   prove it for shell writes too.)
4. **Part B1 acceptance:** the transcript artifact shows every
   acceptance command's real output + exit code, and the file
   survives the reboot. Log it; do not paraphrase it into existence.

### B2. The default toolset (the user's jailbreak-set requirement)

Place the audited Procursus set (§5) onto the filesystem (Data
volume via a new seed in the f569 lineage; every binary's CDHash
into our trust-cache module — regenerate it with
`build/krnl11-sh/build_tc.py` extended to the set), then verify
EACH tool actually runs in the shell: coreutils (ls, cat, cp, mv,
rm, mkdir, echo, env, wc, head, tail, …), bash 5.2.21 (interactive
+ a script), dash as /bin/sh, grep, sed, debianutils. A tool that
fails gets a named reason in the log (missing dylib, syscall gap,
code-signing refusal) and a fix or an honest "cannot run, why"
entry — never a substitute implementation (rule 6).

### B3. SSH (the user's requirement: on by default)

- Place OpenSSH 9.7p1 (server + client, already audited) with a
  launchd job for sshd, host keys generated/persisted on Data,
  and one login account. First proof is over LOOPBACK from inside
  the shell (`ssh localhost`) — that is real sshd doing real
  crypto against the real keybag-unlocked filesystem.
- **Part B3 acceptance:** an ssh session transcript (loopback)
  showing authentication and a remote command's real output.

### B4. Networking (toggleable, honest)

- The user requires a Wi-Fi/Ethernet ON/OFF toggle in the device
  UI (the app, §8, and the test UI, §9). The toggle must bind to a
  REAL device model: with networking off, the device is absent;
  on, the stock kernel binds it.
- Path: USB host-controller + ECM/NCM device model feeding a
  user-mode NAT (the slirp-class approach already used for the
  guest network in the user's other emulator work). Broadcom Wi-Fi
  is out of scope (logged assessment, §5).
- Sequence: (1) model the controller + device until the kernel
  enumerates it; (2) DHCP/address via the NAT; (3) prove with a
  real outbound connection from the shell (e.g. ssh out, or a TCP
  connect to a host-side endpoint) captured in a transcript;
  (4) wire the UI toggle. **Part B4 acceptance:** the transcript +
  the toggle demonstrably removing/presenting the interface
  (`ifconfig` output in both states).

### B5. Shell hardening (after B1–B4, before Part C calls it done)

- Serial RX under interactive load (long pastes, Ctrl-C behavior,
  line editing), job control basics under bash, and a second
  launchd respawn cycle (kill the shell job; it comes back).
- **Usable-shell milestone (the user's bar):** B1–B4 acceptances
  all logged from artifacts, the toolset table complete (every
  tool: runs / cannot-run-with-reason), and one full gate pass.

## 8. Part C — the iPad app for the shell

The app already exists in skeleton (v1.2 delivered 2026-11-26;
v1.3's kernel-boot gate met 2026-12-01). This part makes it the
shell's home. Sources: `~/workspace/fakedevice-native/` (app +
SYNC-DELTA.md), repo `native/`.

### C1. Swift core sync

- The JS core is canonical. The Swift core was audited 2026-11-30
  as current only through frontier 34 — everything since (storage
  IOP, overlay writes, APFS volume authoring support, SEP device +
  mailbox model, PMGR reset values, the shell-era pack fields)
  must be ported. Work from `SYNC-DELTA.md`, updating it as you go;
  two known traps: the pack JSON hard-fails TranslatorPack.load
  until the Swift structs match the current pack, and the app's
  pack-download source has served a stale pre-F35 snapshot.
- Parity rule: for each ported frontier, the Swift core must
  reproduce the JS boot's UART output on the same seed up to the
  same instruction milestone. Keep a parity table in the log.
- The SEP behavioral model (Part A) ports as DATA + the mailbox
  behavior; the keybag state format must match the JS model's
  byte-for-byte (a keybag made in the web stage opens in the app).

### C2. First-open acquisition (settled design — do not redesign)

- On first open the app imports TWO things, separately: (1) the
  XNU kernelcache, (2) the iPhone 11 translator pack (t8030 memory
  map, DRAM, load bases, UART/MMIO, CPU topology, boot_args
  template, ADT).
- Acquisition is FULLY AUTONOMOUS: the app fetches the pack from
  the repo and extracts the kernel itself — range-requests only
  the ~16 MB kernelcache entry out of Apple's 14.8 IPSW, unwraps
  IM4P, LZFSE-decompresses, verifies size 46,748,272 + the §3
  SHA-256. Manual import is the fallback only. Apple's binary
  travels Apple → device directly; it is never hosted by us.

### C3. The shell surface (the product UI for this phase)

- A terminal surface bound to the emulated /dev/console: the boot
  log streams, then the `krnl11#` prompt is live; the user types
  real commands and gets real output. Hardware-keyboard support
  (the user's iPad has one) plus an on-screen keyboard that does
  not cover the prompt line.
- Design constraints (the user's, hard): high contrast, low
  clutter, minimal tiny text — with NATURAL proportions that
  respect the device text-size setting, never artificially
  inflated UI. The settled panel: iPad Air M3 11-inch, 1180×820 pt,
  DPR 2, native 2360×1640.
- Controls on the shell surface, minimal: boot/pause/reset, the
  networking toggle (B4), and a Files hand-off for the overlay
  image (import/export). Nothing else — the test surface is §9.
- Bundle id + rename pass (folds in here, §5): repo/Pages slug
  `krnl11`, bundle id `com.user.krnl11`, pack-download URL updated
  in the same pass.
- **Part C acceptance:** an unsigned IPA (`Krnl11* v<version>.ipa`,
  delivered as a chat attachment with the label ending in .ipa)
  that the user sideloads on the iPad; on the device: first-open
  acquisition completes, the machine boots to the shell prompt,
  and the user runs the B1 acceptance commands by hand. THE
  DEVICE VERDICT is the acceptance — a host/CI pass is not.

## 9. Part D — experimental UI (TESTING ONLY)

An experimental UI whose only job is to make the emulator and the
shell testable. It is explicitly **for testing only**: it is not
the product UI, it makes no product promises, and it must be
impossible to mistake for one (label it EXPERIMENTAL / TEST ONLY
on its face). Build it AFTER Parts A–B are proven (it can start
during C, reusing the same hooks).

### D1. Where it lives

- **Web stage panel** (primary): the stage page in
  `~/workspace/xnu-browser/site/` gains a test console beside the
  existing stage — the stage is already the website; keep the
  public face unchanged, the test console behind an explicit
  "Experimental test UI" entry point.
- **In-app debug screen**: the same surface inside the iPad app,
  behind a settings toggle that defaults OFF.

### D2. What it must expose

- Boot controls: boot / pause / resume / reset, seed picker (the
  f-seed lineage), instruction-cap setting, snapshot save/load
  (the snap-*.gz mechanism the grind already uses).
- Live UART console with input (this doubles as a second shell
  surface for testing serial RX under load).
- Device inspector: per-device traffic views — the SEP mailbox
  log (the iopSep queue), NVMe read/write counters, PMGR reset
  values in effect, mounted-volume list as the boot sees it.
- Keybag/SEP state panel: session state (HELLO/HELLO_REPLY/EPMAP
  seen or not), endpoint registry as modeled, keybag
  created/opened status per boot — the Part A debugging surface.
- Networking toggle + NAT connection table (B4's test surface).
- One-tap acceptance runner: executes the B1 command set against
  the running machine and saves the transcript next to the boot
  artifacts.

### D3. Rules for the test UI

- Testing only: no polish pass, no onboarding, no product copy.
  If a control would be dangerous in a product (raw memory peek,
  forced EPMAP, HELLO injection — the f576/f577 diagnostics),
  it belongs HERE, clearly labelled as a diagnostic, and never in
  §8's surface.
- Every diagnostic action the UI can take must also be loggable
  as a STAGE5-LOG entry with its predicted signature — the UI is
  a harness front-end, not a new source of truth.
- **Part D acceptance:** the user can, from the test UI alone:
  boot to the shell, watch the SEP session establish, run the
  acceptance set, toggle networking off/on and see `ifconfig`
  change, and save a snapshot — all without touching a terminal
  on the host.

## 10. Milestones — do not declare early

- **SEP session live:** §6 acceptance (MKB_INIT passed, keybag
  re-opens next boot) — from boot logs, both boots.
- **Usable shell:** §7 B5 bar (B1–B4 acceptances + toolset table).
- **iPad shell app:** §8 acceptance — the user's device verdict.
- **Experimental test UI:** §9 acceptance — the user's run-through.
- SpringBoard, the rename's public flip, and Stage 7 productizing
  are NOT in this handoff. Stop after Part D and report.

## 11. Ops state at the moment of this handoff

- All grind work is STOPPED at the user's order (2026-12-07); the
  SEP session stood down after logging the f577 verdict + the
  SESSION STOP checkpoint at the end of STAGE5-LOG.md. Nothing is
  running. Nothing was pushed during the SEP phase; the repo's
  code state predates it — the working tree in `build/` (log,
  boot.js, devices.js, both pack JSONs + site pack, mkmirror.py,
  f571–f577 harnesses/outputs, snapshots) is the current truth.
- Uncommitted-but-material files are listed in the checkpoint
  entry, §(3) — read it.
- The shell-phase staging (f569/f570/procursus/krnl11-sh) is
  untouched since 2026-12-06 and remains valid.
- Repo watch note: unauthenticated GitHub reads have been
  rate-limited since 2026-12-02; authenticated reads work. The
  repo itself is `a-user-of-python/fakedevice` until the Part C
  rename pass.
- Your first moves when the user says go: re-read STAGE5-LOG.md's
  final entries (f567 → SESSION STOP), verify the kernel + rootfs
  hashes (§3), run packcheck, then take §6's single next step.

---

*End of Handoff V3. The log is the truth; this file is the map.*

## Tooling: CodeGraph
`.mcp.json` registers the CodeGraph MCP server (`@colbymchenry/codegraph@1.6.7`, telemetry off). Its index is local-only (`.codegraph/`, never committed). In a fresh container run `npx -y @colbymchenry/codegraph@1.6.7 init -y --local-only .` once to build it. CLI: `codegraph explore <question>`.
