import type { MaskCompositor } from '../src/index.js';
import type { SubtitleImage, TrackRenderer } from '../src/contract.js';
import { compare, type Chunk } from './pixel-comparison.js';

export async function digest(images: readonly SubtitleImage[]) {
	const bytes = new Uint8Array(images.reduce((total,
		image) => total + 20 + image.pixels.length, 0));
	const view = new DataView(bytes.buffer);
	let offset = 0;

	for (const img of images) {
		for (const field of [img.x, img.y, img.width, img.height, img.colour]) {
			view.setInt32(offset, field);
			offset += 4;
		}

		bytes.set(img.pixels, offset);
		offset += img.pixels.length;
	}

	const hash = await crypto.subtle.digest('SHA-256', bytes);

	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, '0')).join('');
}

async function render(engine: TrackRenderer, { text, fps }: Chunk,
	pixels: Awaited<ReturnType<typeof compare>>) {
	const result = await engine.loadTrack({ id: 'test',
		source: { kind: 'text', text } });

	if (result.events !== text.split(/^[ \t]*Dialogue:/imu).length - 1)
		throw Error('Incorrect event count');

	const lines: string[] = [];
	let previous = '';

	for (let i = 0; i <= 10 * fps; i++) {
		const at = Math.round(i * 1000 / fps);
		const frame = await engine.render({
			mediaTimeMs: at,
			rate: 1,
			discontinuity: 0,
		});

		pixels.paint(frame, i);

		if (frame.kind === 'frame') {
			previous = await digest(frame.images);
		}

		if (frame.kind === 'empty') {
			previous = '-';
		}

		if (frame.kind === 'held')
			throw Error(frame.reason);

		lines.push(at + ' ' + previous);
	}

	return { lines, ...pixels.report() };
}

export async function checkChunk(chunk: Chunk) {
	const { canvas, gpu, surface } = chunk;
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const engine = await api.createLibassEngine();
	let overlay: MaskCompositor | undefined;
	let pixels: Awaited<ReturnType<typeof compare>> | undefined;

	try {
		engine.setSurface(surface);

		if (gpu || canvas) {
			overlay = new api.MaskCompositor(document.body, gpu);
			overlay.setSurface(surface);
		}

		pixels = await compare(chunk, overlay);

		return await render(engine, chunk, pixels);
	} catch (error) {
		throw Error(String(error) + ' ' + String(error instanceof Error
			? error.cause
			: ''));
	} finally {
		overlay?.dispose();
		pixels?.dispose();
		await engine.close();
	}
}
