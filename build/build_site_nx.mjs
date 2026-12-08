// Regenerates docs/index.html for FakeDevice NX: same page as the fork's
// site, but the embedded core script is the NX bridge (nxjit.js + nxemu.js +
// the repo's unchanged boot.js + the NX page adapter) instead of emu.js,
// and docs/nxcore.wasm is copied next to it. Adds the visible NX marker
// (header pill + a Core stat card with the live backend indicator).
import { readFileSync, writeFileSync, copyFileSync } from 'fs';
const page = new URL('../docs/index.html', import.meta.url);
const rd = (u) => readFileSync(u, 'utf8');
const parts = [
  rd(new URL('../nx/js/nxjit.js', import.meta.url)),
  rd(new URL('../nx/js/nxemu.js', import.meta.url)),
  rd(new URL('./boot.js', import.meta.url)),
  rd(new URL('../nx/js/nxpage.js', import.meta.url)),
];
if (parts.some(s => s.includes('</script'))) throw new Error('script body contains </script');
const core = parts.map(s => s.endsWith('\n') ? s : s + '\n').join('');
let h = rd(page);
// 1) swap the core script
const i = h.indexOf('<script>') + 8, j = h.indexOf('</script>', i);
if (i < 8 || j < 0) throw new Error('core script not found');
h = h.slice(0, i) + '\n' + core + h.slice(j);
// 2) NX markers (idempotent)
h = h.replace('<title>Krnl11* — the real iOS kernel on a fake iPhone 11</title>',
              '<title>FakeDevice NX — the real iOS kernel on a fake iPhone 11, WebAssembly core</title>');
if (!h.includes('id="nxpill"'))
  h = h.replace('<span class="pill" id="runpill">idle</span>',
                '<span class="pill" id="runpill">idle</span>\n  <span class="pill" id="nxpill">NX — WebAssembly core (loading)</span>');
if (!h.includes('id="s_core"'))
  h = h.replace('<div class="stat"><div class="k">JIT blocks · hit</div><div class="v" id="s_jit">—</div></div>',
                '<div class="stat"><div class="k">Core</div><div class="v" id="s_core">Wasm · loading</div></div>\n    <div class="stat"><div class="k">JIT blocks · hit</div><div class="v" id="s_jit">—</div></div>');
writeFileSync(page, h);
copyFileSync(new URL('../nx/nxcore.wasm', import.meta.url), new URL('../docs/nxcore.wasm', import.meta.url));
console.log('docs/index.html NX core updated:', core.length, 'chars; nxcore.wasm copied');
