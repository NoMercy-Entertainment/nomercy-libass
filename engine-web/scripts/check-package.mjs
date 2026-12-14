import { copyFileSync, readFileSync, statSync } from 'node:fs';

const required = ['renderer.js', 'default.ttf', 'nomercy-libass-worker.js',
  'nomercy-libass-worker.wasm', 'nomercy-libass-worker.data'];
for (const name of required) {
  if (!statSync('dist/worker/' + name).size) throw Error('Empty worker asset ' + name);
}
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const payload = JSON.parse(readFileSync('dist/worker/payload.json', 'utf8'));
if (payload.version !== version) {
  if (process.env.npm_lifecycle_event === 'prepublishOnly' || process.env.CI) {
    throw Error('Stage the matching native build before publishing');
  }
  console.warn('Local bootstrap package uses native release ' + payload.version);
}
copyFileSync('../engine-kmp/NOTICE-fonts.md', 'dist/NOTICE-fonts.md');
