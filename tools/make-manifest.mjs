// Writes <dir>/ota-manifest.json: every shipped file with its SHA-256, plus a content revision.
// Usage: node tools/make-manifest.mjs www        (the CI workflows run this automatically)
import { readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
const root = process.argv[2] || 'www';
const SKIP = new Set(['sw.js', 'ota-manifest.json']);
const files = {};
(function walk(d) {
  for (const n of readdirSync(d).sort()) {
    if (n.startsWith('.')) continue;
    const p = join(d, n), st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    const rel = relative(root, p).split(sep).join('/');
    if (SKIP.has(rel)) continue;
    files[rel] = { h: createHash('sha256').update(readFileSync(p)).digest('hex'), s: st.size };
  }
})(root);
const html = readFileSync(join(root, 'index.html'), 'utf8');
const build = +(/window\.BUILD_ID\s*=\s*(\d+)/.exec(html) || [])[1];
const version = (/window\.APP_VERSION\s*=\s*'([^']+)'/.exec(html) || [])[1] || 'unknown';
if (!build) { console.error('BUILD_ID not found in index.html'); process.exit(1); }
const rev = createHash('sha256').update(Object.entries(files).map(([k, v]) => k + ':' + v.h).join('\n')).digest('hex').slice(0, 24);
writeFileSync(join(root, 'ota-manifest.json'), JSON.stringify({ app: 'remi-nusantara', version, build, rev, files }, null, 1) + '\n');
console.log(`ota-manifest.json: ${Object.keys(files).length} files, build ${build}, rev ${rev}`);
