import { readFile } from 'node:fs/promises';
import { nextBoundary, timeline } from '../src/frame.js';
import { Assets } from '../src/fonts/assets.js';
import { expect, it } from 'vitest';
import { createLibassEngine, memoryStorage } from '../src/index.js';

it('leases survive eviction until released', async () => {
  const storage = memoryStorage(4);
  const bytes = new Uint8Array(4);
  await storage.put('a', bytes, { faces: [] });
  const held = storage.lease('a', 'playing');
  await storage.put('b', bytes, { faces: [] });
  expect(await storage.get('b')).toBeNull();
  expect((await storage.get('a'))?.bytes.length).toBe(4);
  held.release();
  await storage.put('b', bytes, { faces: [] });
  expect(await storage.get('a')).toBeNull();
});

it('cancels a superseded request, stays idle on clear and never reopens', async () => {
  const engine = await createLibassEngine({
    fetch: async (_url, _kind, signal) => new Promise((_resolve, reject) => {
      if (signal.aborted) reject(Error('aborted'));
      else signal.addEventListener('abort', () => reject(Error('aborted')));
    }),
  });
  const input = { id: 'one', source: { kind: 'url', url: '/one.ass' } } satisfies import('../src/index.js').TrackInput;
  const first = engine.loadTrack(input);
  const second = engine.loadTrack(input);
  await expect(first).rejects.toMatchObject({ code: 'libass:track/superseded' });
  await engine.clearTrack();
  await expect(second).rejects.toMatchObject({ code: 'libass:track/superseded' });
  expect(engine.state()).toBe('idle');
  await engine.close();
  await expect(engine.loadTrack(input)).rejects.toMatchObject({ code: 'libass:engine/closed' });
});

it('resolves all matching faces, direct fonts and the source without creating a worker', async () => {
  const manifest = [
    { file: 'a.ttf', family: ['One'] }, { file: 'b.ttf', family: ['One'] }, { file: 'c.ttf', family: ['Other'] },
  ];
  const engine = await createLibassEngine({
    fetch: async (_, kind) => new TextEncoder().encode(kind === 'subtitle'
      ? '[V4+ Styles]\nStyle: default,One,20' : JSON.stringify(manifest)),
  });
  const refs = await engine.fontsFor({ id: 'one', source: { kind: 'url', url: 'one.ass' },
    fonts: { manifestUrl: '/media/fonts.json', urls: ['/direct.ttf'] } });
  expect(refs.map(ref => ref.url)).toEqual(['one.ass', '/direct.ttf', '/media/a.ttf', '/media/b.ttf']);
  await engine.close();
});

it('bounds all selected fonts together and preserves order under parallel fetch', async () => {
  const face = new Uint8Array(await readFile('../native/fonts/default.ttf'));
  const issues: string[] = [];
  const assets = new Assets({ fetch: async () => face, governor: { maxFontBytes: face.length } },
    error => issues.push(error.code));
  const result = await assets.fonts([{ url: 'a.ttf', kind: 'font' }, { url: 'b.ttf', kind: 'font' }],
    new AbortController().signal);
  expect(result.map(font => font.name)).toEqual(['a.ttf']);
  expect(issues).toEqual(['libass:engine/out-of-memory']);
});

it('finds the next edge after overlapping events in a reordered format', () => {
  const edges = timeline([
    'Format: End, Start, Text',
    'Dialogue: 0:00:02.00,0:00:01.00,Second',
    'Dialogue: 0:00:01.00,0:00:00.00,First,with comma',
  ].join('\n'));
  expect(edges).toEqual([0, 1000, 1000, 2000]);
  expect(nextBoundary(edges, 0)).toEqual(1000);
  expect(nextBoundary(edges, 1000)).toEqual(2000);
  expect(nextBoundary(edges, 2000)).toBeNull();
});

it('indexes each face in a collection by family and file digest', async () => {
  const fixtures = JSON.parse(await readFile('../contract/cases/name-table.json', 'utf8'));
  const storage = memoryStorage(4096);
  const file = new Uint8Array(Buffer.from(fixtures[0].bytes, 'base64'));
  const assets = new Assets({ storage, fetch: async () => file }, error => { throw error; });
  await assets.fonts([{ url: 'families.ttc', kind: 'font' }], new AbortController().signal);
  const one = (await storage.findFont('One'))[0]!;
  const two = (await storage.findFont('TWO'))[0]!;
  expect(one.id.faceIndex).toBe(0);
  expect(two.id.faceIndex).toBe(1);
  expect(one.id.hash).toMatch(/^[a-f0-9]{64}$/u);
  expect(one.id.hash).toBe(two.id.hash);
});
