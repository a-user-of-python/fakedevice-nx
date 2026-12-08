#!/usr/bin/env python3
"""apfs_cat.py <path-in-System-volume> <out> [offset len]: extract a file (or a range) from the System volume
using rootfs/sysrecs.pkl (System fs records) and the raw container image. Reports inode flags/xattrs and extents."""
import pickle, struct, sys
BS = 4096
recs = pickle.load(open('rootfs/sysrecs.pkl', 'rb'))
J_INODE, J_XATTR, J_EXT, J_DREC = 3, 4, 8, 9
def kids(ino): return {k[12:-1].decode(): struct.unpack_from('<Q', v)[0] for t, k, v in recs.get(ino, []) if t == J_DREC}
ino = 2
for part in sys.argv[1].strip('/').split('/'): ino = kids(ino)[part]
iv = next(v for t, k, v in recs[ino] if t == J_INODE)
private_id = struct.unpack_from('<Q', iv, 8)[0]; iflags = struct.unpack_from('<Q', iv, 48)[0]
print('ino', ino, 'private_id', private_id, 'internal_flags', hex(iflags))
for t, k, v in recs[ino]:
    if t == J_XATTR: print('xattr', k[12:-1].decode(errors='replace'), len(v))
exts = sorted((struct.unpack_from('<Q', k, 8)[0], struct.unpack_from('<QQ', v)) for t, k, v in recs.get(private_id, []) if t == J_EXT)
size = sum(lf & ((1 << 56) - 1) for la, (lf, pb) in exts)
print('extents', len(exts), 'bytes', size, 'first', [(hex(la), hex(lf & ((1<<56)-1)), pb) for la, (lf, pb) in exts[:4]])
off = int(sys.argv[3], 0) if len(sys.argv) > 3 else 0; ln = int(sys.argv[4], 0) if len(sys.argv) > 4 else size - off
img = open('rootfs/rootfs-18H17.img', 'rb'); out = bytearray()
for la, (lf, pb) in exts:
    n = lf & ((1 << 56) - 1); a, b = max(off, la), min(off + ln, la + n)
    if a < b: img.seek(pb * BS + (a - la)); out += img.read(b - a)
open(sys.argv[2], 'wb').write(out); print('wrote', len(out))
