#!/usr/bin/env python3
"""Find branches (B/BL/B.cond/CBZ/CBNZ/TBZ/TBNZ) to a target VA within +-window: xref.py <target> [window_hex]"""
import sys, struct
sys.argv += ['800000'] if len(sys.argv) < 3 else []
exec(open('/home/user/fakedevice/tools/dis.py').read().split('va = int')[0])
t = int(sys.argv[1], 16); w = int(sys.argv[2], 16)
def sx(v, bits): return v - (1 << bits) if v & (1 << (bits - 1)) else v
for va in range(t - w, t + w, 4):
    off = va2off(va)
    if off is None: continue
    i = struct.unpack_from('<I', b, off)[0]; tgt = None
    if (i & 0x7C000000) == 0x14000000: tgt = va + 4 * sx(i & 0x3FFFFFF, 26)
    elif (i & 0xFF000010) == 0x54000000 or (i & 0x7E000000) == 0x34000000: tgt = va + 4 * sx((i >> 5) & 0x7FFFF, 19)
    elif (i & 0x7E000000) == 0x36000000: tgt = va + 4 * sx((i >> 5) & 0x3FFF, 14)
    if tgt == t: print(hex(va), hex(i))
