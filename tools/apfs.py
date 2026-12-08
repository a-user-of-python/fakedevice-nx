"""Minimal APFS container reader/writer helpers (Apple File System Reference, 2020)."""
import struct
BS = 4096

def fletcher64(data):
    s1 = s2 = 0
    for (w,) in struct.iter_unpack('<I', data):
        s1 = (s1 + w) % 0xFFFFFFFF; s2 = (s2 + s1) % 0xFFFFFFFF
    c1 = 0xFFFFFFFF - ((s1 + s2) % 0xFFFFFFFF); c2 = 0xFFFFFFFF - ((s1 + c1) % 0xFFFFFFFF)
    return (c2 << 32) | c1

def cksum(block):
    return fletcher64(block[8:])

def seal(block):
    b = bytearray(block); struct.pack_into('<Q', b, 0, cksum(b)); return bytes(b)

def hdr(b):
    ck, oid, xid, typ, sub = struct.unpack_from('<QQQII', b, 0)
    return dict(oid=oid, xid=xid, type=typ & 0xFFFF, flags=typ >> 16, subtype=sub, ok=(ck == cksum(b)))

class Disk:
    def __init__(self, path, overlay=None):
        self.f = open(path, 'rb'); self.ov = {} if overlay is None else overlay
    def read(self, blk):
        if blk in self.ov: return self.ov[blk]
        self.f.seek(blk * BS); return self.f.read(BS)
    def write(self, blk, data):
        assert len(data) == BS; self.ov[blk] = bytes(data)

NX = dict(magic=32, block_size=36, block_count=40, features=48, ro_compat=56, incompat=64, uuid=72,
          next_oid=88, next_xid=96, xp_desc_blocks=104, xp_data_blocks=108, xp_desc_base=112, xp_data_base=120,
          xp_desc_next=128, xp_data_next=132, xp_desc_index=136, xp_desc_len=140, xp_data_index=144, xp_data_len=148,
          spaceman_oid=152, omap_oid=160, reaper_oid=168, max_file_systems=180, fs_oid=184)

def nx_fields(b):
    g = lambda o, f='<Q': struct.unpack_from(f, b, o)[0]
    d = {k: g(o, '<I' if k in ('block_size','xp_desc_blocks','xp_data_blocks','xp_desc_next','xp_data_next','xp_desc_index','xp_desc_len','xp_data_index','xp_data_len','max_file_systems') else '<Q') for k, o in NX.items() if k not in ('magic','uuid','fs_oid')}
    d['fs_oid'] = [x for x in struct.unpack_from('<100Q', b, 184) if x]
    return d

# ---- B-tree node (btree_node_phys_t) ----
def btn(b):
    flags, level, nkeys = struct.unpack_from('<HHI', b, 32)
    toff, tlen, foff, flen, kfo, kfl, vfo, vfl = struct.unpack_from('<8H', b, 40)
    return dict(flags=flags, level=level, nkeys=nkeys, toc=(toff, tlen), free=(foff, flen), kfree=(kfo, kfl), vfree=(vfo, vfl))

def btn_entries(b, fixed=None, root=False):
    """Yield (key bytes, value bytes). fixed=(klen, vlen) for fixed-size trees (omap: 16,16)."""
    n = btn(b); toc = 56 + n['toc'][0]; kstart = 56 + n['toc'][0] + n['toc'][1]
    vend = BS - (40 if (n['flags'] & 1) else 0)
    out = []
    for i in range(n['nkeys']):
        if n['flags'] & 4:   # fixed kv
            k, v = struct.unpack_from('<HH', b, toc + 4 * i); kl, vl = fixed
            if n['level'] > 0: vl = 8
        else:
            k, kl, v, vl = struct.unpack_from('<HHHH', b, toc + 8 * i)
        key = b[kstart + k: kstart + k + kl]
        val = b[vend - v: vend - v + vl] if v != 0xFFFF else b''
        out.append((key, val))
    return out

def btinfo(b):
    return struct.unpack_from('<IIIIIIQQ', b, BS - 40)

def omap_lookup(d, omap_paddr, oid, xid=1 << 62):
    om = d.read(omap_paddr); node = d.read(struct.unpack_from('<Q', om, 48)[0]); best = None
    while True:
        n = btn(node); ents = btn_entries(node, (16, 16)); cand = None
        for k, v in ents:
            ko, kx = struct.unpack('<QQ', k)
            if (ko, kx) <= (oid, xid): cand = (ko, kx, v)
        if n['level'] == 0:
            if cand and cand[0] == oid: return struct.unpack('<IIQ', cand[2])[2]
            return None
        node = d.read(struct.unpack('<Q', cand[2])[0])

def walk_fs(d, vomap, root_oid, fn):
    node = d.read(omap_lookup(d, vomap, root_oid))
    def rec(node):
        n = btn(node)
        for k, v in btn_entries(node):
            if n['level'] > 0: rec(d.read(omap_lookup(d, vomap, struct.unpack('<Q', v)[0])))
            elif fn(k, v) is False: raise StopIteration
    try: rec(node)
    except StopIteration: pass

def _crc32c_table():
    t = []
    for i in range(256):
        c = i
        for _ in range(8): c = (c >> 1) ^ 0x82F63B78 if c & 1 else c >> 1
        t.append(c)
    return t
_T = _crc32c_table()
def crc32c(data, crc=0xFFFFFFFF):
    for b in data: crc = _T[(crc ^ b) & 0xFF] ^ (crc >> 8)
    return crc

def drec_hash(name):
    import unicodedata
    s = unicodedata.normalize('NFD', name)
    h = crc32c(b''.join(struct.pack('<I', ord(c)) for c in s)) & 0x3FFFFF
    return h  # stored as (hash << 10) | (len(utf8)+1)

def drec_key(parent, name):
    nb = name.encode() + b'\0'
    return struct.pack('<QI', (9 << 60) | parent, (drec_hash(name) << 10) | len(nb)) + nb
