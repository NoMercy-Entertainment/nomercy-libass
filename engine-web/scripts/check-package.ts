import './check-boundary.ts';
import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, readFileSync, statSync } from 'node:fs';

const { version, repository } = JSON.parse(readFileSync('package.json', 'utf8'));

// npm refuses a provenance publish whose package does not name the source repository.
if (repository?.url !== 'git+https://github.com/NoMercy-Entertainment/nomercy-libass.git') {
	throw Error('package.json must name the GitHub repository for npm provenance');
}

const required = ['renderer.js', 'default.ttf', 'nomercy-libass-worker.js',
	'nomercy-libass-worker.wasm', 'nomercy-libass-worker.data'];

for (const name of required) {
	if (!statSync('dist/worker/' + name).size)
		throw Error('Empty worker asset ' + name);
}

for (const name of readdirSync('../native/fonts/fallback')) {
	if (!statSync('dist/shipped/' + name).size)
		throw Error('Empty shipped font file ' + name);
}

const payload = JSON.parse(readFileSync('dist/worker/payload.json', 'utf8'));

for (const name of required) {
	if (name === 'renderer.js') continue; // Built from TypeScript after staging.

	const hash = createHash('sha256').update(readFileSync('dist/worker/' + name)).digest('hex');

	if (payload.sha256?.[name] !== hash)
		throw Error('Restage the native worker before packing. Missing or mismatched digest for ' + name);
}

if (payload.version === version) {
	const glue = readFileSync('dist/worker/nomercy-libass-worker.js', 'utf8');

	const methods = ['_ass_set_font_scale', '_ass_set_pixel_aspect', '_ass_set_margins',
		'_ass_set_use_margins'];

	for (const method of methods) {
		if (!glue.includes(method))
			throw Error('Missing native Wasm export ' + method);
	}
}

if (payload.version !== version) {
	if (process.env.npm_lifecycle_event === 'prepublishOnly' || process.env.CI) {
		throw Error('Stage the matching native build before publishing');
	}

	console.warn('Local bootstrap package uses native release ' + payload.version);
}

copyFileSync('../engine-kmp/NOTICE-fonts.md', 'dist/NOTICE-fonts.md');
copyFileSync('../LICENSE', 'dist/LICENSE');
copyFileSync('../THIRD-PARTY-NOTICES.md', 'dist/THIRD-PARTY-NOTICES.md');
