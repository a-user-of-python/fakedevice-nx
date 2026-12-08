#!/usr/bin/env python3
"""Disassemble kernelcache VA range: dis.py <va_hex> <count>"""
import sys, struct, subprocess
KC = '/home/user/fakedevice/kernelcache/kernelcache.raw'
b = open(KC, 'rb').read()
def segs():
    ncmds = struct.unpack_from('<I', b, 16)[0]; o = 32; out = []
    for _ in range(ncmds):
        cmd, sz = struct.unpack_from('<II', b, o)
        if cmd == 0x19:
            name = b[o+8:o+24].rstrip(b'\0'); va, vs, fo, fs = struct.unpack_from('<QQQQ', b, o+24); out.append((va, vs, fo, fs, name))
        o += sz
    return out
S = segs()
def va2off(va):
    for v, vs, fo, fs, n in S:
        if v <= va < v + fs: return fo + va - v
va = int(sys.argv[1], 16); n = int(sys.argv[2])
off = va2off(va); words = b[off:off + 4*n]
hexs = ' '.join('0x%02x' % x for x in words)
r = subprocess.run(['llvm-mc', '--disassemble', '--triple=aarch64', '-mattr=+v8.5a,+pauth'], input=hexs, capture_output=True, text=True)
lines = [l.strip() for l in r.stdout.splitlines() if l.strip() and not l.strip().startswith('.text')]
for i, l in enumerate(lines): print(f'{va + 4*i:x}: {l}')
