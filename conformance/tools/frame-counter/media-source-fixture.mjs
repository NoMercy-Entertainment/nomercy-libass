// Only for generated fMP4 counters and the synthetic key in check-clearkey.py.
export async function mediaFixture(video, FramePresenter, path, key) {
  const contentType = 'video/mp4; codecs="avc1.64001f"';
  const once = (target, type) => new Promise(resolve => target.addEventListener(type, resolve, { once: true }));
  let session;
  if (key) {
    const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{
      initDataTypes: ['keyids'], videoCapabilities: [{ contentType }],
    }]);
    const keys = await access.createMediaKeys();
    await video.setMediaKeys(keys);
    session = keys.createSession();
    const encode = obj => new TextEncoder().encode(JSON.stringify(obj));
    const request = once(session, 'message');
    await session.generateRequest('keyids', encode({ kids: [key.kid] }));
    await request;
    await session.update(encode({ keys: [{ kty: 'oct', ...key }], type: 'temporary' }));
  }
  const src = new MediaSource();
  const opened = once(src, 'sourceopen');
  const url = URL.createObjectURL(src);
  const bytes = fetch(path).then(response => response.arrayBuffer());
  video.src = url;
  await opened;
  const buffer = src.addSourceBuffer(contentType);
  const clock = FramePresenter.mediaSource(video);
  const appended = once(buffer, 'updateend');
  const encrypted = key && once(video, 'encrypted');
  const fragment = new Uint8Array(await bytes);
  clock.append(fragment, buffer.timestampOffset);
  buffer.appendBuffer(fragment);
  await appended;
  src.endOfStream();
  if (encrypted) await encrypted;
  return {
    session,
    async close() {
      clock.dispose();
      await session?.close();
      URL.revokeObjectURL(url);
    },
  };
}
