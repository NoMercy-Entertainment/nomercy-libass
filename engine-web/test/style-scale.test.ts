import { describe, expect, it } from 'vitest';
import { scaleAssFontSize } from '../src/fonts/style-scale.js';

const ASS = [
  '[Script Info]',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, Bold',
  'Style: Default,Arial,48,&H00FFFFFF,0',
  'Style: Sign,Arial,20.5,&H00FFFFFF,-1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Text',
  'Dialogue: 0,0:00:01.00,0:00:05.00,Default,{\\fs60}Hello, world',
  '',
].join('\n');

  describe('scaleAssFontSize', () => {
    it('scales Fontsize in every style, leaving dialogue text alone', () => {
      const scaled = scaleAssFontSize(ASS, 1.5);

      expect(scaled).toContain('Style: Default,Arial,72,&H00FFFFFF,0');
      expect(scaled).toContain('Style: Sign,Arial,30.75,&H00FFFFFF,-1');
      expect(scaled).toContain('{\\fs60}Hello, world');
    });

    it('finds Fontsize by the Format line, not by position', () => {
      const reordered = '[V4 Styles]\nFormat: Fontsize, Name\nStyle: 40,Default\n';

      expect(scaleAssFontSize(reordered, 0.5)).toBe('[V4 Styles]\nFormat: Fontsize, Name\nStyle: 20,Default\n');
    });

    it('returns the content unchanged at scale 1', () => {
      expect(scaleAssFontSize(ASS, 1)).toBe(ASS);
    });

    it('returns the same result whatever the viewport width is (desktop and mobile)', () => {
      const results: string[] = [];

      for (const width of [1920, 390]) {
        Object.defineProperty(globalThis, 'innerWidth', { configurable: true, value: width });
        results.push(scaleAssFontSize(ASS, 1.5));
      }

      expect(results[1]).toBe(results[0]);
    });
  });
