// Regenerates the core inside docs/index.html from build/ sources: emu.js + simdx.js + boot.js
// (one <script>, the page's first). Run after any core change; keeps the site and the repo core identical.
import { readFileSync, writeFileSync } from 'fs';
const page = new URL('../docs/index.html', import.meta.url);
const src = ['emu.js', 'simdx.js', 'boot.js'].map(f => readFileSync(new URL('./' + f, import.meta.url), 'utf8'));
if (src.some(s => s.includes('</script'))) throw new Error('script body contains </script');
const core = src.map(s => s.endsWith('\n') ? s : s + '\n').join('');
let h = readFileSync(page, 'utf8');
const i = h.indexOf('<script>') + 8, j = h.indexOf('</script>', i);
h = h.slice(0, i) + '\n' + core + h.slice(j);
writeFileSync(page, h);
console.log('docs/index.html core updated:', core.length, 'chars');
