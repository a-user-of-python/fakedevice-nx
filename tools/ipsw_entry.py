#!/usr/bin/env python3
"""Range-download one entry out of Apple's iOS 14.8 (18H17) iPhone12,1 IPSW.
Usage: ipsw_entry.py <entry-name> <out>   (stored entries are streamed to disk;
deflated entries are inflated). Output is Apple's binary: local only, never commit."""
import json, struct, sys, urllib.request, zlib, os
NAME, OUT = sys.argv[1], sys.argv[2]
API = "https://api.ipsw.me/v4/device/iPhone12,1?type=ipsw"
d = json.load(urllib.request.urlopen(API, timeout=60))
URL = next(f["url"] for f in d["firmwares"] if f.get("buildid") == "18H17")
def rget(a, b):
    r = urllib.request.Request(URL, headers={"Range": f"bytes={a}-{b}"})
    return urllib.request.urlopen(r, timeout=300).read()
size = int(urllib.request.urlopen(urllib.request.Request(URL, headers={"Range": "bytes=0-0"})).headers["Content-Range"].rsplit("/", 1)[1])
tail = rget(size - (1 << 20), size - 1); i = tail.rfind(b"PK\x05\x06")
loc = tail[i - 20:i]; z64 = struct.unpack("<IIQI", loc)[2]
rec = rget(z64, z64 + 55); cd_size, cd_off = struct.unpack("<QQ", rec[40:56])
cd = rget(cd_off, cd_off + cd_size - 1); p = 0; ent = None
while cd[p:p+4] == b"PK\x01\x02":
    f = struct.unpack("<IHHHHHHIIIHHHHHII", cd[p:p+46]); method, csize, usize, nlen, elen, clen, lh = f[4], f[8], f[9], f[10], f[11], f[12], f[16]
    name = cd[p+46:p+46+nlen].decode(); ex = cd[p+46+nlen:p+46+nlen+elen]; q = 0
    while q + 4 <= len(ex):
        t, s = struct.unpack("<HH", ex[q:q+4]); b = ex[q+4:q+4+s]; o = 0
        if t == 1:
            if usize == 0xFFFFFFFF: usize = struct.unpack("<Q", b[o:o+8])[0]; o += 8
            if csize == 0xFFFFFFFF: csize = struct.unpack("<Q", b[o:o+8])[0]; o += 8
            if lh == 0xFFFFFFFF: lh = struct.unpack("<Q", b[o:o+8])[0]; o += 8
        q += 4 + s
    if name == NAME: ent = (method, csize, usize, lh)
    p += 46 + nlen + elen + clen
method, csize, usize, lh = ent
h = rget(lh, lh + 29); start = lh + 30 + struct.unpack("<HH", h[26:30])[0] + struct.unpack("<HH", h[26:30])[1]
print(NAME, "method", method, "csize", csize, "usize", usize, flush=True)
if method == 8:
    open(OUT, "wb").write(zlib.decompress(rget(start, start + csize - 1), -15))
else:
    have = os.path.getsize(OUT) if os.path.exists(OUT) else 0
    with open(OUT, "ab") as f:
        CH = 64 << 20
        for a in range(have, csize, CH):
            f.write(rget(start + a, start + min(csize, a + CH) - 1)); print("got", min(csize, a + CH), flush=True)
print("done", OUT, os.path.getsize(OUT))
