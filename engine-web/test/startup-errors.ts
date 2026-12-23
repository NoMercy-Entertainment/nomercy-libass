import { testSurface } from './surface.js';

const path = '/index.js';
const { createLibassEngine, RendererError }: typeof import('../src/index.js') = await import(path);
const time = {
	mediaTimeMs: 6500,
	rate: 0,
	discontinuity: 0,
};

export async function checkWorkerStartup(text: string) {
	const engine = await createLibassEngine();
	const notices: Error[] = [];

	engine.setSurface(testSurface(640, 360));

	engine.on('error', (error) =>
		notices.push(error));

	const load = (script: string) =>
		engine.loadTrack({ id: 'one', source: { kind: 'text', text: script } });

	async function failure(script: string, id: number, severity: string) {
		const error = await load(script).catch((cause: Error) => cause);

		if (id === 7110 && (!(error instanceof RendererError) ||
			!(error.cause instanceof Error) || !error.cause.message.includes('Missing fallback face')))
			throw Error('Expected failure fetching the fallback face, got ' + String(error));

		if (!(error instanceof RendererError) || error.id !== id ||
			error.severity !== severity ||
			engine.state() !== 'failed' || notices.length !== 1 || notices.pop() !== error ||
			(await engine.render(time)).kind !== 'empty')
			throw Error('Expected ' + id + ' with an empty overlay, got ' + String(error));
	}

	try {
		await failure(text, 7110, 'fatal');
		await failure('invalid script', 7104, 'error');
		await load(text);
		const frame = await engine.render(time);

		if (engine.state() !== 'ready' || notices.length || frame.kind !== 'frame' ||
			!frame.images.some((image) => image.pixels.some(Boolean)))
			throw Error('Missing paused cue after the fallback file became available');
	} finally {
		await engine.close();
	}
}
