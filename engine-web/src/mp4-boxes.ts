export function box(view: DataView, offset: number) {
  const size = view.getUint32(offset);
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset + 4, 4));
  const header = size === 1 ? 16 : 8;
  const length = size === 1 ? Number(view.getBigUint64(offset + 8)) : size;
  if (length < header || !Number.isSafeInteger(length + offset)) throw Error('Invalid box length');
  return { type, length, header };
}

export function* children(parent: DataView, kind: string) {
  let offset = 0;
  while (offset < parent.byteLength) {
    const { type, length, header } = box(parent, offset);
    if (offset + length > parent.byteLength) throw Error('Truncated box');
    if (type === kind) yield new DataView(parent.buffer, parent.byteOffset + offset + header, length - header);
    offset += length;
  }
}

export function child(parent: DataView, kind: string): DataView | undefined {
  for (const found of children(parent, kind)) return found;
}

export interface Track {
  id: number;
  scale: number;
  duration: number;
}

export interface Span {
  pts: Float64Array;
  end: number;
}

export function videoTrack(moov: DataView): Track | undefined {
  const defaults = child(moov, 'mvex');
  if (!defaults) return;
  let track: Track | undefined;
  for (const entry of children(moov, 'trak')) {
    const media = child(entry, 'mdia');
    if (!media || child(media, 'hdlr')?.getUint32(8) !== 0x76696465) continue;
    const tkhd = child(entry, 'tkhd');
    const mdhd = child(media, 'mdhd');
    // Do not guess which video track or edit a SourceBuffer selected.
    if (track || child(entry, 'edts') || !tkhd || !mdhd || tkhd.getUint8(0) > 1 || mdhd.getUint8(0) > 1) return;
    const id = tkhd.getUint32(tkhd.getUint8(0) ? 20 : 12);
    const scale = mdhd.getUint32(mdhd.getUint8(0) ? 20 : 12);
    if (!id || !scale) return;
    for (const trex of children(defaults, 'trex')) {
      if (trex.getUint32(4) === id) track = { id, scale, duration: trex.getUint32(12) };
    }
    if (!track) return;
  }
  return track;
}

export function readSpan(traf: DataView, track: Track, offset: number, budget: number): Span | undefined {
  const header = child(traf, 'tfhd');
  if (!header || header.getUint32(4) !== track.id) return;
  const base = child(traf, 'tfdt');
  if (!base || base.getUint8(0) > 1) throw Error('Unknown decode origin');
  const flags = header.getUint32(0);
  const position = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
  const duration = flags & 8 ? header.getUint32(position) : track.duration;
  let dts = base.getUint8(0) ? Number(base.getBigUint64(4)) : base.getUint32(4);
  const times: number[] = [];
  let end = -Infinity;
  for (const run of children(traf, 'trun')) {
    const version = run.getUint8(0);
    const fields = run.getUint32(0);
    const count = run.getUint32(4);
    if (version > 1 || count > budget - times.length) throw Error('Invalid sample run');
    let pos = 8 + (fields & 1 ? 4 : 0) + (fields & 4 ? 4 : 0);
    for (let i = 0; i < count; i++) {
      const delta = fields & 0x100 ? run.getUint32(pos) : duration;
      if (fields & 0x100) pos += 4;
      if (fields & 0x200) pos += 4;
      if (fields & 0x400) pos += 4;
      let cts = 0;
      if (fields & 0x800) {
        cts = version ? run.getInt32(pos) : run.getUint32(pos);
        pos += 4;
      }
      const pts = dts + cts;
      if (pos > run.byteLength || !delta || !Number.isSafeInteger(pts + delta)) throw Error('Invalid sample timing');
      times.push(offset + pts * 1000 / track.scale);
      end = Math.max(end, offset + (pts + delta) * 1000 / track.scale);
      dts += delta;
    }
  }
  if (times.length) return { pts: Float64Array.from(times).sort(), end };
}
