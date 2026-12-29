import { expect, it } from 'vitest';
import { withoutTinyPlayRes } from '../src/worker/play-res.js';

it('keeps a usual picture size and ignores the words elsewhere', () => {
	const script = '[Script Info]\nPlayResX: 1920\r\n  PlayResY:100\nTitle: PlayResX: 3';

	expect(withoutTinyPlayRes(script)).toBe(script);
});

it('reads a tiny picture size as not given', () => {
	expect(withoutTinyPlayRes('PlayResX: 3\nPlayResY: 99')).toBe('PlayResX: 0\nPlayResY: 0');
});

it('takes the garbage after a tiny number with it', () => {
	expect(withoutTinyPlayRes('PlayResX: 3ginL,0 x')).toBe('PlayResX: 0 x');
});

it('is not misled by a sign or a leading zero', () => {
	const guarded = withoutTinyPlayRes('PlayResX: -500\r\n\tPlayResY:  0003');

	expect(guarded).toBe('PlayResX: 0\r\n\tPlayResY:  0');
});

it('is not misled by a byte order mark', () => {
	expect(withoutTinyPlayRes('\uFEFFPlayResX: 3')).toBe('\uFEFFPlayResX: 0');
});
