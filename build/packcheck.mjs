// packcheck: the three pack copies (build JSON, docs JSON, BUILTIN_PACK in boot.js) must be identical.
import { readFileSync } from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { BUILTIN_PACK } = require('./boot.js');
const a = JSON.parse(readFileSync('./translator-pack-iphone11.json', 'utf8'));
const b = JSON.parse(readFileSync('../docs/translator-pack-iphone11.json', 'utf8'));
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const ok = same(a, b) && same(a, BUILTIN_PACK);
console.log(ok ? 'packcheck: 3 copies identical' : 'packcheck: MISMATCH');
process.exit(ok ? 0 : 1);
