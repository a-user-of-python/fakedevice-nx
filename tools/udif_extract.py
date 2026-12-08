#!/usr/bin/env python3
"""Extract one partition (default Apple_APFS) from an Apple UDIF dmg to a raw image.
Usage: udif_extract.py <in.dmg> <out.img> [partition-substring]   (needs the 'lzfse' module)"""
import struct, plistlib, sys, zlib, bz2, lzma, lzfse
src, dst = sys.argv[1], sys.argv[2]; want = sys.argv[3] if len(sys.argv) > 3 else "Apple_APFS"
f = open(src, "rb"); f.seek(-512, 2); k = f.read(512); assert k[:4] == b"koly"
data_off = struct.unpack(">Q", k[0x18:0x20])[0]
xo, xl = struct.unpack(">QQ", k[0xd8:0xe8]); f.seek(xo); pl = plistlib.loads(f.read(xl))
blk = next(b for b in pl["resource-fork"]["blkx"] if want in b["Name"])
d = blk["Data"]; n = struct.unpack(">I", d[200:204])[0]
sectors = struct.unpack(">Q", d[16:24])[0]
out = open(dst, "wb"); out.truncate(sectors * 512)
for i in range(n):
    t, _, s0, sc, co, cl = struct.unpack(">IIQQQQ", d[204 + 40 * i:244 + 40 * i])
    if t in (0xffffffff, 2, 0): continue
    f.seek(data_off + co); c = f.read(cl)
    if t == 1: raw = c
    elif t == 0x80000005: raw = zlib.decompress(c)
    elif t == 0x80000006: raw = bz2.decompress(c)
    elif t == 0x80000007: raw = lzfse.decompress(c)
    elif t == 0x80000008: raw = lzma.decompress(c)
    else: sys.exit(f"chunk type {t:#x}")
    assert len(raw) == sc * 512, (i, len(raw), sc)
    out.seek(s0 * 512); out.write(raw)
    if i % 500 == 0: print(i, "/", n, flush=True)
out.close(); print("sectors", sectors, "bytes", sectors * 512)
