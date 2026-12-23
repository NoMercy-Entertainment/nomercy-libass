import { afterEach, expect, it, vi } from 'vitest';
import { maxCanvasBytes, prepareCanvas } from '../src/canvas-painter.js';
import { Bridge } from '../src/worker/bridge.js';
import pkg from '../package.json' with { type: 'json' };
import { workerFiles } from '../src/worker-files.js';
import { valid } from '../src/worker/protocol.js';

afterEach(() => vi.unstubAllGlobals());

it('versions all five self-hosted addresses and preserves the host query', () => {
	const url = new URL('https://example.test/lib/renderer.js?host=one&v=old&host=two');
	const { renderer, files } = workerFiles(url);

	expect(url.searchParams.get('v')).toBe('old');

	for (const address of [renderer.href, ...Object.values(files)]) {
		const target = new URL(address);

		expect(target.searchParams.getAll('host')).toEqual(['one', 'two']);
		expect(target.searchParams.getAll('v')).toEqual([pkg.version]);
		expect(target.pathname.startsWith('/lib/')).toBe(true);
	}
});

it('leaves bundled asset versions to the bundler', () => {
	const { renderer, files } = workerFiles();

	for (const address of [renderer.href, ...Object.values(files)]) {
		expect(new URL(address).searchParams.has('v')).toBe(false);
	}
});

function installWorker() {
	class WorkerMock {
		postMessage = vi.fn();
		terminate = vi.fn();
		onmessage?: (event: { data: unknown }) => void;
	}
	const worker = new WorkerMock();

	vi.stubGlobal('Worker', class {
		constructor() {
			return worker;
		}
	});

	return worker;
}

it('correlates concurrent requests and rejects outstanding work on teardown', async () => {
	const worker = installWorker();
	const assets = workerFiles(new URL('https://example.test/worker.js'));
	const bridge = new Bridge(assets);
	const requests = Array.from({ length: 60 }, () =>
		bridge.send({ kind: 'clear' }));

	expect(worker.postMessage).toHaveBeenCalledTimes(60);

	expect(worker.postMessage).toHaveBeenNthCalledWith(1, {
		id: 1,
		command: { kind: 'clear' },
		files: {
			glue: 'https://example.test/nomercy-libass-worker.js?v=' + pkg.version,
			wasm: 'https://example.test/nomercy-libass-worker.wasm?v=' + pkg.version,
			data: 'https://example.test/nomercy-libass-worker.data?v=' + pkg.version,
			font: 'https://example.test/default.ttf?v=' + pkg.version,
		},
	}, []);

	expect(worker.postMessage).toHaveBeenNthCalledWith(2, { id: 2, command: { kind: 'clear' } }, []);

	for (let id = 60; id >= 1; id--) {
		worker.onmessage?.({ data: { id } });
	}

	const replies = await Promise.all(requests);

	expect(replies.map((reply) => reply.id)).toEqual(requests.map((_value, i) => i + 1));
	const pending = bridge.send({ kind: 'clear' });

	worker.onmessage?.({ data: { id: 61, images: [{}] } });
	await expect(pending).rejects.toMatchObject({ code: 'libass:engine/crashed' });
	expect(worker.terminate).toHaveBeenCalledOnce();
});

it('distinguishes unchanged, empty and tightly packed masks', () => {
	const image = {
		width: 3,
		height: 2,
		x: 0,
		y: 1,
		pixels: new Uint8Array(6),
		colour: 0xff000000,
	};

	expect(valid({ id: 5 })).toBe(true);
	expect(valid({ id: 6, images: [] })).toBe(true);
	expect(valid({ id: 7, images: [image] })).toBe(true);
	expect(valid({ id: 8, images: [{ ...image, pixels: new Uint8Array(5) }] })).toBe(false);
});

it('clears reused RGBA storage and respects the combined frame budget', () => {
	const plan = {
		width: 2,
		height: 1,
		truncate: false,
	};
	const image = {
		...plan,
		x: 0,
		y: 0,
		pixels: new Uint8Array([0, 255]),
		colour: 0x2468ac00,
	};
	const recycled = new Uint8Array(16).fill(255).buffer;
	const full = prepareCanvas([image], plan, 18, recycled);

	if (!full)
		throw Error('Missing full mask');

	expect(full.bytes.buffer).toBe(recycled);
	expect([...full.bytes]).toEqual([0, 0, 0, 0, 36, 104, 172, 255]);
	const small = prepareCanvas([image], plan, 10, recycled);

	if (!small)
		throw Error('Missing small mask');

	expect(small.bytes.buffer.byteLength).toBe(8);
	expect(prepareCanvas([image], plan, 9)).toBeUndefined();
});

it('declines a full HD canvas allocation even with a larger frame budget', () => {
	const plan = {
		width: 1920,
		height: 1080,
		truncate: false,
	};
	const large = {
		...plan,
		x: 0,
		y: 0,
		colour: 0x2468ac00,
		pixels: new Uint8Array(plan.width * plan.height),
	};

	expect(prepareCanvas([large], plan, 32 << 20)).toBeUndefined();
});

it('rejects invalid optional canvas data without changing raw-only replies', () => {
	const image = {
		width: 1,
		height: 1,
		x: 0,
		y: 0,
		pixels: new Uint8Array([255]),
		colour: 0,
	};
	const canvas = {
		width: 1,
		height: 1,
		truncate: true,
		bytes: new Uint8ClampedArray(4),
	};
	const reply = { id: 1, images: [image] };

	expect(valid({ ...reply, canvas })).toBe(true);
	expect(valid({ id: 1, canvas })).toBe(false);

	for (const bytes of [new Uint8Array(4), new Uint8ClampedArray(3),
		new Uint8ClampedArray(maxCanvasBytes + 4).subarray(0, 4)]) {
		expect(valid({ ...reply, canvas: { ...canvas, bytes } })).toBe(false);
	}
});
