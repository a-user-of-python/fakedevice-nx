#!/usr/bin/env python3
"""strref.py <substring> : find C strings containing substring and their ADRP+ADD code refs"""
import struct, sys, re
exec(open('/home/user/fakedevice/tools/dis.py').read().split('va = int')[0])
def off2va(off):
    for v, vs, fo, fs, n in S:
        if fo <= off < fo + fs: return v + off - fo
pat = sys.argv[1].encode()
targets = []
for mt in re.finditer(re.escape(pat), b):
    s = b.rfind(b'\0', 0, mt.start()) + 1; e = b.find(b'\0', mt.start())
    targets.append((off2va(s), b[s:e][:100]))
targets = list(dict(targets).items())
for va, t in targets: print('string', hex(va), t)
want = {va for va, t in targets}
for sv, vs, fo, fs, n in S:
    if n != b'__TEXT_EXEC': continue
    for o in range(fo, fo + fs - 4, 4):
        i = struct.unpack_from('<I', b, o)[0]
        if (i & 0x9F000000) != 0x90000000: continue
        pc = sv + o - fo; imm = ((i >> 29) & 3) | (((i >> 5) & 0x7FFFF) << 2)
        if imm & (1 << 20): imm -= 1 << 21
        page = (pc & ~0xfff) + (imm << 12)
        for k in (1, 2, 3):
            j = struct.unpack_from('<I', b, o + 4 * k)[0]
            if (j & 0xFFC00000) == 0x91000000 and (j >> 5 & 31) == (i & 31):
                tva = page + ((j >> 10) & 0xFFF)
                if tva in want: print('  ref', hex(pc), '->', hex(tva))
                break
