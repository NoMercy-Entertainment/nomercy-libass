import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const playerFile = /^(?:avc-playback|media-source|mp4-.+|overlay-counter|presenter|seek-recovery)\./u;
const playerCode = /\b(?:MaskBackdrop|FramePresenter|HTMLVideoElement|HTMLMediaElement|VideoFrame|VideoDecoder|EncodedVideoChunk|MediaSource|MediaKeys|SourceBuffer|requestVideoFrameCallback|MP4|MSE|H\.?264)\b/iu;

for (const root of ['src', 'dist']) {
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(entry.name)) continue;

		const path = join(entry.parentPath, entry.name);
		const match = playerCode.exec(readFileSync(path, 'utf8'));

		if (playerFile.test(entry.name) || match) {
			throw Error('Player code in the subtitle package: ' + path + ' ' + (match?.[0] ?? entry.name));
		}
	}
}

console.log('Subtitle-only source, declarations and package output verified');
