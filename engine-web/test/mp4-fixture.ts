export function words(...values: number[]) {
  const view = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((value, i) => view.setUint32(i * 4, value));
  return [...new Uint8Array(view.buffer)];
}

export function box(type: string, ...data: number[][]) {
  const body = data.flat();
  return [...words(8 + body.length), ...new TextEncoder().encode(type), ...body];
}

export function initFragment(scale = 24000) {
  return box('moov', box('trak',
    box('tkhd', words(7, 0, 0, 1, 0)),
    box('mdia', box('mdhd', words(0, 0, 0, scale, 0)), box('hdlr', words(0, 0, 0x76696465)))),
    box('mvex', box('trex', words(0, 1, 1, 1001, 0, 0))));
}

export function fragment(start: number, trun = words(0, 3), track = 1) {
  return box('moof', box('traf', box('tfhd', words(0x020000, track)),
    box('tfdt', words(1 << 24, 0, start)), box('trun', trun)));
}
