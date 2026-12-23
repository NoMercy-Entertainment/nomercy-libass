import { afterEach, beforeEach, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import type { GovernorOptions } from '../src/contract.js';
import type { Command, Reply } from '../src/worker/protocol.js';

export const workers: FakeWorker[] = [];

export function workerAt(index: number) {
	const instance = workers[index];

	if (!instance)
		throw Error('Missing worker ' + index);

	return instance;
}

export const track = { id: 'one', source: { kind: 'text' as const, text: '[Script Info]' } };

export const time = {
	mediaTimeMs: 200,
	rate: 1,
	discontinuity: 0,
};

export const faults = { crashOnLoad: false, hang: false };

class FakeWorker {
	constructor() { workers.push(this); }
	terminate: () => void = vi.fn();
	onerror?: () => void;
	onmessageerror?: () => void;
	onmessage?: (event: { data: Partial<Reply> }) => void;
	postMessage({ id, command }: { id: number; command: Command }) {
		if (faults.crashOnLoad && command.kind === 'load') {
			faults.crashOnLoad = false;
			this.onerror?.();

			return;
		}

		if (!faults.hang) {
			this.onmessage?.({ data: { id } });
		}
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('Worker', FakeWorker);
	faults.crashOnLoad = faults.hang = false;
	workers.length = 0;
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

export async function ready(text = track.source.text, governor: GovernorOptions = {},
	aheadRendering?: boolean) {
	const engine = await createLibassEngine({
		...(aheadRendering !== undefined && { aheadRendering }),
		governor: {
			renderWatchdogMs: 20,
			restartWindowMs: 200,
			...governor,
		},
	});
	const size = { width: 320, height: 180 };

	engine.setSurface({
		videoRect: {
			x: 0,
			y: 0,
			...size,
		},
		density: 1,
		screen: size,
		sourceVideo: { ...size, pixelAspect: 1 },
	});

	await engine.loadTrack({ ...track, source: { ...track.source, text } });

	return engine;
}

export const sign = '[Events]\nDialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\pos(30,40)}Sign';

export function ahead() {
	return ready(sign, {}, true);
}
