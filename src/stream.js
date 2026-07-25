import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';

const MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
};

// Stream an audio file with HTTP Range support so the browser can seek and the
// <audio> element can start playing before the whole file is downloaded.
export async function streamAudio(req, res, file) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return res.status(404).end();
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', type);

  if (!range) {
    res.setHeader('Content-Length', total);
    createReadStream(file).pipe(res);
    return;
  }

  const m = /bytes=(\d*)-(\d*)/.exec(range);
  if (!m) {
    res.setHeader('Content-Range', `bytes */${total}`);
    return res.status(416).end();
  }
  let start = m[1] ? parseInt(m[1], 10) : 0;
  let end = m[2] ? parseInt(m[2], 10) : total - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= total) {
    res.setHeader('Content-Range', `bytes */${total}`);
    return res.status(416).end();
  }

  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', end - start + 1);
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.end());
  stream.pipe(res);
}
