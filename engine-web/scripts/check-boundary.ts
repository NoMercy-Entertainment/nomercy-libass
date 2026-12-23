import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const playerFile = /^(?:avc-playback|decoded-frame-monitor|media-source|mp4-.+|overlay-counter|presenter|seek-recovery)\./u;
const videoElement = /(?:createElement\(\s*['"`]video['"`]|<video\b)/iu;
const playerCode = /\b(?:MaskBackdrop|FramePresenter|HTMLVideoElement|HTMLMediaElement|VideoFrame|VideoDecoder|VideoEncoder|EncodedVideoChunk|MediaSource|MediaKeys|SourceBuffer|requestVideoFrameCallback|MP4|MSE|H\.?264)\b/iu;

for (const root of ['src', 'dist']) {
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(entry.name)) continue;

		const path = join(entry.parentPath, entry.name);
		const code = readFileSync(path, 'utf8');
		const match = playerCode.exec(code) ?? videoElement.exec(code);

		if (playerFile.test(entry.name) || match) {
			throw Error('Player code in the subtitle package: ' + path + ' ' + (match?.[0] ?? entry.name));
		}
	}
}

console.log('Subtitle-only source, declarations and package output verified');
