CONTINUE: Krnl11* — FakeDevice XNU emulator. You are working the repo copy of
the project defined in HANDOFF.md. Read HANDOFF.md §4 (working rules) and the
tail of build/STAGE5-LOG.md before starting; both bind this work.

STATE YOU HAVE ALREADY REACHED (do not redo):
- Full kernel boot of the real iOS 14.8 (18H17) iPhone 11 kernelcache to
  "Still waiting for root device" — clean, no kernel patches.
- RTKit handshake with the emulated ANS2 IOP completes; NVMe controller init
  completes; the kernel enumerates the emulated SSD (7 namespaces); iBoot
  NVRAM handoff (64 KiB) accepted.
- Timer ratio is pack data (timing.ticksPerInsn = 4); wall-time panic fixed.
- JIT v1 exists: JS block compiler, 1.43x on the real boot, byte-identical
  UART, lockstep-clean to 100M, differential 0 mismatches / 21,860 cases.

WHAT IS LEFT, IN ORDER:

1. FRONTIER: IOAESAccelerator (the current panic: "cannot find
   IOAESAccelerator" right after NVMe init completes).
   Driver: AppleS8000AESAccelerator (IONameMatch aes,s8000). Real node
   /arm-io/aes: reg 0x235008000 + 0x23D2D0000 (0x4000 each), interrupts
   0x1C7, aes-version 3, iommu-parent 0x59 = /arm-io/dart-sio/mapper-aes,
   clock-gates 0x55 = /arm-io/sio/iop-sio-nub.
   Model the chain in dependency order:
   (a) DART (dart-sio) with real page-table walking for DMA;
   (b) the SIO IOP — a second RTKit coprocessor; reuse the ANS IOP model
       (mailbox map, HELLO -> EPMAP handshake, power acks);
   (c) the AES engine itself: command FIFO, key slots, DMA.
   Note: the iOS 14 system volume is unencrypted, but the kernel requires
   this service before continuing. Content protection after this leads to
   the SEP — do NOT start the SEP phase here; just get the service present
   and functioning to the depth the kernel demands.

2. STORAGE COMPLETION: NVMe I/O reads backed by the real rootfs image.
   Your tree does not have the image yet ("not in this container" per your
   log): fetch the 18H17 rootfs from Apple's IPSW by range requests and
   prepare it exactly per rootfs/ROOTFS-PREP.md (one whole block device,
   16,569,907 sectors, read-only first; never modify the pristine image —
   copy it if a writable backing is ever needed; never publish or push the
   image). Wire reads through the NVMe model you built in ans window 3.
   SUCCESS = "Still waiting for root device" stops and the APFS system
   volume mounts. That closes frontier 49 and the storage phase.

3. USERSPACE (the phase after the mount). Findings from a full read-only
   analysis of the actual rootfs image — use these, do not rediscover them:
   - /sbin/launchd verified present; it reads 414 LaunchDaemon plists.
   - Daemon census (412 daemons): 22 MUST RUN (notifyd, configd, logd,
     securityd, trustd, amfid, tccd, lsd, cfprefsd, distnoted, fseventsd,
     runningboardd, containermanagerd, installd, lockdownd, keybagd,
     MobileGestalt, pkd, dasd, FileCoordination, UserEventAgent,
     AppleCredentialManagerDaemon); 201 LIKELY RUNS (pure software);
     51 NEEDS MODEL (each blocks on a named device: Wi-Fi/BT, ANE, GPS,
     camera ISP, audio DSP, PMU/thermal/watchdog, USB role switch, ...);
     138 EXCEPTION (display/touch/SpringBoard, telephony, iCloud...).
   - SEP-gated: 8 hard (keybagd, seld, seserviced, nfcd, passd,
     biometrickitd.pearl, fairplayd.H2, SepUpdateTimer) + 12 adjacent.
     TRAP: keybagd is BOTH SEP-gated AND must-run (RunAtLoad; the
     data-protection stack waits on it). It needs a specific answer —
     it cannot simply be excepted with the others.
   - THERE IS NO SHELL IN THE IMAGE. No sh/bash/zsh/getty/login/launchctl
     anywhere; /bin holds only df and ps; /private/etc/passwd points root
     at /bin/sh, which does not exist; /private/etc/ttys is stock with
     every line off; zero plists set StandardIn/OutPath. PLAN: supply a
     shell binary and inject it via the stage-2 backdoor + trustcache
     route (the backdoor exists in part to add our own trust lists),
     bound to /dev/console via a new launchd job. Proving trustcache
     acceptance with amfid enforcing is a frontier, not an assumption.
   - The image contains ONLY the System volume. /private/var is a
     26-entry skeleton, no keybags. Fastest workaround: mount_tmpfs
     overlay over /private/var (mount_tmpfs and newfs_apfs both verified
     present in /sbin; a real Data volume can come later).
   - Serial input: the t8030 UART is the Apple/Samsung s5l register map
     (NOT PL011). The kernel provably runs NO console-input consumer
     before a root filesystem exists (verified four ways: zero
     receive_ready polls across billions of instructions in the root
     wait) — do not try to prove RX pre-root. A receive model built on
     receive_ready -> receive_data semantics (UTRSTAT bit0, FIFO trigger
     + RX-timeout status, IRQ to AIC line 435) is proven at register
     level on our side; the shell is the first surface that will consume
     it. Console output (TX) already works.
   SUCCESS = a typed command on the serial console produces real output
   from a program in the filesystem (ls /, uname, df, ps). Log the
   transcript in STAGE5-LOG.md.

4. JIT HARDENING (parallel-safe, do when convenient): JIT stays off by
   default until a lockstep pass across the interrupt-driven part of the
   boot (>440M instructions) is recorded. After that it may default on.
   Next perf step after v1: register/flag state as Numbers or a
   WebAssembly backend — not more dispatch work.

5. LATER PHASES (do not start without finishing 1-3):
   - SEP phase: firmware artifact is in hand on our side
     (sep-firmware.n104.RELEASE.im4p, KBAG-encrypted); the published
     18H17 SEP keys will be supplied by the user — verify them against
     the IPSW's actual SEP firmware before trusting. SEP ROM source:
     the AppleSEPROM-Cebu-B1 dump (Apple ROM Collection route).
   - Swift sync: the native iPad core is ~15 frontiers behind the JS
     core (in sync only through frontier 34); the v1.3 release is gated
     on the sync, not on the boot (the boot gate is already met).
   - Rename: FakeDevice -> Krnl11* (repo slug krnl11, bundle id
     com.user.krnl11, pack-download URL) in one pass.
   - SpringBoard: needs display + touch models on top of everything
     above; it is the far end of the roadmap, not the next step.

RULES (HANDOFF §4, unchanged): diagnose-first — one hypothesis per change
with its predicted signature logged in STAGE5-LOG.md BEFORE the run;
targeted test suites during iteration, the full gate suite once per phase
milestone; device-model values are pack data, never hardcoded core
constants; no kernel binary patches beyond the logged minimal policy
relaxation, and none have been needed so far; never publish or push the
kernelcache or the rootfs image; the user's name never appears in any
file, commit, or artifact (author is "user"). Commit as you go, in the
style of the existing history, with the frontier named in the subject.
