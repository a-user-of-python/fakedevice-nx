/*
 * FakeDevice NX — the FakeDevice ARM64 core rebuilt in C for WebAssembly.
 *
 * A faithful port of build/emu.js (integer core) + build/simdx.js (AdvSIMD/FP)
 * from the fakedevice repo (r18). Semantics are mirrored function-by-function;
 * comments cite the JS original where a behaviour is non-obvious. Device models
 * stay in JavaScript: the core calls out through the js_* imports for MMIO on
 * registered device windows, UART output, and stub-MMIO logging, exactly where
 * emu.js consults its `devices` array / onUart callback.
 *
 * Freestanding wasm32: no libc. Memory: a bump-allocated arena of 4 KiB guest
 * pages inside the module's linear memory, grown on demand.
 */
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

typedef uint64_t u64; typedef int64_t i64; typedef uint32_t u32; typedef int32_t i32;
typedef uint16_t u16; typedef uint8_t u8;
typedef __uint128_t u128; typedef __int128_t i128;

#define M64 0xFFFFFFFFFFFFFFFFULL
#define M32 0xFFFFFFFFULL

/* ---------------- tiny libc ---------------- */
void *memcpy(void *d, const void *s, size_t n) { u8 *dd = d; const u8 *ss = s; for (size_t i = 0; i < n; i++) dd[i] = ss[i]; return d; }
void *memset(void *d, int c, size_t n) { u8 *dd = d; for (size_t i = 0; i < n; i++) dd[i] = (u8)c; return d; }
void *memmove(void *d, const void *s, size_t n) { u8 *dd = d; const u8 *ss = s; if (dd < ss) { for (size_t i = 0; i < n; i++) dd[i] = ss[i]; } else { for (size_t i = n; i-- > 0;) dd[i] = ss[i]; } return d; }
size_t strlen(const char *s) { size_t n = 0; while (s[n]) n++; return n; }

/* compiler-rt i128 shifts (clang emits these for __int128 shift ops; freestanding = DIY) */
__int128 __ashlti3(__int128 a, int n) {
  u64 lo, hi; memcpy(&lo, &a, 8); memcpy(&hi, ((u8 *)&a) + 8, 8);
  u64 rlo, rhi;
  if (n >= 128) { rlo = 0; rhi = 0; }
  else if (n >= 64) { rlo = 0; rhi = lo << (n - 64); }
  else if (n == 0) { rlo = lo; rhi = hi; }
  else { rlo = lo << n; rhi = (hi << n) | (lo >> (64 - n)); }
  __int128 r; memcpy(&r, &rlo, 8); memcpy(((u8 *)&r) + 8, &rhi, 8); return r;
}
__int128 __ashrti3(__int128 a, int n) {
  u64 lo, hi; memcpy(&lo, &a, 8); memcpy(&hi, ((u8 *)&a) + 8, 8);
  u64 rlo, rhi; i64 shi = (i64)hi;
  if (n >= 128) { rlo = (u64)(shi >> 63); rhi = rlo; }
  else if (n >= 64) { rlo = (u64)(shi >> (n - 64)); rhi = (u64)(shi >> 63); }
  else if (n == 0) { rlo = lo; rhi = hi; }
  else { rlo = (lo >> n) | (hi << (64 - n)); rhi = (u64)(shi >> n); }
  __int128 r; memcpy(&r, &rlo, 8); memcpy(((u8 *)&r) + 8, &rhi, 8); return r;
}
__int128 __lshrti3(__int128 a, int n) {
  u64 lo, hi; memcpy(&lo, &a, 8); memcpy(&hi, ((u8 *)&a) + 8, 8);
  u64 rlo, rhi;
  if (n >= 128) { rlo = 0; rhi = 0; }
  else if (n >= 64) { rlo = hi >> (n - 64); rhi = 0; }
  else if (n == 0) { rlo = lo; rhi = hi; }
  else { rlo = (lo >> n) | (hi << (64 - n)); rhi = hi >> n; }
  __int128 r; memcpy(&r, &rlo, 8); memcpy(((u8 *)&r) + 8, &rhi, 8); return r;
}

/* ---------------- imports (provided by the JS host) ---------------- */
/* device window hit: idx = registration order; off = addr - base. */
extern i64 js_mmio_read(int idx, u64 off, int size);
extern void js_mmio_write(int idx, u64 off, u64 val, int size);
extern int js_dev_claims(int idx, u64 addr);          /* only for devices registered with claims */
extern i64 js_mmio_stub(u64 addr, int size);          /* unclaimed MMIO read: log + return 0 */
extern void js_mmio_stub_write(u64 addr, u64 val, int size);
extern void js_uart_tx(int byte);
extern void js_log(int code);                          /* 1 = "MMU on" notice */
extern int js_jit_try_run(void);                       /* Tier-2 JIT: run one block, return insns (0 = use interpreter) */
extern void js_jit_invalidate(u64 paPage);             /* a compiled page was written */
extern void js_jit_flush_va(void);                     /* TLB flush: drop the VA->block fast map */

/* ---------------- machine state (mirrors emu.js createMachine) ---------------- */
static u64 JST[104];                    /* JIT shared state block; X and SP live in it (see the Tier-2 section) */
#define X JST                           /* X[0..30] == JST[0..30]: blocks and interpreter share one register file */
#define SP JST[31]                      /* current-bank stack pointer (set_spsel swaps SP/SPALT) */
static u64 V[32][2];                 /* AdvSIMD regs: [0]=lo64, [1]=hi64 */
static u64 SPALT, PC;
static int SPSEL = 1;
static int CUREL = 1;
static int fN, fZ, fC, fV;
static u64 ICOUNT;
static int SUPPRESS_IC;                 /* JIT generic path: the block publishes the count itself */
static int JIT_ON;                      /* (defined with the run loop below) */
static int jit_page_marked(u64 pa);     /* JIT section */
static int STATUS;                   /* 0 ready, 1 halted, 2 trap, 3 undefined, 4 wfi, 5 breakpoint */
static char TRAPINFO[256];
static int MMUON;
static u64 DAIF = 0x3C0;
static int IRQPIN;
static u64 IDLESKIP;
static u64 TPI = 41;
static double FIREATVT = 1.0 / 0.0;  /* Infinity */
static int CNTV_HAS;                 /* cntvDeadline !== null */
static i64 CNTV_DEADLINE;
static int ZVASIZE = 64;
static u64 EXCCOUNT, ASYNCCOUNT, GXFENTERS;
static int INGL;
static u64 PC_RING[64]; static int PC_RING_IDX;
static char LASTEXC[256];

/* fault record thrown across stepBody (JS: the {__fault} object) */
static int G_THROW;
static struct { int undef, perm, write, fetch; u64 va; int level; u32 insn; } FRECC;

static int INSTEP;
static int WALK_FAILED;              /* set by walk_fault/perm_fault (JS: walkTables -> null) */
static void jit_flush_va(void);      /* Tier-2 cache hook (defined in the JIT section) */
static u64 CURINSNPC;
static int ACCESSWRITE, ACCESSFETCH;
static int QUIETWALK;
static int LASTWALKLEVEL = 3;
static u64 LASTWALKPERM;

/* ---------------- string helpers for trapInfo ---------------- */
static void ts_copy(char *dst, const char *src) { int i = 0; while (src[i] && i < 250) { dst[i] = src[i]; i++; } dst[i] = 0; }
static void ts_cat(char *dst, const char *src) { int i = (int)strlen(dst), j = 0; while (src[j] && i < 250) dst[i++] = src[j++]; dst[i] = 0; }
static void ts_hex(char *dst, u64 v) { char tmp[17]; int n = 0; if (!v) tmp[n++] = '0'; while (v) { tmp[n++] = "0123456789abcdef"[v & 15]; v >>= 4; } char *d = dst + strlen(dst); while (n) *d++ = tmp[--n]; *d = 0; }
static void ts_hexpad(char *dst, u32 v, int w) { char *d = dst + strlen(dst); for (int i = w - 1; i >= 0; i--) *d++ = "0123456789abcdef"[(v >> (4 * i)) & 15]; *d = 0; }
static void ts_dec(char *dst, u64 v) { char tmp[21]; int n = 0; if (!v) tmp[n++] = '0'; while (v) { tmp[n++] = '0' + (v % 10); v /= 10; } char *d = dst + strlen(dst); while (n) *d++ = tmp[--n]; *d = 0; }

/* ---------------- memory arena + page map ---------------- */
extern unsigned char __heap_base;
static u8 *arena_base;               /* == &__heap_base, page aligned up */
static u64 arena_next;               /* bump offset in pages */
static u64 arena_cap_pages;          /* pages that fit in current memory size */

static u32 mem_pages_now(void) { return (u32)__builtin_wasm_memory_size(0); }
static void arena_init(void) {
  if (arena_base) return;
  u64 hb = (u64)(uintptr_t)&__heap_base;
  arena_base = (u8 *)(uintptr_t)((hb + 4095) & ~4095ULL);
  arena_cap_pages = (u64)mem_pages_now() * 16384 - ((u64)(uintptr_t)arena_base >> 12);
}
static void arena_grow_to(u64 need_pages) {
  if (need_pages <= arena_cap_pages) return;
  u64 cur_bytes = (u64)mem_pages_now() * 65536;
  u64 arena_off = (u64)(uintptr_t)arena_base;
  u64 need_bytes = arena_off + need_pages * 4096;
  u64 want = (need_bytes - cur_bytes + 65535) / 65536;
  if (__builtin_wasm_memory_grow(0, (size_t)want) == (size_t)-1) { /* out of memory: trap the machine */ STATUS = 2; ts_copy(TRAPINFO, "wasm memory exhausted"); return; }
  arena_cap_pages = (u64)mem_pages_now() * 16384 - (arena_off >> 12);
}
/* page map: open addressing, key = PA>>12 (u64), val = arena page index + 1 (0 = empty) */
static u64 *pm_keys; static u32 *pm_vals; static u64 pm_cap, pm_n;
static u64 hash64(u64 k) { k ^= k >> 33; k *= 0xff51afd7ed558ccdULL; k ^= k >> 33; k *= 0xc4ceb9fe1a85ec53ULL; k ^= k >> 33; return k; }
static void *perm_alloc(u64 bytes) { arena_init(); arena_grow_to(arena_next + (bytes + 4095) / 4096); void *p = arena_base + arena_next * 4096; arena_next += (bytes + 4095) / 4096; return p; }
static void pm_init(void) {
  pm_cap = 1 << 16; pm_n = 0;
  pm_keys = perm_alloc(pm_cap * 8); pm_vals = perm_alloc(pm_cap * 4);
  memset(pm_keys, 0xFF, pm_cap * 8); memset(pm_vals, 0, pm_cap * 4);
}
static void pm_grow(void) {
  u64 *ok = pm_keys; u32 *ov = pm_vals; u64 oc = pm_cap;
  pm_cap *= 2; pm_keys = perm_alloc(pm_cap * 8); pm_vals = perm_alloc(pm_cap * 4);
  memset(pm_keys, 0xFF, pm_cap * 8); memset(pm_vals, 0, pm_cap * 4);
  for (u64 i = 0; i < oc; i++) if (ov[i]) {
    u64 h = hash64(ok[i]) & (pm_cap - 1);
    while (pm_vals[h]) h = (h + 1) & (pm_cap - 1);
    pm_keys[h] = ok[i]; pm_vals[h] = ov[i];
  }
}
static u8 *page_for(u64 addr, int create) {
  u64 key = addr >> 12;
  if (!pm_cap) pm_init();
  u64 h = hash64(key) & (pm_cap - 1);
  while (1) {
    if (!pm_vals[h]) {
      if (!create) return NULL;
      if ((pm_n + 1) * 10 > pm_cap * 7) { pm_grow(); return page_for(addr, create); }
      arena_grow_to(arena_next + 1);
      u32 idx = (u32)arena_next; arena_next++;
      memset(arena_base + (u64)idx * 4096, 0, 4096);
      pm_keys[h] = key; pm_vals[h] = idx + 1; pm_n++;
      return arena_base + (u64)idx * 4096;
    }
    if (pm_keys[h] == key) return arena_base + (u64)(pm_vals[h] - 1) * 4096;
    h = (h + 1) & (pm_cap - 1);
  }
}
static u32 page_index_of(u64 addr) {   /* for snapshot enumeration support */
  u64 key = addr >> 12; if (!pm_cap) return 0;
  u64 h = hash64(key) & (pm_cap - 1);
  while (pm_vals[h]) { if (pm_keys[h] == key) return pm_vals[h] - 1; h = (h + 1) & (pm_cap - 1); }
  return 0;
}
static int is_ram(u64 a) { return a >= 0x800000000ULL && a < 0x1000000000ULL; }

/* ---------------- sysreg map ---------------- */
/* key encoding matches emu.js's "op0,op1,crn,crm,op2" strings, packed */
static u32 sr_key(int op0, int op1, int crn, int crm, int op2) { return (u32)((op0 << 14) | (op1 << 11) | (crn << 7) | (crm << 3) | op2); }
#define SR(op0, op1, crn, crm, op2) sr_key(op0, op1, crn, crm, op2)
static u32 *sr_keys; static u64 *sr_vals; static u64 sr_cap, sr_n;
static void sr_init(void) { sr_cap = 1024; sr_n = 0; sr_keys = perm_alloc(sr_cap * 4); sr_vals = perm_alloc(sr_cap * 8); memset(sr_keys, 0xFF, sr_cap * 4); }
static u64 sr_get(u32 k) {
  if (!sr_cap) return 0;
  u64 h = hash64(k) & (sr_cap - 1);
  while (sr_keys[h] != 0xFFFFFFFFu) { if (sr_keys[h] == k) return sr_vals[h]; h = (h + 1) & (sr_cap - 1); }
  return 0;
}
static int sr_has(u32 k) {
  if (!sr_cap) return 0;
  u64 h = hash64(k) & (sr_cap - 1);
  while (sr_keys[h] != 0xFFFFFFFFu) { if (sr_keys[h] == k) return 1; h = (h + 1) & (sr_cap - 1); }
  return 0;
}
static void sr_grow(void) {
  u32 *ok = sr_keys; u64 *ov = sr_vals; u64 oc = sr_cap;
  sr_cap *= 2; sr_keys = perm_alloc(sr_cap * 4); sr_vals = perm_alloc(sr_cap * 8); memset(sr_keys, 0xFF, sr_cap * 4);
  for (u64 i = 0; i < oc; i++) if (ok[i] != 0xFFFFFFFFu) {
    u64 h = hash64(ok[i]) & (sr_cap - 1);
    while (sr_keys[h] != 0xFFFFFFFFu) h = (h + 1) & (sr_cap - 1);
    sr_keys[h] = ok[i]; sr_vals[h] = ov[i];
  }
}
static void sr_set(u32 k, u64 val) {
  if (!sr_cap) sr_init();
  if ((sr_n + 1) * 10 > sr_cap * 7) sr_grow();
  u64 h = hash64(k) & (sr_cap - 1);
  while (sr_keys[h] != 0xFFFFFFFFu) { if (sr_keys[h] == k) { sr_vals[h] = val; return; } h = (h + 1) & (sr_cap - 1); }
  sr_keys[h] = k; sr_vals[h] = val; sr_n++;
}
/* GXF bank (the not-currently-live copies of the 5 banked regs) */
static u64 gxf_bank_val[5]; static const u32 GXF_KEYS[5] = { 0, 0, 0, 0, 0 }; /* filled in nx_init */
static u32 gxf_keys[5];
static int gxf_bank_has[5];
static u64 gxf_get(u32 k) { for (int i = 0; i < 5; i++) if (gxf_keys[i] == k) return gxf_bank_has[i] ? gxf_bank_val[i] : 0; return 0; }
static void gxf_set(u32 k, u64 v) { for (int i = 0; i < 5; i++) if (gxf_keys[i] == k) { gxf_bank_val[i] = v; gxf_bank_has[i] = 1; return; } }

/* ---------------- TLB ---------------- */
static u64 *tlb_keys; static u64 *tlb_vals; static u64 tlb_cap, tlb_n;
static i64 tlbVa = -1; static u64 tlbPa;
static void tlb_init(void) { tlb_cap = 1 << 16; tlb_n = 0; tlb_keys = perm_alloc(tlb_cap * 8); tlb_vals = perm_alloc(tlb_cap * 8); memset(tlb_keys, 0xFF, tlb_cap * 8); }
static void tlb_grow(void) {
  u64 *ok = tlb_keys, *ov = tlb_vals, oc = tlb_cap;
  tlb_cap *= 2; tlb_keys = perm_alloc(tlb_cap * 8); tlb_vals = perm_alloc(tlb_cap * 8); memset(tlb_keys, 0xFF, tlb_cap * 8);
  for (u64 i = 0; i < oc; i++) if (ok[i] != ~0ULL) {
    u64 h = hash64(ok[i]) & (tlb_cap - 1);
    while (tlb_keys[h] != ~0ULL) h = (h + 1) & (tlb_cap - 1);
    tlb_keys[h] = ok[i]; tlb_vals[h] = ov[i];
  }
}
static int tlb_get(u64 key, u64 *out) {
  if (!tlb_cap) return 0;
  u64 h = hash64(key) & (tlb_cap - 1);
  while (tlb_keys[h] != ~0ULL) { if (tlb_keys[h] == key) { *out = tlb_vals[h]; return 1; } h = (h + 1) & (tlb_cap - 1); }
  return 0;
}
static void tlb_put(u64 key, u64 val) {
  if (!tlb_cap) tlb_init();
  if (tlb_cap >= (1 << 22)) return;                    /* cache cap: misses just re-walk (pure cache) */
  if ((tlb_n + 1) * 10 > tlb_cap * 7) tlb_grow();
  u64 h = hash64(key) & (tlb_cap - 1);
  while (tlb_keys[h] != ~0ULL) { if (tlb_keys[h] == key) { tlb_vals[h] = val; return; } h = (h + 1) & (tlb_cap - 1); }
  tlb_keys[h] = key; tlb_vals[h] = val; tlb_n++;
}
static void tlb_clear_all(void) { if (tlb_cap) memset(tlb_keys, 0xFF, tlb_cap * 8); tlb_n = 0; tlbVa = -1; }

/* fetch page cache */
static u8 *fetch_page; static u64 fetch_pa_base = ~0ULL;

/* ---------------- devices (registered from JS) ---------------- */
#define MAXDEV 256
static struct { u64 base, size; int has_claims; } DEVS[MAXDEV];
static int NDEV;
static int find_dev(u64 addr) {
  for (int i = 0; i < NDEV; i++)
    if (addr >= DEVS[i].base && addr < DEVS[i].base + DEVS[i].size && (!DEVS[i].has_claims || js_dev_claims(i, addr))) return i;
  return -1;
}

#define UART_BASE 0x235200000ULL
static u8 uart_rx[4096]; static int uart_rx_n;
static u64 mmio_read(u64 addr, int size) {
  int d = find_dev(addr);
  if (d >= 0) return (u64)js_mmio_read(d, addr - DEVS[d].base, size);
  if (addr >= UART_BASE && addr < UART_BASE + 0x1000) {
    u64 off = addr - UART_BASE;
    if (off == 0x10) return 0x6 | (uart_rx_n ? 1 : 0);
    if (off == 0x24) { if (!uart_rx_n) return 0; u8 b = uart_rx[0]; memmove(uart_rx, uart_rx + 1, --uart_rx_n); return b; }
    return 0;
  }
  return (u64)js_mmio_stub(addr, size);
}
static void mmio_write(u64 addr, u64 val, int size) {
  int d = find_dev(addr);
  if (d >= 0) { js_mmio_write(d, addr - DEVS[d].base, val, size); return; }
  if (addr >= UART_BASE && addr < UART_BASE + 0x1000) {
    if (addr - UART_BASE == 0x20) js_uart_tx((int)(val & 0xFF));
    return;
  }
  js_mmio_stub_write(addr, val, size);
}

/* ---------------- physical memory ---------------- */
static u64 read_phys(u64 addr, int size) {
  if (!is_ram(addr)) return mmio_read(addr, size);
  u32 off = (u32)(addr & 0xFFF);
  if (off + size <= 4096) {
    u8 *p = page_for(addr, 0);
    if (!p) return 0;
    u64 v = 0; for (int i = size - 1; i >= 0; i--) v = (v << 8) | p[off + i];
    return v;
  }
  u64 v = 0;
  for (int i = size - 1; i >= 0; i--) { u64 a = addr + i; u8 *p = page_for(a, 0); v = (v << 8) | (p ? p[a & 0xFFF] : 0); }
  return v;
}
static void write_phys(u64 addr, u64 val, int size) {
  if (JIT_ON && jit_page_marked(addr)) js_jit_invalidate(addr & ~0xFFFULL);   /* self-modifying code guard */
  if (!is_ram(addr)) { mmio_write(addr, val, size); return; }
  u32 off = (u32)(addr & 0xFFF);
  if (off + size <= 4096) {
    u8 *p = page_for(addr, 1);
    for (int i = 0; i < size; i++) p[off + i] = (u8)(val >> (8 * i));
    return;
  }
  for (int i = 0; i < size; i++) { u64 a = addr + i; u8 *p = page_for(a, 1); p[a & 0xFFF] = (u8)(val >> (8 * i)); }
}

/* ---------------- reg access + ALU helpers (emu.js) ---------------- */
static u64 get_reg(int i, int isSP) { return i == 31 ? (isSP ? SP : 0) : X[i]; }
static void set_reg(int i, u64 val, int isSP) { if (i == 31) { if (isSP) SP = val; return; } X[i] = val; }
static void set_spsel(int n) { if (n != SPSEL) { u64 t = SP; SP = SPALT; SPALT = t; SPSEL = n; } }
static u64 sext_to(u64 val, int bits) { if ((val >> (bits - 1)) & 1) return val | (M64 ^ ((bits == 64) ? M64 : ((1ULL << bits) - 1))); return val; }
static i64 sval(u64 val, int bits) { u64 m = bits == 64 ? M64 : M32, s = bits == 64 ? 0x8000000000000000ULL : 0x80000000ULL; u64 v = val & m; return (v & s) ? (i64)(v - (m + 1)) : (i64)v; }
static u64 shift_reg(u64 val, int type, int amt, int bits) {
  u64 mask = bits == 64 ? M64 : M32;
  val &= mask; amt &= (bits - 1);
  if (type == 0) return (val << amt) & mask;
  if (type == 1) return val >> amt;
  if (type == 2) { i64 sv = sval(val, bits); u64 r = (u64)(sv >> amt); return r & mask; }
  if (amt == 0) return val;
  return ((val >> amt) | (val << (bits - amt))) & mask;
}
static void flags_add(u64 a, u64 b, u64 r, int bits) {
  u64 mask = bits == 64 ? M64 : M32, sign = bits == 64 ? 0x8000000000000000ULL : 0x80000000ULL;
  fN = (r & sign) ? 1 : 0; fZ = ((r & mask) == 0) ? 1 : 0;
  fC = (int)(((unsigned __int128)(a & mask) + (b & mask)) >> bits) & 1 ? 1 : 0;
  fV = ((~(a ^ b) & (a ^ r)) & sign) ? 1 : 0;
}
static void flags_sub(u64 a, u64 b, u64 r, int bits) {
  u64 mask = bits == 64 ? M64 : M32, sign = bits == 64 ? 0x8000000000000000ULL : 0x80000000ULL;
  fN = (r & sign) ? 1 : 0; fZ = ((r & mask) == 0) ? 1 : 0;
  fC = ((a & mask) >= (b & mask)) ? 1 : 0;
  fV = (((a ^ b) & (a ^ r)) & sign) ? 1 : 0;
}
static void flags_logic(u64 r, int bits) { u64 sign = bits == 64 ? 0x8000000000000000ULL : 0x80000000ULL; fN = (r & sign) ? 1 : 0; fZ = (r == 0) ? 1 : 0; fC = 0; fV = 0; }
static int cond_holds(int cond) {
  int r;
  switch (cond >> 1) {
    case 0: r = fZ == 1; break;
    case 1: r = fC == 1; break;
    case 2: r = fN == 1; break;
    case 3: r = fV == 1; break;
    case 4: r = fC == 1 && fZ == 0; break;
    case 5: r = fN == fV; break;
    case 6: r = fN == fV && fZ == 0; break;
    default: r = 1;
  }
  return (cond & 1) && cond != 15 ? !r : r;
}
static int decode_bitmask(int Nbit, int immr, int imms, int bits, u64 *out) {
  int len = 0;
  if (Nbit) len = 6;
  else {
    for (int i = 5; i >= 1; i--) if (((imms >> i) & 1) == 0) { len = i; break; }
    if (!len) return 0;
  }
  int esize = 1 << len;
  if (esize > bits) return 0;
  int levels = esize - 1, s = imms & levels, r = immr & levels;
  if (s == levels) return 0;
  u64 welem = (s + 1 == 64) ? M64 : ((1ULL << (s + 1)) - 1);
  if (r) welem = ((welem >> r) | (welem << (esize - r))) & ((esize == 64) ? M64 : ((1ULL << esize) - 1));
  u64 o = 0;
  for (int i = 0; i < bits; i += esize) o |= welem << i;
  *out = o & (bits == 64 ? M64 : M32);
  return 1;
}

/* ---------------- MMU (emu.js walkTables / translate) ---------------- */
static int vbar_armed(void) { return sr_get(SR(3,0,12,0,0)) != 0; }
static u64 walk_tables(u64 va);   /* fwd */
static int walk_fault(u64 va, int level) {   /* returns 0 (null); may set G_THROW */
  WALK_FAILED = 1;
  LASTWALKLEVEL = level;
  if (QUIETWALK) return 0;
  if (INSTEP && vbar_armed()) {
    G_THROW = 1; FRECC.undef = 0; FRECC.perm = 0; FRECC.va = va; FRECC.level = level;
    FRECC.write = ACCESSWRITE; FRECC.fetch = ACCESSFETCH;
    return 0;
  }
  if (STATUS == 0) {
    STATUS = 2; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "translation fault at VA 0x"); ts_hex(TRAPINFO, va);
    ts_cat(TRAPINFO, " (fetch/data from PC 0x"); ts_hex(TRAPINFO, PC); ts_cat(TRAPINFO, ")");
  }
  return 0;
}
static int perm_denied(int ap, int uxn, int pxn) {
  (void)pxn;
  if (CUREL != 0) return 0;
  if (ACCESSFETCH) return uxn == 1;
  if (ap == 0 || ap == 2) return 1;
  if (ap == 3 && ACCESSWRITE) return 1;
  return 0;
}
static int perm_fault(u64 va, int level) {
  WALK_FAILED = 1;
  LASTWALKLEVEL = level;
  if (QUIETWALK) return 0;
  if (INSTEP && vbar_armed()) {
    G_THROW = 1; FRECC.undef = 0; FRECC.perm = 1; FRECC.va = va; FRECC.level = level;
    FRECC.write = ACCESSWRITE; FRECC.fetch = ACCESSFETCH;
    return 0;
  }
  if (STATUS == 0) {
    STATUS = 2; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "permission fault at VA 0x"); ts_hex(TRAPINFO, va);
    ts_cat(TRAPINFO, " (fetch/data from PC 0x"); ts_hex(TRAPINFO, PC); ts_cat(TRAPINFO, ")");
  }
  return 0;
}
static u64 pack_perm(u64 desc, int level) {
  u64 ap = (desc >> 6) & 3, uxn = (desc >> 54) & 1, pxn = (desc >> 53) & 1;
  return (ap << 48) | (uxn << 50) | (pxn << 51) | ((u64)level << 52);
}
static int packed_denied(u64 packed) { return perm_denied((int)((packed >> 48) & 3), (int)((packed >> 50) & 1), (int)((packed >> 51) & 1)); }
static void flush_tlb(void) { tlb_clear_all(); fetch_pa_base = ~0ULL; fetch_page = NULL; jit_flush_va(); }
static u64 walk_tables(u64 va) {
  WALK_FAILED = 0;
  u64 tcr = sr_get(SR(3,0,2,0,2));
  int t0sz = (int)(tcr & 0x3F), t1sz = (int)((tcr >> 16) & 0x3F);
  int tg0 = (int)((tcr >> 14) & 3), tg1 = (int)((tcr >> 30) & 3);
  int g0 = tg0 == 1 ? 16 : tg0 == 2 ? 14 : 12;
  int g1 = tg1 == 2 ? 12 : tg1 == 3 ? 16 : 14;
  int vaBits1 = 64 - t1sz;
  int isT1 = t1sz > 0 && (va >> vaBits1) == ((1ULL << t1sz) - 1);
  int g; u64 ttbr;
  if (isT1) {
    if ((tcr >> 23) & 1) { walk_fault(va, 0); return 0; }
    g = g1; ttbr = sr_get(SR(3,0,2,0,1));
  } else {
    if (va >= (1ULL << (64 - t0sz))) { walk_fault(va, 0); return 0; }
    if ((tcr >> 7) & 1) { walk_fault(va, 0); return 0; }
    g = g0; ttbr = sr_get(SR(3,0,2,0,0));
  }
  int vaBits = isT1 ? vaBits1 : 64 - t0sz;
  int stride = g - 3;
  int levels = (vaBits - g + stride - 1) / stride; if (levels < 1) levels = 1;
  int idxBits0 = vaBits - (g + stride * (levels - 1)); if (idxBits0 < 0) idxBits0 = 0;
  int rootAlign = g < idxBits0 + 3 ? g : idxBits0 + 3;
  u64 table = ttbr & ((1ULL << 48) - 1) & ~((1ULL << rootAlign) - 1);
  for (int L = 4 - levels; L <= 3; L++) {
    int shift = g + stride * (3 - L);
    int idxBits = stride < vaBits - shift ? stride : vaBits - shift;
    if (idxBits <= 0) { walk_fault(va, L); return 0; }
    u64 idx = (va >> shift) & ((1ULL << idxBits) - 1);
    u64 desc = read_phys(table + idx * 8, 8);
    u64 type = desc & 3;
    if (type == 0) { walk_fault(va, L); return 0; }
    if (L == 3) {
      if (type != 3) { walk_fault(va, 3); return 0; }
      LASTWALKPERM = pack_perm(desc, 3);
      if (INSTEP && !QUIETWALK && packed_denied(LASTWALKPERM)) { perm_fault(va, 3); return 0; }
      return (desc & ((1ULL << 48) - (1ULL << g))) | (va & ((1ULL << g) - 1));
    }
    if (type == 1) {
      LASTWALKPERM = pack_perm(desc, L);
      if (INSTEP && !QUIETWALK && packed_denied(LASTWALKPERM)) { perm_fault(va, L); return 0; }
      return (desc & ((1ULL << 48) - 1) & ~((1ULL << shift) - 1)) | (va & ((1ULL << shift) - 1));
    }
    if (type == 3) { table = desc & ((1ULL << 48) - 1) & ~((1ULL << g) - 1); continue; }
    walk_fault(va, L); return 0;
  }
  walk_fault(va, 3); return 0;
}
#define PA48 ((1ULL << 48) - 1)
static int translate(u64 va, u64 *out) {
  u64 key = va >> 12;
  if ((i64)key == tlbVa) {
    if (INSTEP && !QUIETWALK && packed_denied(tlbPa)) { perm_fault(va, (int)((tlbPa >> 52) & 7)); return 0; }
    *out = (tlbPa & PA48) + (va & 0xFFF); return 1;
  }
  u64 hit;
  if (tlb_get(key, &hit)) {
    tlbVa = (i64)key; tlbPa = hit;
    if (INSTEP && !QUIETWALK && packed_denied(hit)) { perm_fault(va, (int)((hit >> 52) & 7)); return 0; }
    *out = (hit & PA48) + (va & 0xFFF); return 1;
  }
  u64 pa = walk_tables(va);
  if (G_THROW) return 0;
  if (STATUS == 2 && INSTEP == 0 && !QUIETWALK) { /* host-path fault already recorded */ }
  /* walk_tables signals failure via walk_fault: detect by re-checking — JS returns null when
     walkFault fired. We track it with a flag set inside walk_fault/perm_fault. */
  if (WALK_FAILED) return 0;
  u64 base = pa & ~0xFFFULL;
  u64 packed = base | LASTWALKPERM;
  tlb_put(key, packed); tlbVa = (i64)key; tlbPa = packed;
  *out = pa; return 1;
}
static int crosses(u64 addr, int size) { return MMUON && size > 1 && (addr & 0xFFF) + size > 4096; }
static u64 read_mem(u64 addr, int size) {
  if (crosses(addr, size)) { u64 v = 0; for (int i = size - 1; i >= 0; i--) { v = (v << 8) | read_mem(addr + i, 1); if (G_THROW) return 0; } return v; }
  u64 v;
  if (MMUON) {
    ACCESSWRITE = 0;
    u64 pa; if (!translate(addr, &pa)) return 0;
    v = read_phys(pa, size);
  } else v = read_phys(addr, size);
  return v;
}
static void write_mem(u64 addr, u64 val, int size) {
  if (crosses(addr, size)) { for (int i = 0; i < size; i++) { write_mem(addr + i, (val >> (8 * i)) & 0xFF, 1); if (G_THROW) return; } return; }
  if (MMUON) {
    ACCESSWRITE = 1;
    u64 pa; if (!translate(addr, &pa)) return;
    write_phys(pa, val, size);
    return;
  }
  write_phys(addr, val, size);
}
static void read_v2(u64 addr, int bytes, u64 *lo, u64 *hi) {
  if (bytes == 16) { *lo = read_mem(addr, 8); if (G_THROW) { *hi = 0; return; } *hi = read_mem(addr + 8, 8); return; }
  *lo = read_mem(addr, bytes); *hi = 0;
}
static void write_v2(u64 addr, u64 lo, u64 hi, int bytes) {
  if (bytes == 16) { write_mem(addr, lo, 8); if (G_THROW) return; write_mem(addr + 8, hi, 8); return; }
  write_mem(addr, lo, bytes);
}
/* AdvSIMD lane access on V[r] = {lo, hi} */
static u64 lane_mask(int es) { return es == 64 ? M64 : ((1ULL << es) - 1); }
static u64 lane_get(int r, int i, int es) {
  int sh = i * es;
  if (sh >= 128) return 0;
  u64 w = sh >= 64 ? (V[r][1] >> (sh - 64)) : (V[r][0] >> sh);
  return w & lane_mask(es);
}
static void lane_set(int r, int i, int es, u64 val) {
  int sh = i * es; u64 m = lane_mask(es);
  if (sh >= 128) return;
  if (sh >= 64) { int s2 = sh - 64; V[r][1] = (V[r][1] & ~(m << s2)) | ((val & m) << s2); }
  else { V[r][0] = (V[r][0] & ~(m << sh)) | ((val & m) << sh); }
}
/* 64x64 -> 128 multiply via 32-bit halves (no compiler-rt __multi3 in freestanding wasm) */
static void mul_u64_wide(u64 a, u64 b, u64 *hi, u64 *lo) {
  u64 a0 = a & M32, a1 = a >> 32, b0 = b & M32, b1 = b >> 32;
  u64 p0 = a0 * b0, p1 = a0 * b1, p2 = a1 * b0, p3 = a1 * b1;
  u64 cross = (p0 >> 32) + (p1 & M32) + (p2 & M32);        /* < 3*2^32, no overflow */
  *lo = (cross << 32) | (p0 & M32);
  *hi = p3 + (p1 >> 32) + (p2 >> 32) + (cross >> 32);
}
static u64 sqrdmulh_es(i64 x, i64 y, int es) {
  if (es < 64) {
    u64 full = (u64)x * (u64)y * 2ULL + (1ULL << (es - 1));
    return (u64)((i64)full >> es) & lane_mask(es);
  }
  u64 hi, lo; mul_u64_wide((u64)x, (u64)y, &hi, &lo);
  if (x < 0) hi -= (u64)y; if (y < 0) hi -= (u64)x;      /* signed correction */
  /* v = 2*p + 2^63 (128-bit); result = v >> 64 arithmetic = hi(v) */
  u64 lo2 = lo << 1; u64 hi2 = (hi << 1) | (lo >> 63);
  u64 nlo = lo2 + (1ULL << 63); if (nlo < lo2) hi2++;
  return hi2;
}
static i64 lane_sext(u64 x, int es) { return sval(x, es); }   /* JS simdx sext(): signed value */
static void load_bytes(u64 addr, const u8 *bytes, u64 len) {
  if (is_ram(addr) && is_ram(addr + len - 1)) {
    u64 off = 0;
    while (off < len) {
      u64 a = addr + off;
      u8 *p = page_for(a, 1);
      u32 po = (u32)(a & 0xFFF);
      u64 n = 4096 - po; if (n > len - off) n = len - off;
      memcpy(p + po, bytes + off, n);
      off += n;
    }
    return;
  }
  for (u64 i = 0; i < len; i++) write_mem(addr + i, bytes[i], 1);
}
static u64 pac_strip(u64 p) {
  u64 tcr = sr_get(SR(3,0,2,0,2));
  int upper = ((p >> 55) & 1) == 1;
  int tsz = (int)(upper ? (tcr >> 16) & 0x3F : tcr & 0x3F); if (!tsz) tsz = 25;
  u64 mask = (1ULL << (64 - tsz)) - 1;
  return upper ? (p | ~mask) : (p & mask);
}

/* ---------------- timer + exception delivery (emu.js) ---------------- */
static u64 ticks_now(void) { return (ICOUNT + IDLESKIP) * TPI; }
static void recompute_timer(void) {
  u64 ctl = sr_get(SR(3,3,14,3,1));
  if (CNTV_HAS && (ctl & 3) == 1) {
    i64 num = CNTV_DEADLINE + (i64)TPI - 1;
    FIREATVT = (double)(num / (i64)TPI);
  } else FIREATVT = 1.0 / 0.0;
}
static void pan_on_exception_entry(void) {
  u64 sctlr = sr_get(SR(3,0,1,0,0));
  if (((sctlr >> 23) & 1) == 0) sr_set(SR(3,0,4,2,3), 1);
}
static int deliver_exception_rec(int undef, int perm, int fetch, int write, u64 va, int level, u64 elr) {
  u64 vbar = sr_get(SR(3,0,12,0,0));
  if (!vbar) return 0;
  int fromEl0 = CUREL == 0;
  u64 ec, iss;
  if (undef) { ec = 0; iss = 0; }
  else {
    ec = fetch ? (fromEl0 ? 0x20 : 0x21) : (fromEl0 ? 0x24 : 0x25);
    iss = (u64)((perm ? 0x0C : 0x04) + level) | (write && !fetch ? (1ULL << 6) : 0);
  }
  sr_set(SR(3,0,5,2,0), (ec << 26) | (1ULL << 25) | iss);
  sr_set(SR(3,0,6,0,0), undef ? 0 : va);
  sr_set(SR(3,0,4,0,1), elr);
  u64 nzcv = ((u64)fN << 31) | ((u64)fZ << 30) | ((u64)fC << 29) | ((u64)fV << 28);
  u64 panBit = (sr_get(SR(3,0,4,2,3)) & 1) << 22;
  sr_set(SR(3,0,4,0,0), nzcv | panBit | DAIF | (fromEl0 ? 0 : (SPSEL ? 5 : 4)));
  pan_on_exception_entry();
  PC = vbar + (fromEl0 ? 0x400 : (SPSEL ? 0x200 : 0));
  CUREL = 1;
  set_spsel(1);
  DAIF = 0x3C0;
  EXCCOUNT++;
  LASTEXC[0] = 0;
  ts_cat(LASTEXC, undef ? "undefined instruction" : (fetch ? "instruction abort" : "data abort"));
  if (!undef) { ts_cat(LASTEXC, " at VA 0x"); ts_hex(LASTEXC, va); }
  ts_cat(LASTEXC, ", ELR 0x"); ts_hex(LASTEXC, elr); ts_cat(LASTEXC, " -> vector 0x"); ts_hex(LASTEXC, PC);
  return 1;
}
static int deliver_async(int isFiq) {
  u64 vbar = sr_get(SR(3,0,12,0,0));
  if (!vbar) return 0;
  int fromEl0 = CUREL == 0;
  sr_set(SR(3,0,4,0,1), PC);
  u64 nzcv = ((u64)fN << 31) | ((u64)fZ << 30) | ((u64)fC << 29) | ((u64)fV << 28);
  u64 panBit = (sr_get(SR(3,0,4,2,3)) & 1) << 22;
  sr_set(SR(3,0,4,0,0), nzcv | panBit | DAIF | (fromEl0 ? 0 : (SPSEL ? 5 : 4)));
  pan_on_exception_entry();
  PC = vbar + (fromEl0 ? 0x400 : (SPSEL ? 0x200 : 0)) + (isFiq ? 0x100 : 0x80);
  CUREL = 1;
  set_spsel(1); DAIF = 0x3C0; ASYNCCOUNT++;
  return 1;
}
static int deliver_svc(int imm, u64 retPc) {
  u64 vbar = sr_get(SR(3,0,12,0,0));
  if (!vbar) return 0;
  int fromEl0 = CUREL == 0;
  sr_set(SR(3,0,5,2,0), (0x15ULL << 26) | (1ULL << 25) | (u64)(imm & 0xFFFF));
  sr_set(SR(3,0,4,0,1), retPc);
  u64 nzcv = ((u64)fN << 31) | ((u64)fZ << 30) | ((u64)fC << 29) | ((u64)fV << 28);
  u64 panBit = (sr_get(SR(3,0,4,2,3)) & 1) << 22;
  sr_set(SR(3,0,4,0,0), nzcv | panBit | DAIF | (fromEl0 ? 0 : (SPSEL ? 5 : 4)));
  pan_on_exception_entry();
  PC = vbar + (fromEl0 ? 0x400 : (SPSEL ? 0x200 : 0));
  CUREL = 1;
  set_spsel(1); DAIF = 0x3C0; EXCCOUNT++;
  LASTEXC[0] = 0; ts_cat(LASTEXC, "svc #"); ts_dec(LASTEXC, imm); ts_cat(LASTEXC, " -> vector 0x"); ts_hex(LASTEXC, PC);
  return 1;
}

/* ---------------- sysregs (emu.js mrs/msr) ---------------- */
static u64 mrs(int op0, int op1, int crn, int crm, int op2) {
  u32 k = sr_key(op0, op1, crn, crm, op2);
  if (k == SR(3,0,4,1,0)) return SPSEL ? SPALT : SP;
  if (k == SR(3,0,4,2,0)) return (u64)SPSEL;
  if (k == SR(3,3,4,2,1)) return DAIF;
  if (k == SR(3,0,0,0,0)) return 0x611F01A0ULL;
  if (k == SR(3,0,0,0,5)) return 0;
  if (k == SR(3,0,4,2,2)) return (u64)CUREL << 2;
  if (k == SR(3,3,0,0,1)) return 0x8444C004ULL;
  if (k == SR(3,0,0,4,0)) return 0x111111ULL;
  if (k == SR(3,0,0,6,0)) return 0x201120ULL;
  if (k == SR(3,3,13,0,2)) return ticks_now();
  if (k == SR(3,3,14,0,2)) return ticks_now();
  if (k == SR(3,3,14,3,0)) return CNTV_HAS ? ((u64)(CNTV_DEADLINE - (i64)ticks_now()) & M32) : sr_get(k);
  if (k == SR(3,3,14,3,2)) return CNTV_HAS ? (u64)CNTV_DEADLINE : 0;
  if (k == SR(3,3,14,3,1)) {
    u64 stored = sr_get(k);
    int fired = (stored & 1) && CNTV_HAS && (i64)ticks_now() >= CNTV_DEADLINE;
    return (stored & 3) | (fired ? 4 : 0);
  }
  if (k == SR(3,3,0,0,7)) return 4;
  if (k == SR(3,3,14,0,0)) return 24000000ULL;
  if (k == SR(3,6,15,9,1)) return sr_get(SR(3,0,13,0,4));
  if (k == SR(3,4,15,0,4)) return sr_get(k) | 2;
  return sr_get(k);
}
static void msr(int op0, int op1, int crn, int crm, int op2, u64 val) {
  u32 k = sr_key(op0, op1, crn, crm, op2);
  if (k == SR(3,0,4,1,0)) { if (SPSEL) SPALT = val; else SP = val; return; }
  if (k == SR(3,0,4,2,0)) { set_spsel((int)(val & 1)); return; }
  if (k == SR(3,3,4,2,1)) { DAIF = val & 0x3C0; return; }
  sr_set(k, val);
  if (k == SR(3,6,15,9,1)) sr_set(SR(3,0,13,0,4), val);
  if (k == SR(3,3,14,3,0)) { i64 d = (i32)(val & M32); CNTV_DEADLINE = (i64)ticks_now() + d; CNTV_HAS = 1; }
  if (k == SR(3,3,14,3,2)) { CNTV_DEADLINE = (i64)val; CNTV_HAS = 1; }
  if (op0 == 3 && op1 == 3 && crn == 14 && crm == 3) recompute_timer();
  if (k == SR(3,0,2,0,0) || k == SR(3,0,2,0,1) || k == SR(3,0,2,0,2)) flush_tlb();
  if (k == SR(3,0,1,0,0)) {
    int on = (val & 1) != 0;
    if (on && !MMUON) js_log(1);
    if (on != MMUON) { MMUON = on; flush_tlb(); }
  }
}

/* ---------------- undef + fetch + step wrapper ---------------- */
static u64 UNDEF_COUNT;
static int undef(u32 insn) {
  if (UNDEF_COUNT < 256) {
    UNDEF_COUNT++;
    /* JS logs diagnostic walks here (with a possible MMIO read side effect via
       readPhys on the walked address); replicated for identical behaviour. */
    int savedThrow = G_THROW;
    if (MMUON) {
      QUIETWALK = 1; u64 walked = walk_tables(PC); int wf = WALK_FAILED; QUIETWALK = 0;
      u64 pa; (void)translate(PC, &pa); G_THROW = savedThrow;   /* JS swallows a throw here */
      if (!wf) (void)read_phys(walked, 4);
    }
  }
  if (INSTEP && vbar_armed()) {
    G_THROW = 1; FRECC.undef = 1; FRECC.perm = 0; FRECC.va = 0; FRECC.level = 3; FRECC.write = 0; FRECC.fetch = 0; FRECC.insn = insn;
    return 0;
  }
  STATUS = 3;
  TRAPINFO[0] = 0; ts_cat(TRAPINFO, "undefined instruction 0x"); ts_hexpad(TRAPINFO, insn, 8);
  ts_cat(TRAPINFO, " at PC 0x"); ts_hex(TRAPINFO, PC);
  return 0;
}
static int trap_msg(const char *kind, const char *info) {
  STATUS = 2;
  TRAPINFO[0] = 0; ts_cat(TRAPINFO, kind); ts_cat(TRAPINFO, " at PC 0x"); ts_hex(TRAPINFO, PC);
  if (info) { ts_cat(TRAPINFO, " ("); ts_cat(TRAPINFO, info); ts_cat(TRAPINFO, ")"); }
  return 0;
}
static u32 fetch_insn(int *ok) {
  u64 pa;
  if (MMUON) {
    ACCESSFETCH = 1;
    int good = translate(PC, &pa);
    ACCESSFETCH = 0;
    if (!good) { *ok = 0; return 0; }
  } else pa = PC;
  if (!is_ram(pa) || (pa & 0xFFF) > 4092) { *ok = 1; return (u32)read_mem(PC, 4); }
  u64 base = pa & ~0xFFFULL;
  if (base != fetch_pa_base) { fetch_page = page_for(pa, 0); fetch_pa_base = base; }
  if (!fetch_page) { *ok = 1; return 0; }
  u32 o = (u32)(pa & 0xFFF);
  *ok = 1;
  return (u32)fetch_page[o] | ((u32)fetch_page[o + 1] << 8) | ((u32)fetch_page[o + 2] << 16) | ((u32)fetch_page[o + 3] << 24);
}
static int step_body(u32 insn, int has_forced);   /* fwd: the decode */
static int step_core(void) {
  CURINSNPC = PC;
  INSTEP = 1;
  int r = step_body(0, 0);
  INSTEP = 0;
  if (G_THROW) {
    G_THROW = 0;
    if (deliver_exception_rec(FRECC.undef, FRECC.perm, FRECC.fetch, FRECC.write, FRECC.va, FRECC.level, CURINSNPC)) { STATUS = 0; return 1; }
    STATUS = 2;
    if (FRECC.undef) ts_copy(TRAPINFO, "undefined instruction, and VBAR_EL1 is not set yet \xe2\x80\x94 nowhere to deliver it");
    else { TRAPINFO[0] = 0; ts_cat(TRAPINFO, "translation fault at VA 0x"); ts_hex(TRAPINFO, FRECC.va); ts_cat(TRAPINFO, ", and VBAR_EL1 is not set yet \xe2\x80\x94 nowhere to deliver it"); }
    return 0;
  }
  return r;
}

/* ---------------- FP helpers (simdx.js) ---------------- */
static double bits_f64(u64 b) { double d; memcpy(&d, &b, 8); return d; }
static u64 f64_bits(double d) { u64 b; memcpy(&b, &d, 8); return b; }
static float bits_f32(u32 b) { float f; memcpy(&f, &b, 4); return f; }
static u32 f32_bits(float f) { u32 b; memcpy(&b, &f, 4); return b; }
static double js_round(double x) { return __builtin_floor(x + 0.5); }   /* Math.round */
static int floor_log2(double f) {   /* exact floor(log2(f)) for f > 0, via bit inspection */
  u64 b = f64_bits(f); int e = (int)((b >> 52) & 0x7FF);
  if (e == 0) {   /* subnormal double: value = mant * 2^-1074 */
    u64 mant = b & ((1ULL << 52) - 1);
    int msb = 63 - __builtin_clzll(mant);
    return msb - 1074;
  }
  return e - 1023;
}
static double pow2i(int e) {   /* 2^e as a double, e in [-1074, 1023] */
  if (e >= -1022) { u64 b = (u64)(e + 1023) << 52; return bits_f64(b); }
  u64 b = 1ULL << (e + 1074); return bits_f64(b);
}
static double f16_val(u64 b) {
  int h = (int)(b & 0xFFFF), s = h >> 15, e = (h >> 10) & 31, m = h & 1023;
  double v;
  if (e == 0) v = m * pow2i(-24);
  else if (e == 31) v = m ? (0.0 / 0.0) : (1.0 / 0.0);
  else v = (1 + m / 1024.0) * pow2i(e - 15);
  return s ? -v : v;
}
static u64 b16_val(double f) {
  if (f != f) return 0x7E00;
  int s = (f < 0 || (f == 0 && f64_bits(f) >> 63)) ? 0x8000 : 0;
  f = __builtin_fabs(f);
  if (f == 1.0 / 0.0) return (u64)(s | 0x7C00);
  if (f >= 65520) return (u64)(s | 0x7C00);
  if (f < pow2i(-14)) {
    double m = f / pow2i(-24); double r = js_round(m);
    double mm = m;
    if (__builtin_fabs(m - __builtin_trunc(m) - 0.5) < 1e-12) mm = ((i64)__builtin_trunc(m) % 2) ? __builtin_trunc(m) + 1 : __builtin_trunc(m);
    else mm = r;
    return (u64)(s | (u64)mm);
  }
  int e = floor_log2(f); if (pow2i(e) > f) e--; if (pow2i(e + 1) <= f) e++;
  double m = f / pow2i(e) - 1; double mm2 = m * 1024; double r = __builtin_floor(mm2); double fr = mm2 - r;
  if (fr > 0.5 || (fr == 0.5 && ((i64)r & 1))) r++;
  if (r == 0) { /* unreachable guard */ }
  if (r == 1024) { r = 0; e++; }
  if (e + 15 >= 31) return (u64)(s | 0x7C00);
  return (u64)(s | ((e + 15) << 10) | (u64)r);
}
static u64 fmt_get(int es, u64 bits) {   /* returns the FP value's double bits via a tagged union trick: we return double through a global */
  return bits;
}
static double fmt_read(int es, u64 bits) {
  if (es == 64) return bits_f64(bits);
  if (es == 32) return (double)bits_f32((u32)bits);
  return f16_val(bits);
}
static u64 fmt_write(int es, double x) {
  if (es == 64) return f64_bits(x);
  if (es == 32) return f32_bits((float)x);
  return b16_val(x);
}
static u64 fp_imm(int imm8, int N) {
  int E = N == 16 ? 5 : N == 32 ? 8 : 11, F = N - E - 1;
  int sign = (imm8 >> 7) & 1, b6 = (imm8 >> 6) & 1;
  int exp = ((b6 ^ 1) << (E - 1)) | ((b6 ? (1 << (E - 3)) - 1 : 0) << 2) | ((imm8 >> 4) & 3);
  u64 frac = (u64)(imm8 & 15) << (F - 4);
  return ((u64)sign << (N - 1)) | ((u64)exp << F) | frac;
}
static u64 simd_imm(int op, int cmode, int imm8) {
  u64 b = (u64)imm8;
  /* rep(val, es): replicate the es-bit pattern across 64 bits */
  switch (cmode >> 1) {
    case 0: { u64 r = 0; for (int i = 0; i < 2; i++) r |= b << (i * 32); return r; }
    case 1: { u64 r = 0; u64 v = b << 8; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
    case 2: { u64 r = 0; u64 v = b << 16; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
    case 3: { u64 r = 0; u64 v = b << 24; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
    case 4: { u64 r = 0; for (int i = 0; i < 4; i++) r |= b << (i * 16); return r; }
    case 5: { u64 r = 0; u64 v = b << 8; for (int i = 0; i < 4; i++) r |= v << (i * 16); return r; }
    case 6:
      if ((cmode & 1) == 0) { u64 r = 0; u64 v = (b << 8) | 0xFF; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
      { u64 r = 0; u64 v = (b << 16) | 0xFFFF; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
    default:
      if ((cmode & 1) == 0 && op == 0) { u64 r = 0; for (int i = 0; i < 8; i++) r |= b << (i * 8); return r; }
      if ((cmode & 1) == 0 && op == 1) { u64 r = 0; for (int i = 0; i < 8; i++) if ((imm8 >> i) & 1) r |= 0xFFULL << (8 * i); return r; }
      if ((cmode & 1) == 1 && op == 0) { u64 v = fp_imm(imm8, 32); u64 r = 0; for (int i = 0; i < 2; i++) r |= v << (i * 32); return r; }
      return fp_imm(imm8, 64);
  }
}
static u64 fp_to_fixed(double f, int bits, int uns) {   /* simdx toInt(): trunc, saturating, JS-double quirks kept */
  if (f != f) return 0;
  double t = __builtin_trunc(f);
  if (!uns && bits == 64) {
    if (t >= 9223372036854775808.0 || t < -9223372036854775808.0) return 0x8000000000000000ULL;
    return (u64)(i64)t;
  }
  if (uns && bits == 64) {
    if (!(t < 18446744073709551616.0)) return 0;         /* JS: BigInt(2^64) & mask == 0 */
    if (t < 0) return 0;
    return (u64)t;
  }
  double lo = uns ? 0 : -(double)(1ULL << (bits - 1)), hi = uns ? (double)((1ULL << bits) - 1) : (double)((1ULL << (bits - 1)) - 1);
  if (bits == 32) { hi = uns ? 4294967295.0 : 2147483647.0; lo = uns ? 0 : -2147483648.0; }
  if (t < lo) t = lo; if (t > hi) t = hi;
  i64 r = (i64)t;
  return (u64)r & (bits == 64 ? M64 : ((1ULL << bits) - 1));
}

/* ---------------- simdx.js port: returns 1 if handled. Does NOT advance PC (emu.js does). ---------------- */
static void pair_set(u64 *lo, u64 *hi, int i, int es, u64 val) {
  int sh = i * es; u64 m = lane_mask(es);
  if (sh >= 128) return;
  if (sh >= 64) { int s2 = sh - 64; *hi = (*hi & ~(m << s2)) | ((val & m) << s2); }
  else *lo = (*lo & ~(m << sh)) | ((val & m) << sh);
}
static double js_dmax(double x, double y) {   /* Math.max */
  if (x != x || y != y) return 0.0 / 0.0;
  if (x > y) return x; if (y > x) return y;
  return (f64_bits(x) >> 63) && !(f64_bits(y) >> 63) ? y : x;
}
static double js_dmin(double x, double y) {   /* Math.min */
  if (x != x || y != y) return 0.0 / 0.0;
  if (x < y) return x; if (y < x) return y;
  return !(f64_bits(x) >> 63) && (f64_bits(y) >> 63) ? y : x;
}
static int simdx_exec(u32 I) {
  int rd = I & 31, rn = (I >> 5) & 31, rm = (I >> 16) & 31;
  int Q = (I >> 30) & 1, U = (I >> 29) & 1;
  int width = Q ? 128 : 64;
  /* ---- FP three-same ---- */
  if ((I & 0x9F200400) == 0x0E200400 && ((I >> 11) & 0x18) == 0x18) {
    int a = (I >> 23) & 1, sz = (I >> 22) & 1, opc = (I >> 11) & 31;
    int es = sz ? 64 : 32; if (sz && !Q) return 0;
    enum { XADD, XSUB, XMUL, XDIV, XRECPS, XCMGT, XCMGE, XCMEQ, XMLA, XMLS, XADDP, XMAX, XMIN, XNONE } op = XNONE;
    if (!U && !a && opc == 0x1A) op = XADD; else if (!U && a && opc == 0x1A) op = XSUB;
    else if (U && !a && opc == 0x1B) op = XMUL; else if (U && !a && opc == 0x1F) op = XDIV;
    else if (!U && !a && opc == 0x1F) op = XRECPS;
    else if (U && a && opc == 0x1C) op = XCMGT; else if (U && !a && opc == 0x1C) op = XCMGE;
    else if (!U && !a && opc == 0x1C) op = XCMEQ;
    else if (!U && !a && opc == 0x19) op = XMLA; else if (!U && a && opc == 0x19) op = XMLS;
    else if (U && !a && opc == 0x1A) op = XADDP;
    else if (!U && !a && opc == 0x1E) op = XMAX; else if (!U && a && opc == 0x1E) op = XMIN;
    if (op == XNONE) return 0;
    int n = width / es;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      double x = fmt_read(es, lane_get(rn, i, es)), y = fmt_read(es, lane_get(rm, i, es));
      u64 out;
      if (op == XMLA) out = fmt_write(es, fmt_read(es, lane_get(rd, i, es)) + x * y);
      else if (op == XMLS) out = fmt_write(es, fmt_read(es, lane_get(rd, i, es)) - x * y);
      else if (op == XADDP) {
        int src = i < n / 2 ? rn : rm, j = (i % (n / 2)) * 2;
        out = fmt_write(es, fmt_read(es, lane_get(src, j, es)) + fmt_read(es, lane_get(src, j + 1, es)));
      } else if (op == XCMGT) out = x > y ? lane_mask(es) : 0;
      else if (op == XCMGE) out = x >= y ? lane_mask(es) : 0;
      else if (op == XCMEQ) out = x == y ? lane_mask(es) : 0;
      else {
        double r = op == XADD ? x + y : op == XSUB ? x - y : op == XMUL ? x * y : op == XDIV ? x / y
          : op == XRECPS ? 2 - x * y : op == XMAX ? js_dmax(x, y) : js_dmin(x, y);
        out = fmt_write(es, r);
      }
      pair_set(&T0, &T1, i, es, out);
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- FP16 three-same ---- */
  if ((I & 0x9F60C400) == 0x0E400400) {
    int a = (I >> 23) & 1, opc = (I >> 11) & 7, n = width / 16;
    int mode = -1;
    if (!U && !a && opc == 2) mode = 0; else if (!U && a && opc == 2) mode = 1;
    else if (U && !a && opc == 3) mode = 2; else if (U && !a && opc == 7) mode = 3;
    else if (!U && !a && opc == 1) mode = 4; else if (!U && a && opc == 1) mode = 5;
    if (mode < 0) return 0;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      double x = f16_val(lane_get(rn, i, 16)), y = f16_val(lane_get(rm, i, 16)), d = f16_val(lane_get(rd, i, 16));
      double r = mode == 0 ? x + y : mode == 1 ? x - y : mode == 2 ? x * y : mode == 3 ? x / y : mode == 4 ? d + x * y : d - x * y;
      pair_set(&T0, &T1, i, 16, b16_val(r));
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- FP / integer by element ---- */
  if ((I & 0x9F000400) == 0x0F000000) {
    int size = (I >> 22) & 3, L = (I >> 21) & 1, M = (I >> 20) & 1, H = (I >> 11) & 1, opc = (I >> 12) & 15;
    if (!U && (opc == 1 || opc == 5 || opc == 9)) {
      int es, idx, rmm = (rm & 15) | (M << 4);
      if (size == 0) { es = 16; idx = (H << 2) | (L << 1) | M; rmm = rm & 15; }
      else if (size == 2) { es = 32; idx = (H << 1) | L; }
      else if (size == 3 && !L) { es = 64; idx = H; }
      else return 0;
      double e = fmt_read(es, lane_get(rmm, idx, es));
      int n = width / es;
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        double x = fmt_read(es, lane_get(rn, i, es)), d = fmt_read(es, lane_get(rd, i, es));
        double r = opc == 9 ? x * e : opc == 1 ? d + x * e : d - x * e;
        pair_set(&T0, &T1, i, es, fmt_write(es, r));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    if ((opc == 8 && !U) || (opc == 0 && U) || (opc == 4 && U)) {
      int es, idx, rmm = (rm & 15) | (M << 4);
      if (size == 1) { es = 16; idx = (H << 2) | (L << 1) | M; rmm = rm & 15; }
      else if (size == 2) { es = 32; idx = (H << 1) | L; }
      else return 0;
      u64 e = lane_get(rmm, idx, es);
      int n = width / es;
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        u64 p = lane_get(rn, i, es) * e, d = lane_get(rd, i, es);
        pair_set(&T0, &T1, i, es, (opc == 8 ? p : opc == 0 ? d + p : d - p) & lane_mask(es));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    return 0;
  }
  /* ---- FMOV (scalar, immediate) ---- */
  if ((I & 0xFF201FE0) == 0x1E201000) {
    int ft = (I >> 22) & 3, N = ft == 0 ? 32 : ft == 1 ? 64 : ft == 3 ? 16 : 0;
    if (!N) return 0;
    V[rd][0] = fp_imm((I >> 13) & 0xFF, N); V[rd][1] = 0;
    return 1;
  }
  /* ---- SCVTF / UCVTF (scalar, SIMD form) ---- */
  if ((I & 0xDFBFFC00) == 0x5E21D800) {
    int es = ((I >> 22) & 1) ? 64 : 32;
    u64 x = lane_get(rn, 0, es);
    double val = U ? (double)x : (double)sval(x, es);
    V[rd][0] = fmt_write(es, val); V[rd][1] = 0;
    return 1;
  }
  /* ---- SCVTF / UCVTF (vector) ---- */
  if ((I & 0x9FBFFC00) == 0x0E21D800) {
    int es = ((I >> 22) & 1) ? 64 : 32, n = width / es;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      u64 x = lane_get(rn, i, es);
      pair_set(&T0, &T1, i, es, fmt_write(es, U ? (double)x : (double)sval(x, es)));
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- FCVTZS / FCVTZU (scalar, fixed-point -> GPR) ---- */
  if ((I & 0x7F3E0000) == 0x1E180000) {
    int sf = (I >> 31) & 1, ft = (I >> 22) & 3, uns = (I >> 16) & 1, fbits = 64 - ((I >> 10) & 63);
    int N = ft == 0 ? 32 : ft == 1 ? 64 : ft == 3 ? 16 : 0; if (!N) return 0;
    double f = fmt_read(N, lane_get(rn, 0, N)) * pow2i(fbits);
    set_reg(rd, fp_to_fixed(f, sf ? 64 : 32, uns), 0);
    return 1;
  }
  /* ---- SCVTF / UCVTF (scalar, fixed-point from GPR) ---- */
  if ((I & 0x7F3E0000) == 0x1E020000) {
    int sf = (I >> 31) & 1, ft = (I >> 22) & 3, uns = (I >> 16) & 1, fbits = 64 - ((I >> 10) & 63);
    int N = ft == 0 ? 32 : ft == 1 ? 64 : ft == 3 ? 16 : 0; if (!N) return 0;
    u64 x = get_reg(rn, 0) & (sf ? M64 : M32);
    double v = (uns ? (double)x : (double)sval(x, sf ? 64 : 32)) / pow2i(fbits);
    V[rd][0] = fmt_write(N, v); V[rd][1] = 0;
    return 1;
  }
  /* ---- FCVT (scalar precision change) ---- */
  if ((I & 0xFF3E7C00) == 0x1E224000) {
    int ft = (I >> 22) & 3, opc = (I >> 15) & 3;
    int src = ft == 0 ? 32 : ft == 1 ? 64 : ft == 3 ? 16 : 0;
    int dst = opc == 0 ? 32 : opc == 1 ? 64 : opc == 3 ? 16 : 0;
    if (!src || !dst || src == dst) return 0;
    V[rd][0] = fmt_write(dst, fmt_read(src, lane_get(rn, 0, src))); V[rd][1] = 0;
    return 1;
  }
  /* ---- FCVTL ---- */
  if ((I & 0xBFBFFC00) == 0x0E217800) {
    int sz = (I >> 22) & 1, es = sz ? 32 : 16, de = es * 2, n = 64 / es, base = Q ? n : 0;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) pair_set(&T0, &T1, i, de, fmt_write(de, fmt_read(es, lane_get(rn, base + i, es))));
    V[rd][0] = T0; V[rd][1] = T1;
    return 1;
  }
  /* ---- FCVTN ---- */
  if ((I & 0xBFBFFC00) == 0x0E216800) {
    int sz = (I >> 22) & 1, de = sz ? 32 : 16, es = de * 2, n = 64 / de, base = Q ? n : 0;
    u64 T0 = Q ? V[rd][0] : 0, T1 = 0;
    for (int i = 0; i < n; i++) pair_set(&T0, &T1, base + i, de, fmt_write(de, fmt_read(es, lane_get(rn, i, es))));
    V[rd][0] = T0; V[rd][1] = T1;
    return 1;
  }
  /* ---- ZIP / UZP / TRN ---- */
  if ((I & 0xBF208C00) == 0x0E000800) {
    int es = 8 << ((I >> 22) & 3), opc = (I >> 12) & 7, n = width / es, half = n / 2;
    if (es == 64 && !Q) return 0;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      u64 val;
      if (opc == 1 || opc == 5) { int p = opc == 5 ? 1 : 0, j = 2 * i + p; val = j < n ? lane_get(rn, j, es) : lane_get(rm, j - n, es); }
      else if (opc == 2 || opc == 6) { int p = opc == 6 ? 1 : 0, k = (i >> 1) * 2 + p; val = (i & 1) ? lane_get(rm, k, es) : lane_get(rn, k, es); }
      else if (opc == 3 || opc == 7) { int base = opc == 7 ? half : 0, k = base + (i >> 1); val = (i & 1) ? lane_get(rm, k, es) : lane_get(rn, k, es); }
      else return 0;
      pair_set(&T0, &T1, i, es, val);
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- INS (element) ---- */
  if ((I & 0xFFE08400) == 0x6E000400) {
    int imm5 = (I >> 16) & 31, imm4 = (I >> 11) & 15;
    if (!imm5) return 0;
    int sz = 31 - __builtin_clz(imm5 & -imm5);
    if (sz > 3) return 0;
    int es = 8 << sz;
    lane_set(rd, imm5 >> (sz + 1), es, lane_get(rn, imm4 >> sz, es));
    return 1;
  }
  /* ---- SMOV ---- */
  if ((I & 0xBFE0FC00) == 0x0E002C00) {
    int imm5 = (I >> 16) & 31;
    if (!imm5) return 0;
    int sz = 31 - __builtin_clz(imm5 & -imm5);
    if (sz > 2) return 0;
    int es = 8 << sz;
    i64 x = sval(lane_get(rn, imm5 >> (sz + 1), es), es);
    set_reg(rd, (u64)x & (Q ? M64 : M32), 0);
    return 1;
  }
  /* ---- XTN ---- */
  if ((I & 0xBF3FFC00) == 0x0E212800) {
    int de = 8 << ((I >> 22) & 3), es = de * 2, n = 64 / de, base = Q ? n : 0;
    if (de == 64) return 0;
    u64 T0 = Q ? V[rd][0] : 0, T1 = 0;
    for (int i = 0; i < n; i++) pair_set(&T0, &T1, base + i, de, lane_get(rn, i, es) & lane_mask(de));
    V[rd][0] = T0; V[rd][1] = T1;
    return 1;
  }
  /* ---- NOT / MVN ---- */
  if ((I & 0xBFFFFC00) == 0x2E205800) {
    V[rd][0] = ~V[rn][0]; V[rd][1] = Q ? ~V[rn][1] : 0;
    return 1;
  }
  /* ---- REV64 ---- */
  if ((I & 0xBF3FFC00) == 0x0E200800) {
    int es = 8 << ((I >> 22) & 3); if (es == 64) return 0;
    int per = 64 / es, n = width / es;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      int blk = i / per, j = blk * per + (per - 1 - (i % per));
      pair_set(&T0, &T1, i, es, lane_get(rn, j, es));
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- modified immediate (MOVI/MVNI/ORR/BIC vector/FMOV vector) ---- */
  if ((I & 0x9FF80400) == 0x0F000400) {
    int op = (I >> 29) & 1, cmode = (I >> 12) & 15, o2 = (I >> 11) & 1;
    if (o2) return 0;
    int imm8 = (((I >> 16) & 7) << 5) | ((I >> 5) & 31);
    if (op == 1 && cmode == 15 && !Q) return 0;
    u64 imm = simd_imm(op, cmode, imm8);
    int isOrrBic = cmode < 12 && (cmode & 1);
    u64 R0, R1;
    if (isOrrBic) { R0 = op ? (V[rd][0] & ~imm) : (V[rd][0] | imm); R1 = op ? (V[rd][1] & ~imm) : (V[rd][1] | imm); }
    else if (op == 1 && cmode != 14 && cmode != 15) { R0 = ~imm; R1 = ~imm; }
    else { R0 = imm; R1 = imm; }
    V[rd][0] = R0; V[rd][1] = Q ? R1 : 0;
    return 1;
  }
  /* ---- SADDLP / UADDLP / SADALP / UADALP ---- */
  if ((I & 0x9F3FBC00) == 0x0E202800) {
    int es = 8 << ((I >> 22) & 3), de = es * 2, acc = (I >> 14) & 1, n = width / de;
    if (es == 64) return 0;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      i64 s = (U ? (i64)lane_get(rn, 2 * i, es) : sval(lane_get(rn, 2 * i, es), es))
            + (U ? (i64)lane_get(rn, 2 * i + 1, es) : sval(lane_get(rn, 2 * i + 1, es), es));
      u64 sv = (u64)s + (acc ? lane_get(rd, i, de) : 0);
      pair_set(&T0, &T1, i, de, sv & lane_mask(de));
    }
    V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    return 1;
  }
  /* ---- three-different ---- */
  if ((I & 0x9F200C00) == 0x0E200000) {
    int es = 8 << ((I >> 22) & 3), de = es * 2, opc = (I >> 12) & 15, n = 64 / es, base = Q ? n : 0;
    if (es == 64) return 0;
    if (opc == 4 || opc == 6) {   /* ADDHN / SUBHN (+rounding when U) */
      int ne = es;
      u64 T0 = Q ? V[rd][0] : 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        __int128 s = opc == 4 ? (__int128)lane_get(rn, i, de) + (__int128)lane_get(rm, i, de)
                              : (__int128)lane_get(rn, i, de) - (__int128)lane_get(rm, i, de);
        if (U) s += (__int128)1 << (ne - 1);
        pair_set(&T0, &T1, base + i, ne, (u64)(s >> ne) & lane_mask(ne));
      }
      V[rd][0] = T0; V[rd][1] = T1;
      return 1;
    }
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      i64 b = U ? (i64)lane_get(rm, base + i, es) : sval(lane_get(rm, base + i, es), es);
      i64 aw, d = (i64)lane_get(rd, i, de);
      if (opc == 1 || opc == 3) aw = (i64)lane_get(rn, i, de);
      else aw = U ? (i64)lane_get(rn, base + i, es) : sval(lane_get(rn, base + i, es), es);
      u64 s;
      if (opc == 0 || opc == 1) s = (u64)(aw + b);
      else if (opc == 2 || opc == 3) s = (u64)(aw - b);
      else if (opc == 7) s = (u64)(aw > b ? aw - b : b - aw);
      else if (opc == 5) s = (u64)(d + (aw > b ? aw - b : b - aw));
      else if (opc == 8) s = (u64)(d + (i64)((u64)aw * (u64)b));
      else if (opc == 10) s = (u64)(d - (i64)((u64)aw * (u64)b));
      else if (opc == 12) s = (u64)aw * (u64)b;
      else return 0;
      pair_set(&T0, &T1, i, de, s & lane_mask(de));
    }
    V[rd][0] = T0; V[rd][1] = T1;
    return 1;
  }
  /* ---- pairwise / misc three-same ---- */
  if ((I & 0x9F200400) == 0x0E200400) {
    int es = 8 << ((I >> 22) & 3), opc = (I >> 11) & 31, n = width / es, half = n / 2;
    if (es == 64 && !Q) return 0;
    if (opc == 0x17 && !U) {   /* ADDP */
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        int src = i < half ? rn : rm, j = (i % half) * 2;
        i64 r = (U ? (i64)lane_get(src, j, es) : sval(lane_get(src, j, es), es)) + (U ? (i64)lane_get(src, j + 1, es) : sval(lane_get(src, j + 1, es), es));
        pair_set(&T0, &T1, i, es, (u64)r & lane_mask(es));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    if (opc == 0x15 || opc == 0x14) {   /* MINP / MAXP */
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        int src = i < half ? rn : rm, j = (i % half) * 2;
        i64 a = U ? (i64)lane_get(src, j, es) : sval(lane_get(src, j, es), es);
        i64 b = U ? (i64)lane_get(src, j + 1, es) : sval(lane_get(src, j + 1, es), es);
        i64 r = opc == 0x15 ? (a < b ? a : b) : (a > b ? a : b);
        pair_set(&T0, &T1, i, es, (u64)r & lane_mask(es));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    if (opc == 0x00) {   /* HADD */
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        u64 r;
        if (U) r = (lane_get(rn, i, es) + lane_get(rm, i, es)) >> 1;
        else r = (u64)((sval(lane_get(rn, i, es), es) + sval(lane_get(rm, i, es), es)) >> 1);
        pair_set(&T0, &T1, i, es, r & lane_mask(es));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    if (opc == 0x0F) {   /* ABA */
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < n; i++) {
        i64 a = U ? (i64)lane_get(rn, i, es) : sval(lane_get(rn, i, es), es);
        i64 b = U ? (i64)lane_get(rm, i, es) : sval(lane_get(rm, i, es), es);
        u64 r = lane_get(rd, i, es) + (u64)(a > b ? a - b : b - a);
        pair_set(&T0, &T1, i, es, r & lane_mask(es));
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      return 1;
    }
    return 0;
  }
  /* ---- scalar D ---- */
  if ((I & 0xFFE0FC00) == 0x5EE08400) { V[rd][0] = V[rn][0] + V[rm][0]; V[rd][1] = 0; return 1; }
  if ((I & 0xFFC0FC00) == 0x5F405400) {
    int sh = ((I >> 16) & 0x7F) - 64;
    V[rd][0] = sh >= 0 ? (V[rn][0] << sh) : (V[rn][0] >> (-sh));
    V[rd][1] = 0;
    return 1;
  }
  return 0;
}

/* ---------------- stepBody (emu.js): returns 1 = ok, 0 = stop ---------------- */
#define CHK() do { if (G_THROW) return 0; } while (0)
static int step_body_rest(u32 I, int rd, int rn, int rm, int sf);
static int trap2(const char *kind, const char *info) {
  STATUS = 2;
  TRAPINFO[0] = 0; ts_cat(TRAPINFO, kind); ts_cat(TRAPINFO, " at PC 0x"); ts_hex(TRAPINFO, PC);
  if (info) { ts_cat(TRAPINFO, " ("); ts_cat(TRAPINFO, info); ts_cat(TRAPINFO, ")"); }
  return 0;
}
static void gxf_swap_all(void) {
  for (int i = 0; i < 5; i++) { u32 k = gxf_keys[i]; u64 a = sr_get(k); sr_set(k, gxf_get(k)); gxf_set(k, a); }
}
static int step_body(u32 forced_insn, int has_forced) {
  PC_RING[PC_RING_IDX++ & 63] = PC;
  u32 I;
  if (has_forced) I = forced_insn;
  else {
    int ok;
    I = fetch_insn(&ok);
    if (!ok) return 0;
  }
  if (STATUS == 2) return 0;
  ICOUNT++;
  u64 nextPc = PC + 4;
  int rd = I & 31, rn = (I >> 5) & 31, rm = (I >> 16) & 31;
  int sf = (I >> 31) & 1;
  /* GXF GENTER / GEXIT (exact encodings; other 0x0020xxxx are AMX no-ops) */
  if (I == 0x00201420 || I == 0x00201400) {
    int enter = I == 0x00201420;
    if (enter == INGL) {
      char info[96]; info[0] = 0;
      ts_cat(info, enter ? "GENTER while in GL1" : "GEXIT while not in GL1");
      ts_cat(info, " at PC 0x"); ts_hex(info, PC);
      return trap2("GXF", info);
    }
    gxf_swap_all();
    INGL = enter;
    if (enter) {
      u64 nzcv = ((u64)fN << 31) | ((u64)fZ << 30) | ((u64)fC << 29) | ((u64)fV << 28);
      u64 panBit = (sr_get(SR(3,0,4,2,3)) & 1) << 22;
      sr_set(SR(3,0,4,0,1), nextPc);
      sr_set(SR(3,0,4,0,0), nzcv | panBit | DAIF | (SPSEL ? 5 : 4));
      set_spsel(1); DAIF = 0x3C0;
      GXFENTERS++;
      PC = sr_get(SR(3,6,15,8,1)) & ~3ULL;
      if (PC == 0) return trap2("GXF", "GENTER with GXF_ENTER_EL1 unset");
    } else {
      u64 spsr = gxf_get(SR(3,0,4,0,0));
      fN = (int)((spsr >> 31) & 1); fZ = (int)((spsr >> 30) & 1); fC = (int)((spsr >> 29) & 1); fV = (int)((spsr >> 28) & 1);
      sr_set(SR(3,0,4,2,3), (spsr >> 22) & 1);
      set_spsel((int)(spsr & 1)); DAIF = spsr & 0x3C0;
      CUREL = (spsr & 0xF) == 0 ? 0 : 1;
      PC = gxf_get(SR(3,0,4,0,1));
    }
    return 1;
  }
  if ((I & 0xFFFE0000) == 0x00200000) { PC = nextPc; return 1; }
  if ((I & 0xFFE0001F) == 0xD4400000) { STATUS = 1; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "HLT at PC 0x"); ts_hex(TRAPINFO, PC); return 0; }
  if ((I & 0xFFE0001F) == 0xD4200000) { STATUS = 1; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "BRK #"); ts_dec(TRAPINFO, (I >> 5) & 0xFFFF); ts_cat(TRAPINFO, " at PC 0x"); ts_hex(TRAPINFO, PC); return 0; }
  if ((I & 0xFFE0001F) == 0xD4000001) {   /* SVC */
    int imm = (I >> 5) & 0xFFFF;
    if (deliver_svc(imm, nextPc)) return 1;
    char info[24]; info[0] = 0; ts_cat(info, "#"); ts_dec(info, imm);
    return trap2("SVC", info);
  }
  if (I == 0xD69F03E0 || I == 0xD69F0BFF || I == 0xD69F0FFF) {   /* ERET / ERETAA / ERETAB */
    u64 spsr = sr_get(SR(3,0,4,0,0));
    fN = (int)((spsr >> 31) & 1); fZ = (int)((spsr >> 30) & 1); fC = (int)((spsr >> 29) & 1); fV = (int)((spsr >> 28) & 1);
    sr_set(SR(3,0,4,2,3), (spsr >> 22) & 1);
    set_spsel((int)(spsr & 1));
    CUREL = (spsr & 0xF) == 0 ? 0 : 1;
    DAIF = spsr & 0x3C0;
    PC = sr_get(SR(3,0,4,0,1));
    return 1;
  }
  if (I == 0xD50323BF || I == 0xD50323FF || I == 0xD503239F || I == 0xD50323DF || I == 0xD50320FF) { X[30] = pac_strip(X[30]); PC = nextPc; return 1; }
  if (I == 0xD503219F || I == 0xD50321DF) { X[17] = pac_strip(X[17]); PC = nextPc; return 1; }
  if ((I & 0xFFFFF000) == 0xD5032000) {   /* HINT space */
    if (((I >> 5) & 0x7F) == 3) {         /* WFI */
      if (IRQPIN || (double)(ICOUNT + IDLESKIP) >= FIREATVT) { PC = nextPc; return 1; }
      if (FIREATVT != 1.0 / 0.0) { IDLESKIP = (u64)FIREATVT - ICOUNT; PC = nextPc; return 1; }
      STATUS = 4; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "WFI at PC 0x"); ts_hex(TRAPINFO, PC);
      ts_cat(TRAPINFO, " \xe2\x80\x94 CPU idle, no interrupt source armed");
      return 0;
    }
    PC = nextPc; return 1;
  }
  /* NOTE: emu.js's barrier mask (0xFFF0F000 vs 0xD5033000) never matches — DSB/DMB/ISB
     fall into the SYS block below and are filed as sysreg writes there. Kept faithful. */
  if ((I & 0xFFC00000) == 0xD5000000) {                            /* MSR/MRS + SYS */
    int L = (I >> 21) & 1, op0 = (I >> 19) & 3, op1 = (I >> 16) & 7;
    int crn = (I >> 12) & 15, crm = (I >> 8) & 15, op2 = (I >> 5) & 7;
    if (!L && crn == 7) {
      if (crm == 4 && op2 == 1) {                                  /* DC ZVA */
        u64 a = get_reg(rd, 0) & ~(u64)(ZVASIZE - 1);
        for (int i = 0; i < ZVASIZE; i += 8) { write_mem(a + i, 0, 8); CHK(); }
      } else if (crm == 8 || crm == 9 || ((crm == 10 || crm == 11) && op2 <= 1)) {   /* AT */
        u64 va = get_reg(rd, 0);
        QUIETWALK = 1; u64 pa = walk_tables(va); int wf = WALK_FAILED; QUIETWALK = 0;
        if (wf) sr_set(SR(3,0,7,4,0), 1 | ((u64)(0x04 + LASTWALKLEVEL) << 1));
        else sr_set(SR(3,0,7,4,0), pa & ~0xFFFULL);
      }
      PC = nextPc; return 1;
    }
    if (!L && crn == 8) { flush_tlb(); PC = nextPc; return 1; }    /* TLBI */
    if (!L && op0 == 0 && crn == 4 && op1 == 3 && (op2 == 6 || op2 == 7)) {
      if (op2 == 6) DAIF |= (u64)crm << 6; else DAIF &= ~((u64)crm << 6);
      PC = nextPc; return 1;
    }
    if (!L && op0 == 0 && crn == 4 && op1 == 0 && op2 == 5) { set_spsel(crm & 1); PC = nextPc; return 1; }
    if (!L && op0 == 0 && crn == 4 && op1 == 0 && op2 == 4) { sr_set(SR(3,0,4,2,3), crm & 1); PC = nextPc; return 1; }
    if (L) set_reg(rd, mrs(op0, op1, crn, crm, op2), 0);
    else msr(op0, op1, crn, crm, op2, get_reg(rd, 0));
    PC = nextPc; return 1;
  }
  if (simdx_exec(I)) { PC = nextPc; return 1; }
  return step_body_rest(I, rd, rn, rm, sf);
}

/* ---------------- stepBody rest: emu.js AdvSIMD/FP blocks + integer core ---------------- */
static i64 sext_imm(u32 v, int bits) {   /* JS: imm |= ~mask sign extension, as signed value */
  if ((v >> (bits - 1)) & 1) return (i64)v - (1LL << bits);
  return (i64)v;
}
static u64 clmul64(u64 a, u64 b, u64 *hi_out) {   /* carryless multiply, 128-bit result */
  unsigned __int128 r = 0, aa = a;
  while (b) { if (b & 1) r ^= aa; aa <<= 1; b >>= 1; }
  *hi_out = (u64)(r >> 64);
  return (u64)r;
}
static double js_round_mode(double x, int mode);
static int step_body_rest(u32 I, int rd, int rn, int rm, int sf) {
  u64 nextPc = PC + 4;
  int bits = sf ? 64 : 32;
  u64 wmask = sf ? M64 : M32;
  /* LDR (literal, SIMD&FP) */
  if ((I & 0x3F000000) == 0x1C000000) {
    int opc = (I >> 30) & 3;
    if (opc == 3) return undef(I);
    int bytes = opc == 0 ? 4 : opc == 1 ? 8 : 16;
    i64 imm = sext_imm((I >> 5) & 0x7FFFF, 19);
    u64 lo, hi;
    read_v2(PC + (u64)(imm * 4), bytes, &lo, &hi); CHK();
    V[rd][0] = lo; V[rd][1] = hi;
    PC = nextPc; return 1;
  }
  /* LDR / STR (SIMD&FP), single register */
  if ((I & 0x3F000000) == 0x3C000000 || (I & 0x3F000000) == 0x3D000000) {
    int size = (I >> 30) & 3, opc = (I >> 22) & 3;
    int bytes = (size == 0 && opc >= 2) ? 16 : (1 << size);
    int isLoad = (opc & 1) == 1;
    u64 base = get_reg(rn, 1);
    u64 addr; int has_wb = 0; u64 wb = 0;
    if ((I & 0x3F000000) == 0x3C000000 && (I & 0x00200C00) == 0x00200800) {   /* register offset */
      int rm2 = (I >> 16) & 31, opt = (I >> 13) & 7, sh = (I >> 12) & 1;
      u64 off = get_reg(rm2, 0);
      if (opt == 2) off &= M32;
      else if (opt == 6) off = (u64)sval(off & M32, 32);
      if (sh) off <<= (bytes == 16 ? 4 : size);
      addr = base + off;
    } else if ((I & 0x3F000000) == 0x3D000000) {                            /* unsigned offset */
      addr = base + (u64)((I >> 10) & 0xFFF) * bytes;
    } else {                                                                 /* unscaled / post / pre */
      i64 imm = sext_imm((I >> 12) & 0x1FF, 9);
      int mode = (I >> 10) & 3;
      if (mode == 0) addr = base + imm;
      else if (mode == 1) { addr = base; wb = base + imm; has_wb = 1; }
      else if (mode == 3) { addr = base + imm; wb = addr; has_wb = 1; }
      else return undef(I);
    }
    if (isLoad) { u64 lo, hi; read_v2(addr, bytes, &lo, &hi); CHK(); V[rd][0] = lo; V[rd][1] = hi; }
    else { write_v2(addr, V[rd][0], V[rd][1], bytes); CHK(); }
    if (has_wb) set_reg(rn, wb, 1);
    PC = nextPc; return 1;
  }
  /* LDP / STP (SIMD&FP) + LDNP / STNP */
  if ((I & 0x3A000000) == 0x28000000 && ((I >> 26) & 1) == 1) {
    int opc = (I >> 30) & 3;
    if (opc == 3) return undef(I);
    int size = opc == 0 ? 4 : opc == 1 ? 8 : 16;
    int L = (I >> 22) & 1, mode = (I >> 23) & 7;
    int rt2 = (I >> 10) & 31;
    i64 imm = sext_imm((I >> 15) & 0x7F, 7) * size;
    u64 base = get_reg(rn, 1);
    u64 addr;
    if (mode == 2 || mode == 0) addr = base + imm;
    else if (mode == 3 || mode == 1 || mode == 6 || mode == 7) addr = base + imm;
    else return undef(I);
    int isPre = mode == 3 || mode == 7, isPost = mode == 1 || mode == 5;
    u64 a0 = isPost ? base : addr;
    if (L) {
      u64 lo, hi; read_v2(a0, size, &lo, &hi); V[rd][0] = lo; V[rd][1] = hi; CHK();
      read_v2(a0 + size, size, &lo, &hi); V[rt2][0] = lo; V[rt2][1] = hi; CHK();
    } else {
      write_v2(a0, V[rd][0], V[rd][1], size); CHK();
      write_v2(a0 + size, V[rt2][0], V[rt2][1], size); CHK();
    }
    if (isPre || isPost) set_reg(rn, addr, 1);
    PC = nextPc; return 1;
  }
  /* MOVI / MVNI (emu.js form) */
  if ((I & 0x9F000000) == 0x0F000000 && ((I >> 19) & 0x1F) == 0 && ((I >> 10) & 1) == 1) {
    int Q = (I >> 30) & 1, cmode = (I >> 12) & 0xF;
    int imm8 = (((I >> 16) & 7) << 5) | ((I >> 5) & 31);
    u64 val0, val1;
    if (cmode == 0xE || cmode == 0xC) {
      val0 = 0; for (int i = 0; i < 8; i++) val0 |= (u64)imm8 << (i * 8); val1 = val0;
    } else if (cmode == 0xF) {
      val0 = 0; for (int j = 0; j < 8; j++) if ((imm8 >> j) & 1) val0 |= 0xFFULL << (j * 8);
      val1 = val0;
    } else if ((cmode & 0x8) == 0) {
      u64 e = (u64)imm8 << (((cmode >> 1) & 3) * 8);
      val0 = e | (e << 32); val1 = val0;
    } else if ((cmode & 0xE) == 0x8) {
      u64 e = (u64)imm8 << ((cmode & 1) * 8);
      val0 = 0; for (int i = 0; i < 4; i++) val0 |= e << (i * 16);
      val1 = val0;
    } else return undef(I);
    if (cmode != 0xE && ((I >> 29) & 1) == 1) { val0 = ~val0; val1 = ~val1; }
    V[rd][0] = val0; V[rd][1] = Q ? val1 : 0;
    PC = nextPc; return 1;
  }
  /* Advanced SIMD shift by immediate */
  if ((I & 0x9F000000) == 0x0F000000 && ((I >> 19) & 0xF) != 0 && ((I >> 10) & 1) == 1) {
    int U = (I >> 29) & 1, Q = (I >> 30) & 1;
    int immh = (I >> 19) & 0xF, imm = (I >> 16) & 0x7F, opc = (I >> 11) & 0x1F;
    int esize = immh >= 8 ? 64 : immh >= 4 ? 32 : immh >= 2 ? 16 : 8;
    u64 em = lane_mask(esize);
    int handled = 1;
    u64 T0 = 0, T1 = 0;
    if (opc == 0 || opc == 2 || opc == 4 || opc == 6 || opc == 8) {
      int s = 2 * esize - imm;
      u64 round = 1ULL << (s - 1);
      int lanes = (Q ? 128 : 64) / esize;
      for (int i = 0; i < lanes; i++) {
        u64 a = lane_get(rn, i, esize), d = lane_get(rd, i, esize);
        i64 sa = sval(a, esize);
        u64 shU = s >= 64 ? 0 : (a >> s);
        u64 shS = (u64)((__int128)sa >> s) & em;
        u64 shUR = (u64)(((unsigned __int128)a + round) >> s);
        u64 shSR = (u64)(((__int128)sa + (__int128)round) >> s) & em;
        u64 out;
        if (opc == 0) out = U ? shU : shS;
        else if (opc == 2) out = (d + (U ? shU : shS)) & em;
        else if (opc == 4) out = U ? shUR : shSR;
        else if (opc == 6) out = (d + (U ? shUR : shSR)) & em;
        else out = (d & (em ^ ((s == esize ? 0 : ((1ULL << (esize - s)) - 1))))) | shU;   /* SRI */
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    } else if (opc == 10 || opc == 12 || opc == 14) {
      int s = imm - esize;
      int lanes = (Q ? 128 : 64) / esize;
      for (int i = 0; i < lanes; i++) {
        u64 a = lane_get(rn, i, esize), d = lane_get(rd, i, esize);
        i64 sa = sval(a, esize);
        u64 out;
        if (opc == 10 && !U) out = (s >= 64 ? 0 : (a << s)) & em;
        else if (opc == 10) out = (d & ((s == 0) ? 0 : ((1ULL << s) - 1))) | ((s >= 64 ? 0 : (a << s)) & em);   /* SLI */
        else if (opc == 12 && U) { __int128 x = (__int128)sa << s; out = x < 0 ? 0 : x > (i128)em ? em : (u64)x; }
        else if (opc == 14 && !U) { __int128 x = (__int128)sa << s; i64 lo2 = -(1LL << (esize - 1)), hi2 = (1LL << (esize - 1)) - 1; if (esize == 64) { lo2 = (i64)0x8000000000000000ULL; hi2 = (i64)0x7FFFFFFFFFFFFFFFULL; } out = (x < lo2 ? (u64)lo2 : x > hi2 ? (u64)hi2 : (u64)x) & em; }
        else if (opc == 14 && U) { unsigned __int128 x = (unsigned __int128)a << s; out = x > em ? em : (u64)x; }
        else return undef(I);
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
    } else if (opc >= 16 && opc <= 19) {
      int s = 2 * esize - imm, sb = 2 * esize;
      u64 sem_mask = sb == 128 ? M64 : ((1ULL << sb) - 1); (void)sem_mask;
      unsigned __int128 round = (unsigned __int128)1 << (s - 1);
      int lanes = 64 / esize, srcLanes = Q ? 2 * lanes : lanes;
      u64 H0 = 0, H1 = 0;
      unsigned __int128 full = (unsigned __int128)V[rn][0] | ((unsigned __int128)V[rn][1] << 64);
      for (int i = 0; i < srcLanes; i++) {
        /* source lane of 2*esize bits at bit offset i*2*esize (JS reads 0 beyond the register) */
        int sh = i * 2 * esize;
        unsigned __int128 a = sh >= 128 ? 0 : ((full >> sh) & (sb == 128 ? ~(unsigned __int128)0 : (((unsigned __int128)1 << sb) - 1)));
        __int128 sv = (__int128)a;
        if (sb < 128 && ((a >> (sb - 1)) & 1)) sv = (__int128)(a - (((unsigned __int128)1 << sb)));
        u64 out;
        i64 signB = esize == 64 ? (i64)0x8000000000000000ULL : (1LL << (esize - 1));
        if (opc == 16 && !U) out = (u64)(a >> s) & em;
        else if (opc == 16) { __int128 x = sv >> s; out = x < 0 ? 0 : x > (i128)em ? em : (u64)x; }
        else if (opc == 17 && !U) out = (u64)((a + round) >> s) & em;
        else if (opc == 17) { __int128 x = (sv + (__int128)round) >> s; out = x < 0 ? 0 : x > (i128)em ? em : (u64)x; }
        else if (opc == 18 && !U) { __int128 x = sv >> s; out = (u64)(x < -(__int128)signB ? -(__int128)signB : x > (__int128)signB - 1 ? (__int128)signB - 1 : x) & em; }
        else if (opc == 18) { unsigned __int128 x = a >> s; out = x > em ? em : (u64)x; }
        else if (!U) { __int128 x = (sv + (__int128)round) >> s; out = (u64)(x < -(__int128)signB ? -(__int128)signB : x > (__int128)signB - 1 ? (__int128)signB - 1 : x) & em; }
        else { unsigned __int128 x = (a + round) >> s; out = x > em ? em : (u64)x; }
        pair_set(&H0, &H1, i, esize, out);
      }
      if (Q) { V[rd][1] = H0; /* low half preserved */ }
      else { V[rd][0] = H0; V[rd][1] = 0; }
      (void)handled;
    } else if (opc == 20) {
      int s = imm - esize;
      int lanes = 64 / esize, off = Q ? 64 : 0;
      u64 T0b = 0, T1b = 0;
      for (int i = 0; i < lanes; i++) {
        int sh = off + i * esize;
        u64 a = sh >= 64 ? (V[rn][1] >> (sh - 64)) & em : (V[rn][0] >> sh) & em;
        unsigned __int128 dem = (2 * esize >= 128) ? ~(unsigned __int128)0 : (((unsigned __int128)1 << (2 * esize)) - 1);
        unsigned __int128 x = U ? (unsigned __int128)a : (unsigned __int128)(__int128)sval(a, esize);
        x = (x << s) & dem;
        int dsh = i * 2 * esize;
        if (dsh >= 64) T1b |= (u64)x << (dsh - 64);
        else { T0b |= (u64)x << dsh; if (dsh + 2 * esize > 64) T1b |= (u64)(x >> (64 - dsh)); }
      }
      V[rd][0] = T0b; V[rd][1] = T1b;
    } else return undef(I);
    PC = nextPc; return 1;
  }

  /* Load/store MULTIPLE structures */
  if ((I & 0xBF000000) == 0x0C000000 && ((I >> 21) & 1) == 0) {
    int L = (I >> 22) & 1, post = (I >> 23) & 1;
    int rm2 = (I >> 16) & 31, opc = (I >> 12) & 0xF, size = (I >> 10) & 3;
    int nregs = (opc == 0 || opc == 2) ? 4 : (opc == 4 || opc == 6) ? 3 : opc == 7 ? 1 : 2;
    int nstruct = opc == 0 ? 4 : opc == 4 ? 3 : opc == 8 ? 2 : 1;
    int Q = (I >> 30) & 1, esize = 8 << size, ebytes = esize / 8;
    int lanes = (Q ? 128 : 64) / esize;
    u64 em = lane_mask(esize);
    if (size == 3 && !Q && nregs > 1) return undef(I);
    u64 addr = get_reg(rn, 1);
    u64 total = (u64)(nregs * lanes * ebytes);
    if (L) {
      u64 nv[4][2] = {{0,0},{0,0},{0,0},{0,0}};
      for (int j = 0; j < lanes; j++) for (int i = 0; i < nregs; i++) {
        u64 a2 = addr + (u64)(nstruct == 1 ? i * lanes + j : j * nstruct + i) * ebytes;
        u64 lo, hi; read_v2(a2, ebytes, &lo, &hi); CHK();
        pair_set(&nv[i][0], &nv[i][1], j, esize, lo & em);
      }
      for (int i = 0; i < nregs; i++) { V[(rd + i) & 31][0] = nv[i][0]; V[(rd + i) & 31][1] = nv[i][1]; }
    } else {
      for (int j = 0; j < lanes; j++) for (int i = 0; i < nregs; i++) {
        u64 a2 = addr + (u64)(nstruct == 1 ? i * lanes + j : j * nstruct + i) * ebytes;
        write_v2(a2, lane_get((rd + i) & 31, j, esize) & em, 0, ebytes); CHK();
      }
    }
    if (post) set_reg(rn, addr + (rm2 == 31 ? total : get_reg(rm2, 0)), 1);
    PC = nextPc; return 1;
  }
  /* three-same LOGICAL */
  if ((I & 0x9F000000) == 0x0E000000 && (I & 0xF800) == 0x1800 && ((I >> 21) & 1) == 1) {
    int U = (I >> 29) & 1, sel = (I >> 22) & 3, Q = (I >> 30) & 1;
    u64 a0 = V[rn][0], a1 = V[rn][1], b0 = V[rm][0], b1 = V[rm][1], d0 = V[rd][0], d1 = V[rd][1];
    u64 r0, r1;
    if (!U) {
      r0 = sel == 0 ? a0 & b0 : sel == 1 ? a0 & ~b0 : sel == 2 ? a0 | b0 : a0 | ~b0;
      r1 = sel == 0 ? a1 & b1 : sel == 1 ? a1 & ~b1 : sel == 2 ? a1 | b1 : a1 | ~b1;
    } else {
      r0 = sel == 0 ? a0 ^ b0 : sel == 1 ? (a0 & b0) | (d0 & ~b0) : sel == 2 ? (d0 & a0) | (~d0 & b0) : (a0 & ~b0) | (d0 & b0);
      r1 = sel == 0 ? a1 ^ b1 : sel == 1 ? (a1 & b1) | (d1 & ~b1) : sel == 2 ? (d1 & a1) | (~d1 & b1) : (a1 & ~b1) | (d1 & b1);
    }
    V[rd][0] = r0; V[rd][1] = Q ? r1 : 0;
    PC = nextPc; return 1;
  }
  /* ADD / SUB (vector) */
  if ((I & 0x9F000000) == 0x0E000000 && (I & 0xF800) == 0x8000 && ((I >> 21) & 1) == 1) {
    int U = (I >> 29) & 1, size = (I >> 22) & 3, Q = (I >> 30) & 1;
    int esize = 8 << size, lanes = (Q ? 128 : 64) / esize;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < lanes; i++) {
      u64 a = lane_get(rn, i, esize), b = lane_get(rm, i, esize);
      pair_set(&T0, &T1, i, esize, (U ? a - b : a + b) & lane_mask(esize));
    }
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* three-same compares / min / max / abs-diff / multiply */
  if ((I & 0x9F000000) == 0x0E000000 && ((I >> 21) & 1) == 1) {
    int opc = (I >> 10) & 0x3F;
    if (opc == 13 || opc == 15 || opc == 25 || opc == 27 || opc == 29 || opc == 35 || opc == 37 || opc == 39) {
      int U = (I >> 29) & 1, size = (I >> 22) & 3, Q = (I >> 30) & 1;
      int esize = 8 << size, lanes = (Q ? 128 : 64) / esize;
      u64 em = lane_mask(esize);
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < lanes; i++) {
        u64 a = lane_get(rn, i, esize), b = lane_get(rm, i, esize);
        i64 sa = sval(a, esize), sb = sval(b, esize);
        u64 out;
        if (opc == 13) out = (U ? a > b : sa > sb) ? em : 0;
        else if (opc == 15) out = (U ? a >= b : sa >= sb) ? em : 0;
        else if (opc == 35) out = (U ? a == b : (a & b) != 0) ? em : 0;
        else if (opc == 25) out = U ? (a > b ? a : b) : (sa > sb ? a : b);
        else if (opc == 27) out = U ? (a < b ? a : b) : (sa < sb ? a : b);
        else if (opc == 29) { i64 d = U ? (i64)(a > b ? a - b : b - a) : (sa - sb); out = (u64)(d < 0 ? -d : d) & em; }
        else if (opc == 37) { u64 cur = lane_get(rd, i, esize); out = (U ? cur - a * b : cur + a * b) & em; }
        else out = (a * b) & em;
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      PC = nextPc; return 1;
    }
  }
  /* three-same SHIFT BY REGISTER */
  if ((I & 0x9F000000) == 0x0E000000 && ((I >> 21) & 1) == 1 && ((I >> 10) & 1) == 1) {
    int opc5 = (I >> 11) & 0x1F;
    if (opc5 >= 8 && opc5 <= 11) {
      int U = (I >> 29) & 1, size = (I >> 22) & 3, Q = (I >> 30) & 1;
      int esize = 8 << size, lanes = (Q ? 128 : 64) / esize;
      u64 em = lane_mask(esize);
      int sat = opc5 == 9 || opc5 == 11, rnd = opc5 == 10 || opc5 == 11;
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < lanes; i++) {
        u64 a = lane_get(rn, i, esize), b = lane_get(rm, i, esize);
        int sb = (int)(b & 0xFF); if (sb >= 128) sb -= 256;
        i64 sa = sval(a, esize);
        u64 out;
        if (sb >= 0) {
          if (!sat) out = (sb >= 64 ? 0 : (a << sb)) & em;
          else if (U) { unsigned __int128 x = (unsigned __int128)a << sb; out = x > em ? em : (u64)x; }
          else { __int128 x = (__int128)sa << sb; i64 lo2 = esize == 64 ? (i64)0x8000000000000000ULL : -(1LL << (esize - 1)); i64 hi2 = esize == 64 ? (i64)0x7FFFFFFFFFFFFFFFULL : (1LL << (esize - 1)) - 1; out = (u64)(x < lo2 ? lo2 : x > hi2 ? hi2 : (i64)x) & em; }
        } else {
          int n = -sb;
          if (U) {
            if (rnd) { unsigned __int128 x = (unsigned __int128)a + ((unsigned __int128)1 << (n - 1)); out = (u64)(x >> n) & em; }
            else out = n >= esize ? 0 : (a >> n) & em;
          } else {
            if (rnd) out = (u64)(((__int128)sa + ((__int128)1 << (n - 1))) >> n) & em;
            else out = n >= esize ? (sa < 0 ? em : 0) : (u64)(sa >> n) & em;
          }
        }
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      PC = nextPc; return 1;
    }
  }
  /* vector reductions */
  if ((I & 0x9F000000) == 0x0E000000 && ((I >> 17) & 0x1F) == 0x18 && ((I >> 10) & 3) == 2) {
    int U = (I >> 29) & 1, size = (I >> 22) & 3, Q = (I >> 30) & 1;
    int opc = (I >> 12) & 0x1F;
    int esize = 8 << size, lanes = (Q ? 128 : 64) / esize;
    u64 em = lane_mask(esize);
    u64 r0 = 0, r1 = 0;
    if (opc == 0x1B) {   /* ADDV */
      u64 sum = 0;
      for (int i = 0; i < lanes; i++) sum += lane_get(rn, i, esize);
      r0 = sum & em;
    } else if (opc == 0x03) {   /* SADDLV / UADDLV */
      __int128 sum = 0;
      for (int i = 0; i < lanes; i++) { u64 l = lane_get(rn, i, esize); sum += U ? (unsigned __int128)l : (__int128)sval(l, esize); }
      unsigned __int128 m2 = esize == 64 ? ~(unsigned __int128)0 : (((unsigned __int128)1 << (2 * esize)) - 1);
      unsigned __int128 rr = (unsigned __int128)sum & m2;
      r0 = (u64)rr; r1 = (u64)(rr >> 64);
    } else if (opc == 0x1A || opc == 0x0A) {   /* MINV / MAXV */
      int isMin = opc == 0x1A, have = 0;
      u64 bestLane = 0; i64 bestKey = 0; u64 bestKeyU = 0;
      for (int i = 0; i < lanes; i++) {
        u64 l = lane_get(rn, i, esize);
        i64 key = sval(l, esize);
        if (!have || (U ? (isMin ? l < bestKeyU : l > bestKeyU) : (isMin ? key < bestKey : key > bestKey))) { have = 1; bestKey = key; bestKeyU = l; bestLane = l; }
      }
      r0 = bestLane;
    } else return undef(I);
    V[rd][0] = r0; V[rd][1] = r1;
    PC = nextPc; return 1;
  }
  /* FMOV exacts */
  if ((I & 0xFFFFFC00) == 0x9E670000) { V[rd][0] = get_reg(rn, 0); V[rd][1] = 0; PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x5EF1B800) { V[rd][0] = V[rn][0] + V[rn][1]; V[rd][1] = 0; PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x9E660000) { set_reg(rd, V[rn][0], 0); PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x1E270000) { V[rd][0] = get_reg(rn, 0) & M32; V[rd][1] = 0; PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x1E260000) { set_reg(rd, V[rn][0] & M32, 0); PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x1E204000) { V[rd][0] = V[rn][0] & M32; V[rd][1] = 0; PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x1E604000) { V[rd][0] = V[rn][0]; V[rd][1] = 0; PC = nextPc; return 1; }

  /* Scalar floating-point */
  if ((I & 0x7F000000) == 0x1E000000) {
    int type = (I >> 22) & 3;
    if (type == 2 || type == 3) return undef(I);
    int isD = type == 1, sf2 = (I >> 31) & 1;
    int fes = isD ? 64 : 32;
    int low = (I >> 10) & 3, opc4 = (I >> 12) & 0xF;
    if (low == 2) {   /* FP 2-source */
      double a = fmt_read(fes, lane_get(rn, 0, fes)), b = fmt_read(fes, lane_get(rm, 0, fes));
      double r;
      if (opc4 == 0) r = a * b;
      else if (opc4 == 1) r = a / b;
      else if (opc4 == 2) r = a + b;
      else if (opc4 == 3) r = a - b;
      else if (opc4 == 4) r = a != a ? b : b != b ? a : js_dmax(a, b);
      else if (opc4 == 5) r = a != a ? b : b != b ? a : js_dmin(a, b);
      else if (opc4 == 6) r = js_dmax(a, b);
      else if (opc4 == 7) r = js_dmin(a, b);
      else if (opc4 == 8) r = -(a * b);
      else return undef(I);
      V[rd][0] = fmt_write(fes, r); V[rd][1] = 0;
      PC = nextPc; return 1;
    }
    if (low == 3) {   /* FCSEL */
      V[rd][0] = lane_get(cond_holds(opc4) ? rn : rm, 0, fes); V[rd][1] = 0;
      PC = nextPc; return 1;
    }
    /* FCMP / FCCMP share the compare body */
    if (low == 1) {   /* FCCMP */
      if (cond_holds(opc4)) {
        double a = fmt_read(fes, lane_get(rn, 0, fes)), b = ((I >> 3) & 1) == 1 ? 0 : fmt_read(fes, lane_get(rm, 0, fes));
        if (a != a || b != b) { fN = 0; fZ = 0; fC = 1; fV = 1; }
        else if (a == b) { fN = 0; fZ = 1; fC = 1; fV = 0; }
        else if (a < b) { fN = 1; fZ = 0; fC = 0; fV = 0; }
        else { fN = 0; fZ = 0; fC = 1; fV = 0; }
      } else { int nz = I & 0xF; fN = (nz >> 3) & 1; fZ = (nz >> 2) & 1; fC = (nz >> 1) & 1; fV = nz & 1; }
      PC = nextPc; return 1;
    }
    if (opc4 == 2) {   /* FCMP / FCMPE */
      double a = fmt_read(fes, lane_get(rn, 0, fes)), b = ((I >> 3) & 1) == 1 ? 0 : fmt_read(fes, lane_get(rm, 0, fes));
      if (a != a || b != b) { fN = 0; fZ = 0; fC = 1; fV = 1; }
      else if (a == b) { fN = 0; fZ = 1; fC = 1; fV = 0; }
      else if (a < b) { fN = 1; fZ = 0; fC = 0; fV = 0; }
      else { fN = 0; fZ = 0; fC = 1; fV = 0; }
      PC = nextPc; return 1;
    }
    u32 base = I & 0xFFFFFC00, baseN = base & 0x7FFFFFFF;
    /* FCVT* -> GPR table: [mode, signed] by baseN */
    static const struct { u32 b; int mode, sgn; } CVT[] = {
      {0x1E200000,0,1},{0x1E600000,0,1},{0x1E210000,0,0},{0x1E610000,0,0},
      {0x1E280000,1,1},{0x1E680000,1,1},{0x1E290000,1,0},{0x1E690000,1,0},
      {0x1E300000,2,1},{0x1E700000,2,1},{0x1E310000,2,0},{0x1E710000,2,0},
      {0x1E380000,3,1},{0x1E780000,3,1},{0x1E390000,3,0},{0x1E790000,3,0},
      {0x1E240000,4,1},{0x1E640000,4,1},{0x1E250000,4,0},{0x1E650000,4,0}};
    for (unsigned ci = 0; ci < sizeof(CVT) / sizeof(CVT[0]); ci++) if (baseN == CVT[ci].b) {
      double x = fmt_read(fes, lane_get(rn, 0, fes));
      int bts = sf2 ? 64 : 32, sgn = CVT[ci].sgn, mode = CVT[ci].mode;
      u64 val;
      if (x != x) val = 0;
      else {
        double r = js_round_mode(x, mode);
        if (r == 1.0 / 0.0) val = sgn ? (bts == 64 ? 0x7FFFFFFFFFFFFFFFULL : 0x7FFFFFFFULL) : (bts == 64 ? M64 : M32);
        else if (r == -1.0 / 0.0) val = sgn ? (bts == 64 ? 0x8000000000000000ULL : 0x80000000ULL) : 0;
        else if (sgn) {
          double lo = bts == 64 ? -9223372036854775808.0 : -2147483648.0, hi = bts == 64 ? 9223372036854775808.0 : 2147483648.0;
          if (r >= hi) val = bts == 64 ? 0x7FFFFFFFFFFFFFFFULL : 0x7FFFFFFFULL;
          else if (r < lo) val = bts == 64 ? 0x8000000000000000ULL : 0x80000000ULL;
          else val = (u64)(i64)r & (bts == 64 ? M64 : M32);
        } else {
          double hi = bts == 64 ? 18446744073709551616.0 : 4294967296.0;
          if (r >= hi) val = bts == 64 ? M64 : M32;
          else if (r < 0) val = 0;
          else val = (u64)r & (bts == 64 ? M64 : M32);
        }
      }
      set_reg(rd, val, 0);
      PC = nextPc; return 1;
    }
    if (base == 0x1E220000 || base == 0x1E620000 || base == 0x9E220000 || base == 0x9E620000) {   /* SCVTF */
      u64 raw = get_reg(rn, 0);
      double sv = sf2 ? (double)(i64)raw : (double)(i32)(raw & M32);
      V[rd][0] = fmt_write(fes, sv); V[rd][1] = 0;
      PC = nextPc; return 1;
    }
    if (base == 0x1E230000 || base == 0x1E630000 || base == 0x9E230000 || base == 0x9E630000) {   /* UCVTF */
      u64 raw = get_reg(rn, 0);
      V[rd][0] = fmt_write(fes, (double)(sf2 ? raw : (raw & M32))); V[rd][1] = 0;
      PC = nextPc; return 1;
    }
    if (base == 0x1E22C000) { V[rd][0] = f64_bits(fmt_read(32, lane_get(rn, 0, 32))); V[rd][1] = 0; PC = nextPc; return 1; }
    if (base == 0x1E624000) { V[rd][0] = f32_bits((float)fmt_read(64, lane_get(rn, 0, 64))); V[rd][1] = 0; PC = nextPc; return 1; }
    if (base == 0x1E20C000 || base == 0x1E60C000) { V[rd][0] = V[rn][0] & (isD ? 0x7FFFFFFFFFFFFFFFULL : 0x7FFFFFFFULL); V[rd][1] = 0; PC = nextPc; return 1; }
    if (base == 0x1E214000 || base == 0x1E614000) { V[rd][0] = (V[rn][0] ^ (isD ? 0x8000000000000000ULL : 0x80000000ULL)) & (isD ? M64 : M32); V[rd][1] = 0; PC = nextPc; return 1; }
    if (base == 0x1E21C000 || base == 0x1E61C000) { V[rd][0] = fmt_write(fes, __builtin_sqrt(fmt_read(fes, lane_get(rn, 0, fes)))); V[rd][1] = 0; PC = nextPc; return 1; }
    static const struct { u32 b; int mode; } FRINT[] = {
      {0x1E244000,0},{0x1E644000,0},{0x1E24C000,1},{0x1E64C000,1},{0x1E254000,2},{0x1E654000,2},
      {0x1E25C000,3},{0x1E65C000,3},{0x1E264000,4},{0x1E664000,4},{0x1E274000,0},{0x1E674000,0},{0x1E27C000,0},{0x1E67C000,0}};
    for (unsigned fi = 0; fi < sizeof(FRINT) / sizeof(FRINT[0]); fi++) if (base == FRINT[fi].b) {
      V[rd][0] = fmt_write(fes, js_round_mode(fmt_read(fes, lane_get(rn, 0, fes)), FRINT[fi].mode)); V[rd][1] = 0;
      PC = nextPc; return 1;
    }
    return undef(I);
  }
  /* FP 3-source */
  if ((I & 0x7F000000) == 0x1F000000) {
    int type = (I >> 22) & 3;
    if (type != 0 && type != 1) return undef(I);
    int isD = type == 1, ra = (I >> 10) & 31, fes = isD ? 64 : 32;
    double r = fmt_read(fes, lane_get(rn, 0, fes)) * fmt_read(fes, lane_get(rm, 0, fes))
             + (((I >> 15) & 1) == 1 ? -fmt_read(fes, lane_get(ra, 0, fes)) : fmt_read(fes, lane_get(ra, 0, fes)));
    if (((I >> 21) & 1) == 1) r = -r;
    V[rd][0] = fmt_write(fes, r); V[rd][1] = 0;
    PC = nextPc; return 1;
  }
  if ((I & 0xFFFFFC00) == 0x7E61D800) { V[rd][0] = f64_bits((double)V[rn][0]); V[rd][1] = 0; PC = nextPc; return 1; }
  if ((I & 0xFFFFFC00) == 0x5E61D800) { V[rd][0] = f64_bits((double)(i64)V[rn][0]); V[rd][1] = 0; PC = nextPc; return 1; }

  /* AES group */
  if ((I & 0xFFFFFC00) == 0x4E284800 || (I & 0xFFFFFC00) == 0x4E285800 ||
      (I & 0xFFFFFC00) == 0x4E286800 || (I & 0xFFFFFC00) == 0x4E287800) {
    static u8 SB[256], ISB[256]; static int aes_init;
    if (!aes_init) {
      aes_init = 1;
      u8 exp_[256], log_[256]; int g = 1;
      for (int i = 0; i < 255; i++) { exp_[i] = (u8)g; log_[g] = (u8)i; g = ((((g << 1) & 0xFF) ^ ((g & 0x80) ? 0x1B : 0)) ^ g); }
      for (int x = 0; x < 256; x++) {
        int inv = x == 0 ? 0 : exp_[(255 - log_[x]) % 255];
        int y = inv ^ ((inv << 1 | inv >> 7) & 0xFF) ^ ((inv << 2 | inv >> 6) & 0xFF) ^ ((inv << 3 | inv >> 5) & 0xFF) ^ ((inv << 4 | inv >> 4) & 0xFF) ^ 0x63;
        SB[x] = (u8)y; ISB[y & 0xFF] = (u8)x;
      }
    }
    int opc = ((I >> 12) & 7) - 4;
    u8 st[16], key[16];
    for (int i = 0; i < 16; i++) { st[i] = (u8)(V[rd][i >> 3] >> (8 * (i & 7))); key[i] = (u8)(V[rn][i >> 3] >> (8 * (i & 7))); }
    if (opc <= 1) {
      static const u8 SR_[16] = {0,5,10,15,4,9,14,3,8,13,2,7,12,1,6,11};
      static const u8 ISR_[16] = {0,13,10,7,4,1,14,11,8,5,2,15,12,9,6,3};
      for (int i = 0; i < 16; i++) st[i] ^= key[i];
      const u8 *box = opc == 0 ? SB : ISB;
      for (int i = 0; i < 16; i++) st[i] = box[st[i]];
      u8 out[16]; const u8 *srt = opc == 0 ? SR_ : ISR_;
      for (int i = 0; i < 16; i++) out[i] = st[srt[i]];
      memcpy(st, out, 16);
    } else {
      memcpy(st, key, 16);
      static const u8 C2[4] = {2,3,1,1}, C3[4] = {14,11,13,9};
      const u8 *C = opc == 2 ? C2 : C3;
      u8 out[16];
      for (int c = 0; c < 4; c++) {
        u8 a0 = st[4*c], a1 = st[4*c+1], a2 = st[4*c+2], a3 = st[4*c+3];
        /* gmul inline */
        #define GM(x, k) ({ u8 _a = (x), _b = (k), _r = 0; while (_b) { if (_b & 1) _r ^= _a; _a = (u8)((( _a << 1) & 0xFF) ^ ((_a & 0x80) ? 0x1B : 0)); _b >>= 1; } _r; })
        out[4*c+0] = GM(a0, C[0]) ^ GM(a1, C[1]) ^ GM(a2, C[2]) ^ GM(a3, C[3]);
        out[4*c+1] = GM(a0, C[3]) ^ GM(a1, C[0]) ^ GM(a2, C[1]) ^ GM(a3, C[2]);
        out[4*c+2] = GM(a0, C[2]) ^ GM(a1, C[3]) ^ GM(a2, C[0]) ^ GM(a3, C[1]);
        out[4*c+3] = GM(a0, C[1]) ^ GM(a1, C[2]) ^ GM(a2, C[3]) ^ GM(a3, C[0]);
        #undef GM
      }
      memcpy(st, out, 16);
    }
    u64 r0 = 0, r1 = 0;
    for (int i = 0; i < 8; i++) r0 |= (u64)st[i] << (8 * i);
    for (int i = 0; i < 8; i++) r1 |= (u64)st[8 + i] << (8 * i);
    V[rd][0] = r0; V[rd][1] = r1;
    PC = nextPc; return 1;
  }
  /* CNT */
  if ((I & 0xBFFFFC00) == 0x0E205800) {
    int Q = (I >> 30) & 1, n = Q ? 16 : 8;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      u8 b = (u8)lane_get(rn, i, 8), c = 0;
      while (b) { c += b & 1; b >>= 1; }
      pair_set(&T0, &T1, i, 8, c);
    }
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* SHA1 + SHA256 three-register groups */
  if ((I >> 24) == 0x5E && ((I >> 10) & 3) == 0) {
    int sub = (I >> 12) & 0xF;
    #define L32(reg, i) ((u32)lane_get(reg, i, 32))
    #define ROTL32(x, n) ((u32)(((x) << (n)) | ((x) >> (32 - (n)))))
    #define ROTR32(x, n) ((u32)(((x) >> (n)) | ((x) << (32 - (n)))))
    if (sub <= 2) {
      u32 A = L32(rd, 0), B = L32(rd, 1), C = L32(rd, 2), D = L32(rd, 3), E = L32(rn, 0);
      for (int i = 0; i < 4; i++) {
        u32 f = sub == 0 ? ((B & C) | (~B & D)) : sub == 1 ? (B ^ C ^ D) : ((B & C) | (B & D) | (C & D));
        u32 T = ROTL32(A, 5) + f + E + L32(rm, i);
        E = D; D = C; C = ROTL32(B, 30); B = A; A = T;
      }
      V[rd][0] = (u64)A | ((u64)B << 32); V[rd][1] = (u64)C | ((u64)D << 32);
      PC = nextPc; return 1;
    }
    if (sub == 3) {
      u32 a[4], b[4], c[4];
      for (int i = 0; i < 4; i++) { a[i] = L32(rd, i); b[i] = L32(rn, i); c[i] = L32(rm, i); }
      u64 T0 = 0, T1 = 0;
      for (int j = 0; j < 4; j++) pair_set(&T0, &T1, j, 32, a[j] ^ c[j] ^ (j < 2 ? a[j + 2] : b[j - 2]));
      V[rd][0] = T0; V[rd][1] = T1;
      PC = nextPc; return 1;
    }
    if (sub == 4 || sub == 5) {
      u32 abcd[4], efgh[4];
      for (int i = 0; i < 4; i++) { abcd[i] = L32(sub == 4 ? rd : rn, i); efgh[i] = L32(sub == 4 ? rn : rd, i); }
      for (int i = 0; i < 4; i++) {
        u32 a = abcd[0], b = abcd[1], c = abcd[2], d = abcd[3], e = efgh[0], f = efgh[1], g = efgh[2], h = efgh[3];
        u32 bsig1 = ROTR32(e, 6) ^ ROTR32(e, 11) ^ ROTR32(e, 25);
        u32 t1 = h + bsig1 + ((e & f) ^ (~e & g)) + L32(rm, i);
        u32 bsig0 = ROTR32(a, 2) ^ ROTR32(a, 13) ^ ROTR32(a, 22);
        u32 t2 = bsig0 + ((a & b) ^ (a & c) ^ (b & c));
        efgh[0] = d + t1; efgh[1] = e; efgh[2] = f; efgh[3] = g;
        abcd[0] = t1 + t2; abcd[1] = a; abcd[2] = b; abcd[3] = c;
      }
      u32 *out = sub == 4 ? abcd : efgh;
      V[rd][0] = (u64)out[0] | ((u64)out[1] << 32); V[rd][1] = (u64)out[2] | ((u64)out[3] << 32);
      PC = nextPc; return 1;
    }
    if (sub == 6) {
      u32 a[4], b[4], c[4], out[4];
      for (int i = 0; i < 4; i++) { a[i] = L32(rd, i); b[i] = L32(rn, i); c[i] = L32(rm, i); }
      for (int j = 0; j < 4; j++) {
        u32 x = j < 2 ? c[j + 2] : out[j - 2];
        out[j] = a[j] + (j < 3 ? b[j + 1] : c[0]) + (ROTR32(x, 17) ^ ROTR32(x, 19) ^ (x >> 10));
      }
      V[rd][0] = (u64)out[0] | ((u64)out[1] << 32); V[rd][1] = (u64)out[2] | ((u64)out[3] << 32);
      PC = nextPc; return 1;
    }
    return undef(I);
    #undef L32
    #undef ROTL32
    #undef ROTR32
  }
  /* SHA256SU0 */
  if ((I & 0xFFFFFC00) == 0x5E282800) {
    u32 a[4], b[4];
    for (int i = 0; i < 4; i++) { a[i] = (u32)lane_get(rd, i, 32); b[i] = (u32)lane_get(rn, i, 32); }
    u64 T0 = 0, T1 = 0;
    for (int j = 0; j < 4; j++) {
      u32 x = j < 3 ? a[j + 1] : b[0];
      pair_set(&T0, &T1, j, 32, a[j] + (((x >> 7) | (x << 25)) ^ ((x >> 18) | (x << 14)) ^ (x >> 3)));
    }
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* SHA1H */
  if ((I & 0xFFFFFC00) == 0x5E280800) {
    u32 x = (u32)(V[rn][0] & M32);
    V[rd][0] = (u32)((x << 30) | (x >> 2)); V[rd][1] = 0;
    PC = nextPc; return 1;
  }
  /* SHA1SU1 */
  if ((I & 0xFFFFFC00) == 0x5E281800) {
    u32 a[4], c[4], out[4];
    for (int i = 0; i < 4; i++) { a[i] = (u32)lane_get(rd, i, 32); c[i] = (u32)lane_get(rn, i, 32); }
    #define ROTL1(x) ((u32)(((x) << 1) | ((x) >> 31)))
    out[0] = ROTL1(a[0] ^ c[1]); out[1] = ROTL1(a[1] ^ c[2]); out[2] = ROTL1(a[2] ^ c[3]); out[3] = ROTL1(a[3] ^ out[0]);
    #undef ROTL1
    V[rd][0] = (u64)out[0] | ((u64)out[1] << 32); V[rd][1] = (u64)out[2] | ((u64)out[3] << 32);
    PC = nextPc; return 1;
  }

  /* Advanced SIMD load/store SINGLE structure + replicate */
  if ((I & 0xBF000000) == 0x0D000000) {
    int Q = (I >> 30) & 1, post = (I >> 23) & 1, L = (I >> 22) & 1, R = (I >> 21) & 1;
    int rm2 = (I >> 16) & 31, opc = (I >> 12) & 0xF, size = (I >> 10) & 3;
    int nstruct = (opc & 2 ? 2 : 0) + (R ? 2 : 1);
    u64 addr = get_reg(rn, 1);
    u64 total;
    if (opc >= 12) {
      if (!L || (opc & 1)) return undef(I);
      int esize = 8 << size, ebytes = esize / 8, lanes = (Q ? 128 : 64) / esize;
      u64 lo, hi; read_v2(addr, ebytes, &lo, &hi); CHK();
      for (int s = 0; s < nstruct; s++) {
        u64 T0 = 0, T1 = 0;
        for (int i = 0; i < lanes; i++) pair_set(&T0, &T1, i, esize, lo);
        V[(rd + s) & 31][0] = T0; V[(rd + s) & 31][1] = T1;
      }
      total = (u64)(nstruct * ebytes);
    } else {
      int t = opc >> 2, S = opc & 1;
      int esize, index;
      if (t < 2) {
        if ((size & ((1 << t) - 1)) != 0) return undef(I);
        esize = 8 << t; index = (S << (2 - t)) | (size >> t);
      } else {
        if (size > 1 || (size == 1 && S)) return undef(I);
        esize = size == 1 ? 64 : 32; index = S;
      }
      int ebytes = esize / 8;
      u64 em = lane_mask(esize);
      for (int s = 0; s < nstruct; s++) {
        u64 a2 = addr + (u64)(s * ebytes);
        if (L) {
          u64 lo, hi; read_v2(a2, ebytes, &lo, &hi); CHK();
          lane_set((rd + s) & 31, index, esize, lo & em);
        } else { write_v2(a2, lane_get((rd + s) & 31, index, esize) & em, 0, ebytes); CHK(); }
      }
      total = (u64)(nstruct * ebytes);
    }
    if (post) set_reg(rn, addr + (rm2 == 31 ? total : get_reg(rm2, 0)), 1);
    PC = nextPc; return 1;
  }
  /* Advanced SIMD two-register miscellaneous */
  if ((I & 0x9F3E0C00) == 0x0E200800 && ((I >> 12) & 0x1F) != 0) {
    int U = (I >> 29) & 1, size = (I >> 22) & 3, Q = (I >> 30) & 1;
    int opc = (I >> 12) & 0x1F;
    if (opc >= 8 && opc <= 11) {
      if (U && opc == 10) return undef(I);
      int esize = 8 << size, lanes = (Q ? 128 : 64) / esize;
      u64 em = lane_mask(esize);
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < lanes; i++) {
        u64 a = lane_get(rn, i, esize); i64 s = sval(a, esize);
        u64 out;
        if (!U) out = opc == 8 ? (s > 0 ? em : 0) : opc == 9 ? (s == 0 ? em : 0) : opc == 10 ? (s < 0 ? em : 0) : (u64)(s < 0 ? -s : s) & em;
        else out = opc == 8 ? (s >= 0 ? em : 0) : opc == 9 ? (s <= 0 ? em : 0) : (u64)(-s) & em;
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      PC = nextPc; return 1;
    }
    if (opc >= 12 && opc <= 15) {
      if (size < 2 || (size == 3 && !Q)) return undef(I);
      if (U && opc == 14) return undef(I);
      int isD = size == 3, esize = isD ? 64 : 32, lanes = (Q ? 128 : 64) / esize;
      u64 em = isD ? M64 : M32;
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < lanes; i++) {
        u64 b = lane_get(rn, i, esize);
        u64 out;
        if (opc == 15) out = U ? b ^ (1ULL << (esize - 1)) : b & ((1ULL << (esize - 1)) - 1);
        else {
          double x = fmt_read(esize, b);
          int t = !U ? (opc == 12 ? x > 0 : opc == 13 ? x == 0 : x < 0) : (opc == 12 ? x >= 0 : x <= 0);
          out = t ? em : 0;
        }
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      PC = nextPc; return 1;
    }
    if (opc == 24 || opc == 25 || opc == 26 || opc == 27 || opc == 31) {
      if (size < 2 || (size == 3 && !Q)) return undef(I);
      if (opc == 24 && U) return undef(I);
      if (opc == 31 && !U) return undef(I);
      int isD = size == 3, esize = isD ? 64 : 32, lanes = (Q ? 128 : 64) / esize;
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < lanes; i++) {
        double x = fmt_read(esize, lane_get(rn, i, esize));
        u64 out;
        if (opc == 26 || opc == 27) {
          int sgn = !U, mode = opc == 26 ? 1 : 3;
          if (x != x) out = 0;
          else {
            double fl = mode == 1 ? __builtin_ceil(x) : __builtin_trunc(x);
            if (sgn) {
              double mn = esize == 64 ? -9223372036854775808.0 : -2147483648.0, mx = esize == 64 ? 9223372036854775808.0 : 2147483648.0;
              u64 q;
              if (fl >= mx) q = esize == 64 ? 0x7FFFFFFFFFFFFFFFULL : 0x7FFFFFFFULL;
              else if (fl <= mn) q = esize == 64 ? 0x8000000000000000ULL : 0x80000000ULL;
              else q = (u64)(i64)fl;
              out = q & (isD ? M64 : M32);
            } else {
              double mx = esize == 64 ? 18446744073709551616.0 : 4294967296.0;
              u64 q;
              if (fl >= mx) q = esize == 64 ? M64 : M32;
              else if (fl < 0) q = 0;
              else q = (u64)fl;
              out = q & (isD ? M64 : M32);
            }
          }
        } else if (opc == 31) out = fmt_write(esize, __builtin_sqrt(x));
        else {
          int mode = opc == 24 ? 1 : (opc == 25 && !U) ? 3 : 0;
          double fl = mode == 1 ? __builtin_ceil(x) : mode == 3 ? __builtin_trunc(x) : js_round_mode(x, 0);
          out = fmt_write(esize, fl);
        }
        pair_set(&T0, &T1, i, esize, out);
      }
      V[rd][0] = T0; V[rd][1] = Q ? T1 : 0;
      PC = nextPc; return 1;
    }
    return undef(I);
  }
  /* PMULL / PMULL2 */
  if ((I & 0x3F00FC00) == 0x0E00E000) {
    int size = (I >> 22) & 3, hi = ((I >> 30) & 1) == 1;
    if (size == 3) {
      u64 a = hi ? V[rn][1] : V[rn][0], b = hi ? V[rm][1] : V[rm][0];
      u64 h; u64 l = clmul64(a, b, &h);
      V[rd][0] = l; V[rd][1] = h;
    } else if (size == 0) {
      u64 T0 = 0, T1 = 0;
      for (int i = 0; i < 8; i++) {
        u64 a = lane_get(rn, i + (hi ? 8 : 0), 8), b = lane_get(rm, i + (hi ? 8 : 0), 8);
        u64 h; u64 l = clmul64(a, b, &h);
        pair_set(&T0, &T1, i, 16, l);
      }
      V[rd][0] = T0; V[rd][1] = T1;
    } else return undef(I);
    PC = nextPc; return 1;
  }
  /* REV32 / REV64 */
  if ((I & 0xBFF3FC00) == 0x2E200800 || (I & 0xBFF3FC00) == 0x0E200800) {
    int U = (I >> 29) & 1, Q = (I >> 30) & 1, size = (I >> 22) & 3;
    if (U == 1 && size > 1) return undef(I);
    if (U == 0 && size > 2) return undef(I);
    int unit = U == 1 ? 4 : 8, total = Q ? 16 : 8;
    u64 T0 = 0, T1 = 0;
    for (int bse = 0; bse < total; bse += unit)
      for (int i = 0; i < unit; i++)
        pair_set(&T0, &T1, bse + unit - 1 - i, 8, lane_get(rn, bse + i, 8));
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* TBL / TBX */
  if ((I & 0xBFE08C00) == 0x0E000000) {
    int Q = (I >> 30) & 1, len = (I >> 13) & 3, tbx = (I >> 12) & 1;
    u8 table[64]; int tn = 0;
    for (int r = 0; r <= len; r++) { int src = (rn + r) & 31; for (int i = 0; i < 16; i++) table[tn++] = (u8)lane_get(src, i, 8); }
    int n = Q ? 16 : 8;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < n; i++) {
      u8 idx = (u8)lane_get(rm, i, 8);
      u8 val = idx < tn ? table[idx] : (tbx ? (u8)lane_get(rd, i, 8) : 0);
      pair_set(&T0, &T1, i, 8, val);
    }
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* EXT */
  if ((I & 0xBFE08400) == 0x2E000000) {
    int Q = (I >> 30) & 1, imm4 = (I >> 11) & 0xF, size = Q ? 16 : 8;
    u8 cat[32];
    for (int i = 0; i < size; i++) cat[i] = (u8)lane_get(rn, i, 8);
    for (int i = 0; i < size; i++) cat[size + i] = (u8)lane_get(rm, i, 8);
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < size; i++) pair_set(&T0, &T1, i, 8, cat[imm4 + i]);
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* DUP (element) */
  if ((I & 0xBFE0FC00) == 0x0E000400) {
    int imm5 = (I >> 16) & 31;
    if (!imm5) return undef(I);
    int tz = 0; while (((imm5 >> tz) & 1) == 0) tz++;
    int esize = 8 << tz, idx = imm5 >> (tz + 1);
    int Q = (I >> 30) & 1;
    u64 val = lane_get(rn, idx, esize);
    int lanes = (Q ? 128 : 64) / esize;
    u64 T0 = 0, T1 = 0;
    for (int i = 0; i < lanes; i++) pair_set(&T0, &T1, i, esize, val);
    V[rd][0] = T0; V[rd][1] = T1;
    PC = nextPc; return 1;
  }
  /* DUP / INS / UMOV+SMOV (copy group) */
  {
    u32 fam = I & 0x9F00FC00;
    if (fam == 0x0E000C00 || fam == 0x0E001C00 || fam == 0x0E003C00) {
      int imm5 = (I >> 16) & 31;
      if (!imm5) return undef(I);
      int tz = 0; while (((imm5 >> tz) & 1) == 0) tz++;
      int esize = 8 << tz, idx = imm5 >> (tz + 1);
      u64 em = lane_mask(esize);
      int Q = (I >> 30) & 1;
      if (fam == 0x0E000C00) {
        u64 val = get_reg(rn, 0) & em;
        int lanes = (Q ? 128 : 64) / esize;
        u64 T0 = 0, T1 = 0;
        for (int i = 0; i < lanes; i++) pair_set(&T0, &T1, i, esize, val);
        V[rd][0] = T0; V[rd][1] = T1;
      } else if (fam == 0x0E001C00) {
        lane_set(rd, idx, esize, get_reg(rn, 0) & em);
      } else {
        u64 val = lane_get(rn, idx, esize);
        if (((I >> 29) & 1) == 1 && (val & (1ULL << (esize - 1)))) val |= ~em;
        set_reg(rd, val, 0);
      }
      PC = nextPc; return 1;
    }
  }
  /* --- ADR / ADRP --- */
  if ((I & 0x1F000000) == 0x10000000) {
    i64 imm = sext_imm(((I >> 3) & 0x1FFFFC) | ((I >> 29) & 3), 21);
    if (sf) set_reg(rd, (PC & ~0xFFFULL) + (u64)(imm * 4096), 0);
    else set_reg(rd, PC + (u64)imm, 0);
    PC = nextPc; return 1;
  }
  /* --- data-processing immediate --- */
  {
    int dpi = (I >> 25) & 0xF;
    if (dpi == 8 || dpi == 9) {
      int op6 = (I >> 23) & 0x3F;
      if (op6 == 0x22 || op6 == 0x23) {   /* ADD/SUB imm */
        int isSub = (I >> 30) & 1, setF = (I >> 29) & 1;
        u64 imm = (u64)((I >> 10) & 0xFFF) << (((I >> 22) & 1) ? 12 : 0);
        u64 a = get_reg(rn, 1) & wmask;
        u64 r = isSub ? (a - imm) : (a + imm);
        if (setF) { if (isSub) flags_sub(a, imm, r & M64, bits); else flags_add(a, imm, r & M64, bits); }
        if (!(setF && rd == 31)) set_reg(rd, r & wmask, !setF);
        PC = nextPc; return 1;
      }
      if (op6 == 0x24) {   /* logical imm */
        int opc = (I >> 29) & 3;
        u64 imm;
        if (!decode_bitmask((I >> 22) & 1, (I >> 16) & 0x3F, (I >> 10) & 0x3F, bits, &imm)) return undef(I);
        u64 a = get_reg(rn, 0) & wmask;
        u64 r = (opc == 1 ? (a | imm) : opc == 2 ? (a ^ imm) : (a & imm)) & wmask;
        if (opc == 3) { flags_logic(r, bits); if (rd != 31) set_reg(rd, r, 0); }
        else set_reg(rd, r, 1);
        PC = nextPc; return 1;
      }
      if (op6 == 0x25) {   /* move wide */
        int opc = (I >> 29) & 3, hw = ((I >> 21) & 3) * 16;
        u64 imm16 = (I >> 5) & 0xFFFF;
        u64 r;
        if (opc == 2) r = imm16 << hw;
        else if (opc == 0) r = ~(imm16 << hw);
        else if (opc == 3) r = (get_reg(rd, 0) & ~(0xFFFFULL << hw)) | (imm16 << hw);
        else return undef(I);
        set_reg(rd, r & wmask, 0);
        PC = nextPc; return 1;
      }
      if (op6 == 0x26) {   /* bitfield */
        int opc = (I >> 29) & 3;
        if (((I >> 22) & 1) != sf) return undef(I);
        int immr = (I >> 16) & 0x3F, imms = (I >> 10) & 0x3F;
        u64 src = get_reg(rn, 0) & wmask;
        u64 r;
        if (imms >= immr) {
          int width = imms - immr + 1;
          u64 m = width == 64 ? M64 : ((1ULL << width) - 1);
          u64 field = (src >> immr) & m;
          if (opc == 1) r = ((get_reg(rd, 0) & wmask) & ~m) | field;
          else if (opc == 0) r = sext_to(field, width) & wmask;
          else r = field;
        } else {
          u64 m = (((imms + 1) == 64 ? M64 : ((1ULL << (imms + 1)) - 1))) << (bits - immr);
          u64 field = (src << (bits - immr)) & m;
          if (opc == 1) r = ((get_reg(rd, 0) & wmask) & ~m) | field;
          else if (opc == 0) {
            u64 fv = src & ((imms + 1) == 64 ? M64 : ((1ULL << (imms + 1)) - 1));
            r = (sext_to(fv, imms + 1) << (bits - immr)) & wmask;
          }
          else r = field;
        }
        set_reg(rd, r & wmask, 0);
        PC = nextPc; return 1;
      }
      if (op6 == 0x27) {   /* EXTR */
        unsigned __int128 concat = ((unsigned __int128)(get_reg(rn, 0) & wmask) << bits) | (get_reg(rm, 0) & wmask);
        set_reg(rd, (u64)(concat >> ((I >> 10) & 0x3F)) & wmask, 0);
        PC = nextPc; return 1;
      }
    }
  }
  /* --- branches --- */
  if ((I & 0x7C000000) == 0x14000000) {
    i64 imm = sext_imm(I & 0x3FFFFFF, 26);
    if ((I >> 31) & 1) set_reg(30, nextPc, 0);
    PC = PC + (u64)(imm * 4); return 1;
  }
  if ((I & 0xFF000010) == 0x54000000) {
    i64 imm = sext_imm((I >> 5) & 0x7FFFF, 19);
    PC = cond_holds(I & 0xF) ? PC + (u64)(imm * 4) : nextPc; return 1;
  }
  if ((I & 0x7E000000) == 0x34000000) {
    i64 imm = sext_imm((I >> 5) & 0x7FFFF, 19);
    int isz = (get_reg(rd, 0) & wmask) == 0;
    PC = (((I >> 24) & 1) ? !isz : isz) ? PC + (u64)(imm * 4) : nextPc; return 1;
  }
  if ((I & 0x7E000000) == 0x36000000) {
    int bpos = (((I >> 31) & 1) << 5) | ((I >> 19) & 0x1F);
    i64 imm = sext_imm((I >> 5) & 0x3FFF, 14);
    int bit = (int)((get_reg(rd, 0) >> bpos) & 1);
    PC = (((I >> 24) & 1) ? bit == 1 : bit == 0) ? PC + (u64)(imm * 4) : nextPc; return 1;
  }
  if ((I & 0xFFFFFC1F) == 0xD61F0000) { PC = get_reg(rn, 0); return 1; }
  if ((I & 0xFFFFFC1F) == 0xD63F0000) { set_reg(30, nextPc, 0); PC = get_reg(rn, 0); return 1; }
  if (I == 0xD65F0BFF || I == 0xD65F0FFF) { PC = pac_strip(get_reg(30, 0)); return 1; }
  {
    u32 top = I & 0xFFFF0000;
    if ((top == 0xD71F0000 || top == 0xD73F0000) && ((I >> 11) & 1) == 1) {
      u64 t = pac_strip(get_reg(rn, 0));
      if (top == 0xD73F0000) set_reg(30, nextPc, 0);
      PC = t; return 1;
    }
    if ((top == 0xD61F0000 || top == 0xD63F0000) && ((I >> 10) & 3) == 2 && (I & 31) == 31) {
      u64 t = pac_strip(get_reg(rn, 0));
      if (top == 0xD63F0000) set_reg(30, nextPc, 0);
      PC = t; return 1;
    }
  }
  if ((I & 0xFFFFFC1F) == 0xD65F0000) { PC = get_reg(rn, 0); return 1; }
  /* LDPSW */
  {
    u32 top = I >> 22;
    if (top == 0x1A3 || top == 0x1A5 || top == 0x1A7) {
      int rt2 = (I >> 10) & 31;
      i64 imm = sext_imm((I >> 15) & 0x7F, 7) * 4;
      u64 base = get_reg(rn, 1), addr = base + (u64)imm;
      u64 a0 = top == 0x1A3 ? base : addr;
      u64 w1 = read_mem(a0, 4); CHK();
      u64 w2 = read_mem(a0 + 4, 4); CHK();
      set_reg(rd, (w1 & 0x80000000ULL) ? (w1 | 0xFFFFFFFF00000000ULL) : w1, 0);
      set_reg(rt2, (w2 & 0x80000000ULL) ? (w2 | 0xFFFFFFFF00000000ULL) : w2, 0);
      if (top != 0x1A5) set_reg(rn, addr, 1);
      PC = nextPc; return 1;
    }
  }
  /* --- loads & stores: pairs (integer) --- */
  if ((I & 0x7A000000) == 0x28000000) {
    int opc = (I >> 30) & 3;
    if (opc == 1 || opc == 3) return undef(I);
    int size = opc == 2 ? 8 : 4;
    int L = (I >> 22) & 1, mode = (I >> 23) & 7;
    int rt2 = (I >> 10) & 31;
    i64 imm = sext_imm((I >> 15) & 0x7F, 7) * size;
    u64 base = get_reg(rn, 1);
    u64 addr;
    if (mode == 2 || mode == 0) addr = base + (u64)imm;
    else if (mode == 3 || mode == 1) addr = base + (u64)imm;
    else if (mode == 6 || mode == 7) addr = base + (u64)imm;
    else return undef(I);
    int isPre = mode == 3 || mode == 7, isPost = mode == 1 || mode == 5;
    u64 a0 = isPost ? base : addr;
    if (L) {
      u64 v1 = read_mem(a0, size); set_reg(rd, v1, 0); CHK();
      u64 v2 = read_mem(a0 + size, size); set_reg(rt2, v2, 0); CHK();
    } else {
      write_mem(a0, get_reg(rd, 0), size); CHK();
      write_mem(a0 + size, get_reg(rt2, 0), size); CHK();
    }
    if (isPre || isPost) set_reg(rn, addr, 1);
    PC = nextPc; return 1;
  }
  /* PACGA */
  if ((I & 0xFFE0FC00) == 0x9AC03000) {
    u64 klo = sr_get(SR(3,0,2,3,1)), khi = sr_get(SR(3,0,2,3,2));
    u64 x = get_reg(rn, 0) ^ klo;
    u64 mod = get_reg(rm, 0);
    double dc = (double)0x9E3779B97F4A7C15ULL;
    for (int i = 0; i < 6; i++) {
      double p = (double)i * dc;
      u64 term;
      {
        u64 db = f64_bits(p);
        int e = (int)((db >> 52) & 0x7FF) - 1023;
        u64 mant = (db & ((1ULL << 52) - 1)) | (1ULL << 52);
        int sh = e - 52;
        if (p == 0) term = 0;
        else if (sh >= 64) term = 0;
        else if (sh >= 0) term = mant << sh;
        else term = mant >> (-sh);
      }
      x = x + (mod ^ khi ^ term);
      x = (x << 23) | (x >> 41);
      x = x * 0xBF58476D1CE4E5B9ULL;
      x ^= x >> 29;
      x = (x << 41) | (x >> 23);
      x = x * 0x94D049BB133111EBULL;
      x ^= x >> 32;
    }
    set_reg(rd, x, 0);
    PC = nextPc; return 1;
  }
  /* STLUR / LDAPUR */
  if ((I & 0x3F000000) == 0x19000000 && ((I >> 21) & 1) == 0) {
    int size = (I >> 30) & 3, bytes = 1 << size;
    i64 imm = sext_imm((I >> 12) & 0x1FF, 9);
    u64 addr = get_reg(rn, 1) + (u64)imm;
    int b23 = (I >> 23) & 1, b22 = (I >> 22) & 1;
    if (!b23 && !b22) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); }
    else if (!b23) { u64 v = read_mem(addr, bytes); CHK(); set_reg(rd, v, 0); }
    else {
      if (size == 3) return undef(I);
      u64 raw = read_mem(addr, bytes); CHK();
      u64 val = sext_to(raw, bytes * 8);
      if (b22) val &= M32;
      set_reg(rd, val, 0);
    }
    PC = nextPc; return 1;
  }
  /* LDR literal (integer) */
  if ((I & 0x3F000000) == 0x18000000) {
    int opc = (I >> 30) & 3;
    if (opc == 3) { PC = nextPc; return 1; }
    i64 imm = sext_imm((I >> 5) & 0x7FFFF, 19);
    u64 addr = PC + (u64)(imm * 4);
    if (opc == 0) { u64 v = read_mem(addr, 4); CHK(); set_reg(rd, v, 0); }
    else if (opc == 1) { u64 v = read_mem(addr, 8); CHK(); set_reg(rd, v, 0); }
    else { u64 v = read_mem(addr, 4); CHK(); set_reg(rd, sext_to(v, 32), 0); }
    PC = nextPc; return 1;
  }
  /* LSE atomics */
  if ((I & 0x3F200C00) == 0x38200000) {
    int size = (I >> 30) & 3, bytes = 1 << size;
    u64 addr = get_reg(rn, 1);
    int rs = (I >> 16) & 31, o3 = (I >> 15) & 1, opc = (I >> 12) & 7;
    u64 m = bytes == 8 ? M64 : ((1ULL << (bytes * 8)) - 1);
    u64 old = read_mem(addr, bytes) & m; CHK();
    u64 opnd = get_reg(rs, 0) & m;
    u64 nv;
    if (o3 == 1 && opc == 4 && rs == 31) { set_reg(rd, old, 0); PC = nextPc; return 1; }   /* LDAPR */
    if (o3) { if (opc != 0) return undef(I); nv = opnd; }
    else if (opc == 0) nv = (old + opnd) & m;
    else if (opc == 1) nv = old & ~opnd & m;
    else if (opc == 2) nv = old ^ opnd;
    else if (opc == 3) nv = old | opnd;
    else if (opc == 4) nv = sval(old, bytes * 8) >= sval(opnd, bytes * 8) ? old : opnd;
    else if (opc == 5) nv = sval(old, bytes * 8) <= sval(opnd, bytes * 8) ? old : opnd;
    else if (opc == 6) nv = old >= opnd ? old : opnd;
    else nv = old <= opnd ? old : opnd;
    write_mem(addr, nv, bytes); CHK();
    set_reg(rd, old, 0);
    PC = nextPc; return 1;
  }
  /* LDRAA / LDRAB */
  if ((I & 0xFFA00400) == 0xF8200400) {
    i64 imm = sext_imm((I >> 12) & 0x1FF, 9);
    u64 addr = get_reg(rn, 1) + (u64)(imm * 8);
    u64 v = read_mem(addr, 8); CHK();
    set_reg(rd, pac_strip(v), 0);
    if ((I >> 11) & 1) set_reg(rn, addr, 1);
    PC = nextPc; return 1;
  }
  /* loads & stores: single */
  if ((I & 0x3B000000) == 0x39000000 || (I & 0x3B000000) == 0x38000000) {
    int size = (I >> 30) & 3, opc = (I >> 22) & 3;
    int bytes = 1 << size;
    if (size == 3 && opc == 3 && (I & 0x3B000000) == 0x39000000) { PC = nextPc; return 1; }   /* PRFM */
    u64 base = get_reg(rn, 1);
    u64 addr; int has_wb = 0; u64 wb = 0;
    if ((I & 0x3B000000) == 0x39000000) {
      addr = base + (u64)((I >> 10) & 0xFFF) * bytes;
    } else if (((I >> 21) & 1) && ((I >> 10) & 3) == 2) {   /* register offset */
      int opt = (I >> 13) & 7, sh = ((I >> 12) & 1) ? size : 0;
      u64 ext = get_reg(rm, 0);
      if (opt == 2) ext &= M32;
      else if (opt == 6) ext = (u64)sval(ext & M32, 32);
      else if (opt != 3 && opt != 7) return undef(I);
      addr = base + ((ext << sh) & M64);
    } else {
      i64 imm = sext_imm((I >> 12) & 0x1FF, 9);
      int mode = (I >> 10) & 3;
      if (mode == 0) addr = base + (u64)imm;
      else if (mode == 3) { addr = base + (u64)imm; wb = addr; has_wb = 1; }
      else if (mode == 1) { addr = base; wb = base + (u64)imm; has_wb = 1; }
      else return undef(I);
    }
    if (opc == 0) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); }
    else {
      u64 raw = read_mem(addr, bytes); CHK();
      u64 val;
      if (opc == 1) val = raw;
      else if (opc == 2) val = sext_to(raw, bytes * 8) & (sf ? M64 : M32);
      else val = sext_to(raw, bytes * 8);
      set_reg(rd, (sf || opc == 3) ? val : (val & M32), 0);
    }
    if (has_wb) set_reg(rn, wb, 1);
    PC = nextPc; return 1;
  }
  /* exclusives + CAS */
  if ((I & 0x3F000000) == 0x08000000) {
    int size = (I >> 30) & 3, bytes = 1 << size;
    u64 addr = get_reg(rn, 1);
    int rs = (I >> 16) & 31, rt2 = (I >> 10) & 31;
    u64 m = bytes == 8 ? M64 : ((1ULL << (bytes * 8)) - 1);
    int kind = (I >> 21) & 3, bit23 = (I >> 23) & 1, o3 = (I >> 15) & 1;
    if (bit23 == 1 && (kind == 1 || kind == 3)) {
      if (rt2 != 31) return undef(I);
      u64 expected = get_reg(rs, 0) & m;
      u64 old = read_mem(addr, bytes) & m; CHK();
      if (old == expected) { write_mem(addr, get_reg(rd, 0) & m, bytes); CHK(); }
      set_reg(rs, old, 0);
      PC = nextPc; return 1;
    }
    if (bit23 == 1 && kind == 0 && o3 == 1 && rs == 31 && rt2 == 31) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); PC = nextPc; return 1; }
    if (bit23 == 1 && kind == 2 && o3 == 1 && rs == 31 && rt2 == 31) { u64 v = read_mem(addr, bytes); CHK(); set_reg(rd, v, 0); PC = nextPc; return 1; }
    if (bit23 == 1 && kind == 0 && o3 == 0 && rs == 31 && rt2 == 31) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); PC = nextPc; return 1; }
    if (bit23 == 1 && kind == 2 && o3 == 0 && rs == 31 && rt2 == 31) { u64 v = read_mem(addr, bytes); CHK(); set_reg(rd, v, 0); PC = nextPc; return 1; }
    if (bit23 == 1) return undef(I);
    if (kind == 0) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); if (rs != 31) set_reg(rs, 0, 0); }
    else if (kind == 1) { write_mem(addr, get_reg(rd, 0), bytes); CHK(); write_mem(addr + bytes, get_reg(rt2, 0), bytes); CHK(); if (rs != 31) set_reg(rs, 0, 0); }
    else if (kind == 2) { u64 v = read_mem(addr, bytes); CHK(); set_reg(rd, v, 0); }
    else { u64 v = read_mem(addr, bytes); CHK(); set_reg(rd, v, 0); u64 v2 = read_mem(addr + bytes, bytes); CHK(); set_reg(rt2, v2, 0); }
    PC = nextPc; return 1;
  }
  /* --- data-processing register --- */
  if ((I & 0x1FE00000) == 0x0B200000) {   /* ADD/SUB extended reg */
    int isSub = (I >> 30) & 1, setF = (I >> 29) & 1;
    int opt = (I >> 13) & 7, sh = (I >> 10) & 7;
    u64 ext = get_reg(rm, 0);
    int from = (int[]){8, 16, 32, 64}[opt & 3];
    ext &= from == 64 ? M64 : ((1ULL << from) - 1);
    if (opt >= 4) ext = sext_to(ext, from);
    ext = (ext << sh) & M64;
    u64 a = get_reg(rn, 1) & wmask;
    u64 r = isSub ? (a - ext) : (a + ext);
    if (setF) { if (isSub) flags_sub(a, ext, r & M64, bits); else flags_add(a, ext, r & M64, bits); }
    if (!(setF && rd == 31)) set_reg(rd, r & wmask, !setF);
    PC = nextPc; return 1;
  }
  if ((I & 0x1F200000) == 0x0B000000) {   /* ADD/SUB shifted reg */
    int isSub = (I >> 30) & 1, setF = (I >> 29) & 1;
    int sht = (I >> 22) & 3, amt = (I >> 10) & 0x3F;
    if (sht == 3) return undef(I);
    u64 b = shift_reg(get_reg(rm, 0), sht, amt, bits);
    u64 a = get_reg(rn, 0) & wmask;
    u64 r = isSub ? (a - b) : (a + b);
    if (setF) { if (isSub) flags_sub(a, b, r & M64, bits); else flags_add(a, b, r & M64, bits); }
    if (!(setF && rd == 31)) set_reg(rd, r & wmask, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x1F000000) == 0x0A000000) {   /* logical shifted reg */
    int opc = (I >> 29) & 3, sht = (I >> 22) & 3, Nin = (I >> 21) & 1;
    u64 b = shift_reg(get_reg(rm, 0), sht, (I >> 10) & 0x3F, bits);
    if (Nin) b = ~b & wmask;
    u64 a = get_reg(rn, 0) & wmask;
    u64 r = (opc == 1 ? (a | b) : opc == 2 ? (a ^ b) : (a & b)) & wmask;
    if (opc == 3) flags_logic(r, bits);
    if (!(opc == 3 && rd == 31)) set_reg(rd, r, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x1FE00000) == 0x1A000000) {   /* ADC / SBC */
    int isSub = (I >> 30) & 1, setF = (I >> 29) & 1;
    u64 a = get_reg(rn, 0) & wmask;
    u64 b = get_reg(rm, 0) & wmask;
    if (isSub) b = ~b & wmask;
    u64 cin = (u64)fC;
    u64 r = (a + b + cin) & M64;
    if (setF) {
      u64 mask = wmask, sign = bits == 64 ? 0x8000000000000000ULL : 0x80000000ULL;
      unsigned __int128 full = (unsigned __int128)(a & mask) + (b & mask) + cin;
      fN = (r & sign) ? 1 : 0; fZ = ((r & mask) == 0) ? 1 : 0;
      fC = (int)((full >> bits) & 1);
      fV = ((~(a ^ b) & (a ^ r)) & sign) ? 1 : 0;
    }
    set_reg(rd, r & wmask, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x3FE00000) == 0x3A400000) {   /* CCMP / CCMN */
    int isSub = (I >> 30) & 1;
    int cond = (I >> 12) & 0xF, nzcv = I & 0xF;
    u64 a = get_reg(rn, 0) & wmask;
    u64 b = ((I >> 11) & 1) == 1 ? (u64)((I >> 16) & 0x1F) : (get_reg(rm, 0) & wmask);
    if (cond_holds(cond)) {
      if (isSub) { u64 r = (a - b) & M64; flags_sub(a, b, r, bits); }
      else { u64 r = (a + b) & M64; flags_add(a, b, r, bits); }
    } else { fN = (nzcv >> 3) & 1; fZ = (nzcv >> 2) & 1; fC = (nzcv >> 1) & 1; fV = nzcv & 1; }
    PC = nextPc; return 1;
  }
  if ((I & 0x1FE00000) == 0x1A800000) {   /* CSEL family */
    int op = (I >> 30) & 1, op2 = (I >> 10) & 3;
    int cond = (I >> 12) & 0xF;
    u64 a = get_reg(rn, 0) & wmask, b = get_reg(rm, 0) & wmask;
    u64 alt;
    if (op == 0 && op2 == 0) alt = b;
    else if (op == 0 && op2 == 1) alt = (b + 1) & M64;
    else if (op == 1 && op2 == 0) alt = ~b & M64;
    else if (op == 1 && op2 == 1) alt = (-b) & M64;
    else return undef(I);
    set_reg(rd, (cond_holds(cond) ? a : alt) & wmask, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0xFFFF0000) == 0xDAC10000) {   /* PACIA..XPACD */
    int pop = (I >> 10) & 0x3F;
    if ((pop >= 4 && pop <= 7) || (pop >= 12 && pop <= 15) || pop == 16 || pop == 17)
      set_reg(rd, pac_strip(get_reg(rd, 0)), 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x5FE00000) == 0x5AC00000) {   /* DP 1-source */
    int opc = (I >> 10) & 0x3F;
    u64 a = get_reg(rn, 0) & wmask;
    u64 r;
    if (opc == 0) {
      r = 0;
      for (int i = 0; i < bits; i++) if ((a >> i) & 1) r |= 1ULL << (bits - 1 - i);
    } else if (opc == 1) {
      r = 0;
      for (int i = 0; i < bits; i += 16) r |= ((a >> i) & 0xFF) << (i + 8) | ((a >> (i + 8)) & 0xFF) << i;
    } else if (opc == 2 || opc == 3) {
      r = 0;
      int nb = bits / 8;
      for (int i = 0; i < nb; i++) r |= ((a >> (8 * i)) & 0xFF) << (8 * (nb - 1 - i));
    } else if (opc == 4) {
      r = (u64)bits;
      for (int i = bits - 1; i >= 0; i--) if ((a >> i) & 1) { r = (u64)(bits - 1 - i); break; }
    } else if (opc == 5) {
      u64 sign = (a >> (bits - 1)) & 1;
      r = (u64)(bits - 1);
      for (int i = bits - 2; i >= 0; i--) if (((a >> i) & 1) != sign) { r = (u64)(bits - 2 - i); break; }
    } else return undef(I);
    set_reg(rd, r & wmask, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x1FE00000) == 0x1AC00000) {   /* DP 2-source */
    int opc = (I >> 10) & 0x3F;
    u64 a = get_reg(rn, 0) & wmask, b = get_reg(rm, 0) & wmask;
    u64 r;
    if (opc == 2) r = b == 0 ? 0 : a / b;
    else if (opc == 3) {
      if (b == 0) r = 0;
      else {
        i64 sa = sval(a, bits), sb = sval(b, bits);
        if (bits == 64 && sa == (i64)0x8000000000000000ULL && sb == -1) r = a;
        else r = (u64)(sa / sb) & wmask;
      }
    }
    else if (opc == 8) r = shift_reg(a, 0, (int)(b & (bits - 1)), bits);
    else if (opc == 9) r = shift_reg(a, 1, (int)(b & (bits - 1)), bits);
    else if (opc == 10) r = shift_reg(a, 2, (int)(b & (bits - 1)), bits);
    else if (opc == 11) r = shift_reg(a, 3, (int)(b & (bits - 1)), bits);
    else return undef(I);
    set_reg(rd, r & wmask, 0);
    PC = nextPc; return 1;
  }
  if ((I & 0x1FE00000) == 0x1B000000) {   /* MADD / MSUB */
    int ra = (I >> 10) & 31, o0 = (I >> 15) & 1;
    u64 prod = (get_reg(rn, 0) & wmask) * (get_reg(rm, 0) & wmask);
    u64 acc = get_reg(ra, 0) & wmask;
    set_reg(rd, (o0 ? acc - prod : acc + prod) & wmask, 0);
    PC = nextPc; return 1;
  }
  if (((I >> 31) & 1) == 1 && ((I & 0x1FE00000) == 0x1B200000 || (I & 0x1FE00000) == 0x1B400000 ||
       (I & 0x1FE00000) == 0x1BA00000 || (I & 0x1FE00000) == 0x1BC00000)) {   /* multiply long / high */
    int op31 = (I >> 21) & 7, o0 = (I >> 15) & 1, ra = (I >> 10) & 31;
    u64 r;
    if (op31 == 2 || op31 == 6) {
      if (ra != 31) return undef(I);
      u64 a = get_reg(rn, 0), b = get_reg(rm, 0);
      u64 hi, lo;
      mul_u64_wide(a, b, &hi, &lo);
      if (op31 == 2) { if ((i64)a < 0) hi -= b; if ((i64)b < 0) hi -= a; }
      r = hi;
    } else {
      u64 a32 = get_reg(rn, 0) & M32, b32 = get_reg(rm, 0) & M32;
      u64 prod;
      if (op31 == 1) prod = (u64)((i64)(i32)a32 * (i64)(i32)b32);
      else prod = a32 * b32;
      r = o0 ? get_reg(ra, 0) - prod : get_reg(ra, 0) + prod;
    }
    set_reg(rd, r & M64, 0);
    PC = nextPc; return 1;
  }
  return undef(I);
}
static double js_round_mode(double x, int mode) {
  if (mode == 1) return __builtin_ceil(x);
  if (mode == 2) return __builtin_floor(x);
  if (mode == 3) return __builtin_trunc(x);
  if (mode == 4) { double a = __builtin_fabs(x); double r = __builtin_floor(a + 0.5); return x < 0 ? -r : r; }
  double f = __builtin_floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  double m2 = f - 2.0 * __builtin_trunc(f / 2.0);
  return m2 == 0 ? f : f + 1;
}

/* ---------------- Tier-2 JIT hooks (filled in by the JIT section) ---------------- */
static void jit_va_clear(void);
static int jit_run_once(void);
static void jit_flush_va(void) { jit_va_clear(); }

/* ---------------- breakpoints (emu.js: a Set of PC values) ---------------- */
static u64 *bp_keys; static int bp_n;
static void bp_init(void) { if (!bp_keys) { bp_keys = perm_alloc(1024 * 8); memset(bp_keys, 0xFF, 1024 * 8); } }
static int bp_has(u64 pc) {
  if (!bp_n) return 0;
  u64 h = hash64(pc) & 1023;
  while (bp_keys[h] != ~0ULL) { if (bp_keys[h] == pc) return 1; h = (h + 1) & 1023; }
  return 0;
}

/* ---------------- run loop (emu.js run) ---------------- */
static int nx_run(int max) {
  int n = 0;
  if (STATUS == 5) { STATUS = 0; if (!step_core()) return STATUS; n++; }
  while (n < max) {
    if (STATUS == 1 || STATUS == 2 || STATUS == 3 || STATUS == 4) break;
    if (bp_n && bp_has(PC)) {
      STATUS = 5;
      TRAPINFO[0] = 0; ts_cat(TRAPINFO, "breakpoint at PC 0x"); ts_hex(TRAPINFO, PC);
      break;
    }
    if (DAIF != 0x3C0) {
      int took = 0;
      if (!(DAIF & 0x40) && (double)(ICOUNT + IDLESKIP) >= FIREATVT) took = deliver_async(1);
      if (!took && !(DAIF & 0x80) && IRQPIN) deliver_async(0);
    }
    if (JIT_ON) { int k = jit_run_once(); if (k > 0) { n += k; continue; } }
    if (!step_core()) break;
    n++;
  }
  return STATUS;
}

/* ---------------- page-map clear (reset/restore) ---------------- */
static void pm_clear(void) { if (pm_cap) { memset(pm_vals, 0, pm_cap * 4); pm_n = 0; } fetch_pa_base = ~0ULL; fetch_page = NULL; }

/* ---------------- exports (the JS wrapper's machine API) ---------------- */
void nx_init(int tpi) {
  TPI = (u64)tpi;
  gxf_keys[0] = SR(3,0,4,0,1); gxf_keys[1] = SR(3,0,4,0,0); gxf_keys[2] = SR(3,0,5,2,0);
  gxf_keys[3] = SR(3,0,6,0,0); gxf_keys[4] = SR(3,0,12,0,0);
  arena_init();
}
int nx_run_export(int max) { return nx_run(max); }
int nx_step_export(void) { return step_core(); }
u64 nx_icount(void) { return ICOUNT; }
u64 nx_pc(void) { return PC; }
void nx_set_pc(u64 v) { PC = v; }
u64 nx_sp(void) { return SP; }
void nx_set_sp(u64 v) { SP = v; }
int nx_status(void) { return STATUS; }
const char *nx_trapinfo(void) { return TRAPINFO; }
const char *nx_lastexc(void) { return LASTEXC; }
u64 nx_reg(int i) { return X[i]; }
void nx_set_reg(int i, u64 v) { X[i] = v; }
u64 nx_vreg_lo(int i) { return V[i][0]; }
u64 nx_vreg_hi(int i) { return V[i][1]; }
void nx_set_vreg(int i, u64 lo, u64 hi) { V[i][0] = lo; V[i][1] = hi; }
u64 nx_sysreg(int op0, int op1, int crn, int crm, int op2) { return sr_get(sr_key(op0, op1, crn, crm, op2)); }
void nx_set_sysreg(int op0, int op1, int crn, int crm, int op2, u64 v) { sr_set(sr_key(op0, op1, crn, crm, op2), v); }
int nx_sysreg_count(void) { return (int)sr_n; }
u64 nx_daif(void) { return DAIF; }
int nx_curel(void) { return CUREL; }
int nx_mmuon(void) { return MMUON; }
u64 nx_exc_count(void) { return EXCCOUNT; }
u64 nx_async_count(void) { return ASYNCCOUNT; }
u64 nx_gxf_enters(void) { return GXFENTERS; }
int nx_in_gl(void) { return INGL; }
u64 nx_idle_skip(void) { return IDLESKIP; }
u64 nx_vtime(void) { return ICOUNT + IDLESKIP; }
int nx_nzcv(void) { return (fN << 3) | (fZ << 2) | (fC << 1) | fV; }
u64 nx_cntv_deadline(int *has) { *has = CNTV_HAS; return (u64)CNTV_DEADLINE; }
void nx_set_cntv(i64 d, int has) { CNTV_DEADLINE = d; CNTV_HAS = has; recompute_timer(); }
int nx_zva_size(void) { return ZVASIZE; }
void nx_set_zva_size(int n) { ZVASIZE = n; }
void nx_set_irq(int b) { IRQPIN = b; }
void nx_set_ticks(int t) { TPI = (u64)t; recompute_timer(); }
void nx_queue_uart_rx(int byte) { if (uart_rx_n < 4096) uart_rx[uart_rx_n++] = (u8)byte; }
int nx_uart_rx_count(void) { return uart_rx_n; }
int nx_uart_rx_at(int i) { return uart_rx[i]; }
void nx_uart_rx_clear(void) { uart_rx_n = 0; }
void nx_add_device(u64 base, u64 size, int has_claims) { if (NDEV < MAXDEV) { DEVS[NDEV].base = base; DEVS[NDEV].size = size; DEVS[NDEV].has_claims = has_claims; NDEV++; } }
void nx_clear_devices(void) { NDEV = 0; }
u64 nx_read_mem(u64 addr, int size) { return read_mem(addr, size); }
void nx_write_mem(u64 addr, u64 val, int size) { write_mem(addr, val, size); }
u64 nx_read_phys(u64 addr, int size) { return read_phys(addr, size); }
void nx_write_phys(u64 addr, u64 val, int size) { write_phys(addr, val, size); }
void nx_load_bytes(u64 addr, const u8 *ptr, u64 len) { load_bytes(addr, ptr, len); }
u8 *nx_page_ptr(u64 addr) { return page_for(addr, 0); }   /* NULL if the page doesn't exist */
void nx_add_breakpoint(u64 pc) { bp_init(); u64 h = hash64(pc) & 1023; while (bp_keys[h] != ~0ULL) { if (bp_keys[h] == pc) return; h = (h + 1) & 1023; } bp_keys[h] = pc; bp_n++; }
void nx_clear_breakpoints(void) { if (bp_keys) memset(bp_keys, 0xFF, 1024 * 8); bp_n = 0; }
void nx_resume(void) { if (STATUS == 5 || STATUS == 4) STATUS = 0; }
void nx_set_jit(int on) { JIT_ON = on; jit_va_clear(); /* cache maps cleared in the JIT section */ }
/* snapshot enumeration: the wrapper walks pages/sysregs through these cursors */
u64 nx_page_count(void) { return pm_n; }
int nx_page_at(int idx, u64 *key_out, u8 **ptr_out) {   /* idx-th occupied slot, 0/1 */
  if (!pm_cap) return 0;
  u64 seen = 0;
  for (u64 i = 0; i < pm_cap; i++) if (pm_vals[i]) { if (seen == (u64)idx) { *key_out = pm_keys[i]; *ptr_out = arena_base + (u64)(pm_vals[i] - 1) * 4096; return 1; } seen++; }
  return 0;
}
int nx_sysreg_at(int idx, u32 *key_out, u64 *val_out) {
  if (!sr_cap) return 0;
  u64 seen = 0;
  for (u64 i = 0; i < sr_cap; i++) if (sr_keys[i] != 0xFFFFFFFFu) { if (seen == (u64)idx) { *key_out = sr_keys[i]; *val_out = sr_vals[i]; return 1; } seen++; }
  return 0;
}
void nx_sysreg_decode(u32 key, int *op0, int *op1, int *crn, int *crm, int *op2) {
  *op0 = (key >> 13) & 3; *op1 = (key >> 10) & 7; *crn = (key >> 6) & 15; *crm = (key >> 2) & 15; *op2 = key & 7;
}
u64 nx_gxf_bank(int i, int *has) { *has = gxf_bank_has[i]; return gxf_bank_val[i]; }
void nx_restore_begin(void) {
  pm_clear();
  sr_cap = 0; sr_n = 0;
  tlb_clear_all();
  memset(X, 0, 31 * 8); memset(V, 0, sizeof V);
  uart_rx_n = 0;
}
void nx_restore_page(u64 key, const u8 *ptr) { u8 *p = page_for(key << 12, 1); memcpy(p, ptr, 4096); }
void nx_restore_sysreg(u32 key, u64 val) { sr_set(key, val); }
void nx_restore_gxf(int i, u64 val, int has) { gxf_bank_val[i] = val; gxf_bank_has[i] = has; }
void nx_restore_state(u64 sp, u64 spalt, u64 pc, int spsel, int curel, int n, int z, int c, int v,
                      u64 icount, int status, int mmuon, int ingl, u64 gxfenters, i64 cntvd, int cntvhas,
                      int zvasize, u64 exccount, u64 daif, int irqpin, u64 idleskip, u64 asynccount) {
  SP = sp; SPALT = spalt; PC = pc; SPSEL = spsel; CUREL = curel;
  fN = n; fZ = z; fC = c; fV = v;
  ICOUNT = icount; STATUS = status; MMUON = mmuon; INGL = ingl; GXFENTERS = gxfenters;
  CNTV_DEADLINE = cntvd; CNTV_HAS = cntvhas; ZVASIZE = zvasize; EXCCOUNT = exccount;
  DAIF = daif; IRQPIN = irqpin; IDLESKIP = idleskip; ASYNCCOUNT = asynccount;
  recompute_timer();
}
void nx_set_status(int s) { STATUS = s; }
u64 nx_spalt(void) { return SPALT; }
int nx_spsel(void) { return SPSEL; }
int nx_irq_pin(void) { return IRQPIN; }
u64 nx_undef_count(void) { return UNDEF_COUNT; }
u64 nx_last_pc(int i) { return PC_RING[(PC_RING_IDX - 1 - i + 128) & 63]; }
u8 *nx_page_ptr_create(u64 addr) { return page_for(addr, 1); }
/* snapshot scratch protocol: one item at a time, staged through these exports */
static u64 scr_key, scr_val; static u8 *scr_ptr; static char scr_parts[40];
static char str_scratch[512];
char *nx_str_scratch(void) { return str_scratch; }
u64 nx_scratch_key(void) { return scr_key; }
u64 nx_scratch_val(void) { return scr_val; }
u32 nx_scratch_ptr(void) { return (u32)(uintptr_t)scr_ptr; }
const char *nx_scratch_parts(void) { return scr_parts; }
int nx_page_at_full(int idx) {
  if (!pm_cap) return 0;
  u64 seen = 0;
  for (u64 i = 0; i < pm_cap; i++) if (pm_vals[i]) {
    if (seen == (u64)idx) { scr_key = pm_keys[i]; scr_ptr = arena_base + (u64)(pm_vals[i] - 1) * 4096; return 1; }
    seen++;
  }
  return 0;
}
static u64 page_cursor;
void nx_page_cursor_reset(void) { page_cursor = 0; }
int nx_page_next(void) {
  if (!pm_cap) return 0;
  while (page_cursor < pm_cap) {
    u64 i = page_cursor++;
    if (pm_vals[i]) { scr_key = pm_keys[i]; scr_ptr = arena_base + (u64)(pm_vals[i] - 1) * 4096; return 1; }
  }
  return 0;
}
int nx_sysreg_at_full(int idx) {
  if (!sr_cap) return 0;
  u64 seen = 0;
  for (u64 i = 0; i < sr_cap; i++) if (sr_keys[i] != 0xFFFFFFFFu) {
    if (seen == (u64)idx) {
      u32 k = sr_keys[i];
      scr_key = k; scr_val = sr_vals[i];
      scr_parts[0] = 0;
      ts_dec(scr_parts, (k >> 14) & 3); ts_cat(scr_parts, ","); ts_dec(scr_parts, (k >> 11) & 7); ts_cat(scr_parts, ",");
      ts_dec(scr_parts, (k >> 7) & 15); ts_cat(scr_parts, ","); ts_dec(scr_parts, (k >> 3) & 15); ts_cat(scr_parts, ",");
      ts_dec(scr_parts, k & 7);
      return 1;
    }
    seen++;
  }
  return 0;
}
u64 nx_gxf_bank_val(int i) { return gxf_bank_val[i]; }
int nx_scratch_flag(int i) { return gxf_bank_has[i]; }
int nx_cntv_has(void) { return CNTV_HAS; }
i64 nx_cntv_deadline_val(void) { return CNTV_DEADLINE; }
void nx_set_trapinfo(const char *s) { ts_copy(TRAPINFO, s); }
void nx_set_lastexc(const char *s) { ts_copy(LASTEXC, s); }
void nx_reset(void) {   /* emu.js reset(): note the TLB and excCount survive, as in the JS */
  pm_clear();
  sr_cap = 0; sr_n = 0;
  memset(gxf_bank_val, 0, sizeof gxf_bank_val); memset(gxf_bank_has, 0, sizeof gxf_bank_has);
  INGL = 0; SPSEL = 1; SPALT = 0; CUREL = 1; GXFENTERS = 0;
  fetch_pa_base = ~0ULL; fetch_page = NULL;
  CNTV_HAS = 0; DAIF = 0x3C0; IRQPIN = 0; IDLESKIP = 0; FIREATVT = 1.0 / 0.0; ASYNCCOUNT = 0;
  memset(X, 0, 31 * 8); memset(V, 0, sizeof V);
  SP = 0; PC = 0; fN = fZ = fC = fV = 0;
  ICOUNT = 0; STATUS = 0; TRAPINFO[0] = 0; MMUON = 0;
  /* devices, uartRxQueue and breakpoints survive reset(), as in emu.js */
}
/* ---------------- Tier-2 JIT support ----------------
 * The translator lives in JS (nx/js/nxjit.js) and emits small Wasm modules
 * that share this module's memory. Register/flag state is mirrored into the
 * JST array (in linear memory) while a block runs:
 *   [0..30] X0..X30   [31] current SP   [32] NZCV (N<<3|Z<<2|C<<1|V)
 *   [33] published PC (fault ELR)       [34] published insn count (delta)
 *   [35] fault flag (FRECC holds it)    [36] next PC on clean exit
 *   [37] stop status (set by generic)   [40+2i]/[41+2i] V[i] lo/hi
 * Blocks call nx_jit_read/nx_jit_write for memory (full interpreter
 * semantics) and nx_jit_generic for one interpreter-executed instruction.
 * The protocol mirrors emu.js's JS JIT (J.at publish-before-access, generic
 * publish-before-step, fault delivery from the published PC). */
static int JIT_SYNC_V = 1;              /* clear for blocks with no generic insn: V regs cannot change */
void nx_jit_set_sync_v(int on) { JIT_SYNC_V = on; }
static u8 jit_page_bits[131072];        /* one bit per 4K RAM page: has compiled blocks */
static void jit_va_clear(void) { if (JIT_ON) js_jit_flush_va(); }
static int jit_run_once(void) { return js_jit_try_run(); }
u64 nx_jit_stat(int i) { (void)i; return 0; }   /* counters live in the JS translator */
u64 *nx_jit_state_ptr(void) { return JST; }
int nx_jit_page_exists(u64 pa) { return page_for(pa, 0) != NULL; }
void nx_jit_mark_page(u64 pa) { u64 pg = pa >> 12; if (pg < (1 << 20)) jit_page_bits[pg >> 3] |= (u8)(1u << (pg & 7)); }
void nx_jit_unmark_page(u64 pa) { u64 pg = pa >> 12; if (pg < (1 << 20)) jit_page_bits[pg >> 3] &= (u8)~(1u << (pg & 7)); }
static int jit_page_marked(u64 pa) { u64 pg = pa >> 12; return pg < (1 << 20) && ((jit_page_bits[pg >> 3] >> (pg & 7)) & 1); }
int nx_jit_blocked(void) {              /* the JS JIT's jitRun refusal conditions */
  if (INGL || bp_n) return 1;
  if (DAIF != 0x3C0 && ((!(DAIF & 0x40) && (double)(ICOUNT + IDLESKIP) + 64 >= FIREATVT) || (!(DAIF & 0x80) && IRQPIN))) return 1;
  return 0;
}
static void jit_sync_out(void) {        /* statics -> JST (block entry / after generic) */
  /* X and SP are JST slots already (shared storage); only NZCV and V cross. */
  JST[32] = ((u64)fN << 3) | ((u64)fZ << 2) | ((u64)fC << 1) | (u64)fV;
  if (JIT_SYNC_V) for (int i = 0; i < 32; i++) { JST[40 + 2 * i] = V[i][0]; JST[41 + 2 * i] = V[i][1]; }
}
static void jit_sync_in(void) {         /* JST -> statics (block exit) */
  fN = (int)(JST[32] >> 3) & 1; fZ = (int)(JST[32] >> 2) & 1; fC = (int)(JST[32] >> 1) & 1; fV = (int)JST[32] & 1;
  if (JIT_SYNC_V) for (int i = 0; i < 32; i++) { V[i][0] = JST[40 + 2 * i]; V[i][1] = JST[41 + 2 * i]; }
}
i64 nx_jit_prep(u64 va) {               /* returns PA of the block start, or -1 to use the interpreter */
  u64 pa;
  if (MMUON) {
    QUIETWALK = 1; pa = walk_tables(va); int wf = WALK_FAILED; QUIETWALK = 0;
    if (wf) return -1;
  } else pa = va;
  if (!is_ram(pa)) return -1;
  jit_sync_out();
  JST[33] = va; JST[34] = 0; JST[35] = 0; JST[36] = va; JST[37] = 0;
  INSTEP = 1;
  return (i64)pa;
}
void nx_jit_prep_fast(u64 va) {        /* vaFast hit: state sync only, translation already trusted */
  jit_sync_out();
  JST[33] = va; JST[34] = 0; JST[35] = 0; JST[36] = va; JST[37] = 0;
  INSTEP = 1;
}
u64 nx_jit_read(u64 va, int size) {
  CURINSNPC = JST[33]; PC = JST[33];
  u64 r = read_mem(va, size);
  if (G_THROW) JST[35] = 1;
  else if (STATUS != 0) { JST[37] = STATUS; if (STATUS == 2) { TRAPINFO[0] = 0; ts_cat(TRAPINFO, "fault in JIT block at 0x"); ts_hex(TRAPINFO, JST[33]); } }
  return r;
}
void nx_jit_write(u64 va, u64 val, int size) {
  CURINSNPC = JST[33]; PC = JST[33];
  write_mem(va, val, size);
  if (G_THROW) JST[35] = 1;
  else if (STATUS != 0) { JST[37] = STATUS; if (STATUS == 2) { TRAPINFO[0] = 0; ts_cat(TRAPINFO, "fault in JIT block at 0x"); ts_hex(TRAPINFO, JST[33]); } }
}
int nx_jit_generic(u32 word) {          /* one instruction through the interpreter decode */
  jit_sync_in();
  PC = JST[33]; CURINSNPC = PC;
  u64 saved_ic = ICOUNT;
  ICOUNT = saved_ic + JST[34];          /* J.at published count: step_body's own bump then makes it base+n+1, */
  int r = step_body(word, 1);           /* exactly what the interpreter sees executing this instruction */
  ICOUNT = saved_ic;                    /* the block's published count governs the final total */
  JST[36] = PC;
  jit_sync_out();
  if (G_THROW) { JST[35] = 1; return 0; }
  if (STATUS != 0) { JST[37] = STATUS; return 0; }
  return r;
}
int nx_jit_commit(void) {               /* finalize a block run; returns progress count for nx_run */
  INSTEP = 0;
  jit_sync_in();
  ICOUNT += JST[34];
  if (JST[35]) {                        /* fault inside the block: deliver from the published PC */
    G_THROW = 0;
    PC = JST[33];
    if (deliver_exception_rec(FRECC.undef, FRECC.perm, FRECC.fetch, FRECC.write, FRECC.va, FRECC.level, JST[33])) STATUS = 0;
    else {
      STATUS = 2; TRAPINFO[0] = 0; ts_cat(TRAPINFO, "fault in JIT block at 0x"); ts_hex(TRAPINFO, JST[33]);
      PC = JST[33];
    }
    return JST[34] > 0 ? (int)JST[34] : 1;
  }
  if (JST[37]) { STATUS = (int)JST[37]; PC = JST[33]; return JST[34] > 0 ? (int)JST[34] : 1; }
  PC = JST[36];
  return (int)JST[34];
}
