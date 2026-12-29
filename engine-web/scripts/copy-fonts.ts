// Puts the shipped script fonts and their licenses next to the built loader, where its
// literal asset paths point. A bundler then publishes each file with a content hash.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';

const source = '../native/fonts/fallback';

mkdirSync('dist/shipped', { recursive: true });

for (const name of readdirSync(source)) {
	copyFileSync(`${source}/${name}`, `dist/shipped/${name}`);
}
