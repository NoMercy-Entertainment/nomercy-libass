import type { AssetRef, LibassEngineOptions, RendererFetch, StoredEntry, TrackInput } from '../contract.js';
import { ENGINE_DEFAULTS, RendererError } from '../options.js';
import { readFaces } from './font-names.js';
import { manifestUrls } from './manifest.js';
import type { Font } from '../worker/protocol.js';

const network: RendererFetch = async (url, _kind, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw Error(String(response.status));
  return new Uint8Array(await response.arrayBuffer());
};

export class Assets {
  constructor(private options: LibassEngineOptions, private report: (error: RendererError) => void) {}

  private async bytes(url: string, kind: AssetRef['kind'], signal: AbortSignal,
    validate?: (value: Uint8Array) => void | Promise<StoredEntry>): Promise<Uint8Array> {
    const cache = this.options.storage;
    const hit = await cache?.get(url);
    if (signal.aborted) throw new RendererError('libass:track/aborted');
    if (hit) {
      if (!hit.faces.length) await validate?.(hit.bytes);
      return hit.bytes;
    }
    const bytes = await (this.options.fetch ?? network)(url, kind, signal);
    if (signal.aborted) throw new RendererError('libass:track/aborted');
    const metadata = await validate?.(bytes);
    if (signal.aborted) throw new RendererError('libass:track/aborted');
    await cache?.put(url, bytes, metadata ?? { faces: [] });
    return bytes;
  }

  async resolve(track: TrackInput, signal: AbortSignal) {
    const { source, fonts } = track;
    const refs: AssetRef[] = [];
    if (source.kind === 'url') refs.push({ url: source.url, kind: 'subtitle' });
    const text = source.kind === 'text' ? source.text
      : new TextDecoder().decode(await this.bytes(source.url, 'subtitle', signal));
    const urls = new Set(fonts?.urls);
    const manifest = fonts?.manifestUrl;
    if (manifest) {
      try {
        await this.bytes(manifest, 'font', signal, bytes => {
          const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
          const selected = manifestUrls(value, manifest, text, [...urls]);
          urls.clear();
          for (const url of selected) urls.add(url);
        });
      } catch (error) {
        if (signal.aborted) throw error;
        this.report(new RendererError('libass:font/manifest-invalid', error));
      }
    }
    for (const font of this.options.fallbackFonts ?? []) urls.add(font.url);
    for (const url of urls) refs.push({ url, kind: 'font' });
    return { text, refs };
  }

  async fonts(refs: AssetRef[], signal: AbortSignal): Promise<Font[]> {
    const limit = this.options.governor?.maxFontBytes ?? ENGINE_DEFAULTS.maxFontBytes;
    const parallel = this.options.fontTiming?.maxConcurrentDownloads ?? ENGINE_DEFAULTS.maxConcurrentDownloads;
    if (!Number.isSafeInteger(parallel) || parallel < 1) throw RangeError('maxConcurrentDownloads');
    const queue = refs.filter(ref => ref.kind === 'font');
    const result: Font[] = [];
    let remaining = limit;
    for (let i = 0; i < queue.length; i += parallel) {
      const batch = await Promise.all(queue.slice(i, i + parallel).map(async ({ url }) => {
        try {
          const bytes = await this.bytes(url, 'font', signal, async data => {
            if (data.length > limit) throw new RendererError('libass:engine/out-of-memory');
            const buffer = data.buffer instanceof ArrayBuffer && !data.byteOffset && data.length === data.buffer.byteLength
              ? data.buffer : data.slice().buffer;
            const faces = readFaces(buffer);
            if (!faces.length) throw new RendererError('libass:font/unreadable');
            if (!globalThis.crypto?.subtle) return { faces: [] };
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
            const hash = [...digest].map(n => n.toString(16).padStart(2, '0')).join('');
            return { faces: faces.map(({ faceIndex, ...face }) => ({
              ...face, id: { hash, faceIndex }, sourceUrl: url,
            })) };
          });
          return { name: url.split(/[?#]/u)[0]?.split('/').pop() || 'font', bytes };
        } catch (error) {
          if (signal.aborted) throw error;
          this.report(error instanceof RendererError ? error : new RendererError('libass:font/missing', error));
          return undefined;
        }
      }));
      for (const font of batch) {
        if (!font) continue;
        if (font.bytes.length > remaining) {
          this.report(new RendererError('libass:engine/out-of-memory'));
          continue;
        }
        result.push(font);
        remaining -= font.bytes.length;
      }
    }
    return result;
  }
}
