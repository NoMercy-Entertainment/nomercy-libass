import type { PresentationTime, Surface } from './contract.js';

// Keep the MP4 lookahead local to a single request. Custom renderers and
// the public presentation clock still receive only the current sample.
export const nextSample = new WeakMap<PresentationTime, number>();

export function frameSize({ videoRect, density, screen }: Surface) {
  const width = videoRect.width * density;
  const height = videoRect.height * density;
  if (!(width > 0 && height > 0 && screen.width > 0 && screen.height > 0))
    return { width: 0, height: 0 };
  const scale = Math.min(1, screen.width / width, screen.height / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function milliseconds(field: string): number {
  const [hours, minutes, seconds] = field.split(':').map(Number);
  if (hours === undefined || minutes === undefined || seconds === undefined) return NaN;
  return Math.round(((hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0)) * 1000);
}

export function timeline(text: string): number[] {
  const times: number[] = [];
  let start = 1;
  let end = 2;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    const format = /^format:/iu.test(line);
    if (!format && !/^dialogue:/iu.test(line)) continue;
    const values = line.slice(line.indexOf(':') + 1).split(',', format ? undefined : Math.max(start, end) + 1)
      .map(s => s.trim().toLowerCase());
    if (format && values.includes('start') && values.includes('end')) {
      start = values.indexOf('start');
      end = values.indexOf('end');
    }
    if (format || !values[start] || !values[end]) continue;
    const a = milliseconds(values[start] ?? '');
    const b = milliseconds(values[end] ?? '');
    if (Number.isFinite(a) && b >= a) times.push(a, b);
  }
  return times.sort((a, b) => a - b);
}

export function nextBoundary(times: readonly number[], at: number): number | null {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle]! <= at) low = middle + 1;
    else high = middle;
  }
  return times[low] ?? null;
}
