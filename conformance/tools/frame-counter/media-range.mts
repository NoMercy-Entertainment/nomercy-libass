import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Return inclusive byte offsets for a single HTTP range. Media and the MP4
// timestamp reader must agree about the actual length of a short final read.
export function mediaRange(header: string | undefined, size: number) {
  if (!header || size <= 0) return;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end) return;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Content-Length': String(end - start + 1),
  };
  return { start, end, headers };
}

export function serveFile(
  req: IncomingMessage, res: ServerResponse, file: string | undefined, type = 'application/octet-stream',
): void {
  if (!file || !fs.existsSync(file)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const size = fs.statSync(file).size;
  const range = mediaRange(req.headers.range, size);
  if (req.headers.range) {
    if (!range) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
    res.writeHead(206, { 'Content-Type': type, ...range.headers });
  } else {
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
  }
  const stream = fs.createReadStream(file, range && { start: range.start, end: range.end });
  res.on('close', () => stream.destroy());
  stream.on('error', error => res.destroy(error));
  stream.pipe(res);
}
