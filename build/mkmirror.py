#!/usr/bin/env python3
"""Pack tool: mirror real N104AP device-tree data into the translator pack.

Reads the device tree extracted from the IPSW (build/devicetree-n104ap.bin, an Apple
file that is never committed), takes the named /arm-io children verbatim into
pack.armIoMirror, and the named real arm-io properties into pack.armIo.extraProps.
References to the real AIC phandle are remapped to the pack's AIC
(recorded per property as remappedFrom). Writes all three pack copies.

usage: mkmirror.py --nodes ans,sart-ans,pmgr --armio-props usbphy-frequency,...
"""
import struct, json, re, sys, argparse
p = argparse.ArgumentParser(); p.add_argument('--nodes', required=True); p.add_argument('--armio-props', default='')
args = p.parse_args()
B = open('devicetree-n104ap.bin', 'rb').read()
def parse(o=0):
    np_, nk = struct.unpack_from('<II', B, o); o += 8; props = []
    for _ in range(np_):
        n = B[o:o+32].split(b'\0')[0].decode(); l = struct.unpack_from('<I', B, o+32)[0] & 0x7fffffff
        props.append((n, B[o+36:o+36+l])); o += 36 + ((l + 3) & ~3)
    kids = []
    for _ in range(nk): k, o = parse(o); kids.append(k)
    return {'props': props, 'kids': kids}, o
root, _ = parse()
nm = lambda n: dict(n['props']).get('name', b'').split(b'\0')[0].decode()
armio = [k for k in root['kids'] if nm(k) == 'arm-io'][0]
src = open('boot.js').read(); m = re.search(r'const BUILTIN_PACK = (\{.*\});\n', src); pack = json.loads(m.group(1))
REAL_AIC = struct.unpack('<I', dict([k for k in armio['kids'] if nm(k) == 'aic'][0]['props'])['AAPL,phandle'])[0]
def conv(n):
    props = []
    for k, v in n['props']:
        e = {'name': k, 'hex': v.hex()}
        if k == 'interrupt-parent' and struct.unpack('<I', v)[0] == REAL_AIC:
            e['hex'] = struct.pack('<I', pack['aic']['phandle']).hex(); e['remappedFrom'] = REAL_AIC
        props.append(e)
    return {'name': nm(n), 'props': props, 'children': [conv(c) for c in n['kids']]}
want = [x for x in args.nodes.split(',') if x]
pack['armIoMirror'] = [conv([k for k in armio['kids'] if nm(k) == w][0]) for w in want]
ap = dict(armio['props'])
pack['armIo']['extraProps'] = [{'name': k, 'hex': ap[k].hex()} for k in args.armio_props.split(',') if k]
src = src[:m.start(1)] + json.dumps(pack, separators=(',', ':')) + src[m.end(1):]
open('boot.js', 'w').write(src)
for f in ('translator-pack-iphone11.json', '../docs/translator-pack-iphone11.json'): json.dump(pack, open(f, 'w'), indent=2)
print('mirrored', want, '| arm-io extra props', [e['name'] for e in pack['armIo']['extraProps']])
