import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as mm from 'music-metadata';
import {
  getLibraries, coversDir, metaCachePath,
} from './config.js';

// Audio formats browsers can play natively (most reliable: MP3/AAC/OGG/FLAC/WAV).
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wav']);

// ---- ID <-> path (base64url of the absolute path) ----
export function encodeId(file) {
  return Buffer.from(file, 'utf8').toString('base64url');
}
export function decodeId(id) {
  try {
    const p = Buffer.from(String(id), 'base64url').toString('utf8');
    return p.includes('\0') ? null : p;
  } catch {
    return null;
  }
}

// ---- Path safety ----
export async function isInsideRoots(target, roots) {
  const t = path.resolve(target);
  for (const root of roots) {
    const r = path.resolve(root);
    if (t === r || t.startsWith(r + path.sep)) return true;
  }
  return false;
}

// A file is only servable if it lives inside one of the configured libraries.
export async function assertInsideLibrary(file) {
  const libs = await getLibraries();
  return isInsideRoots(file, libs);
}

// ---- Metadata cache (keyed by path, invalidated by mtime+size) ----
let metaCache = null;
async function loadMetaCache() {
  if (metaCache) return metaCache;
  try {
    metaCache = JSON.parse(await fs.readFile(metaCachePath(), 'utf8'));
  } catch {
    metaCache = {};
  }
  return metaCache;
}
let saveTimer = null;
function scheduleMetaSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(metaCachePath(), JSON.stringify(metaCache), 'utf8').catch(() => {});
  }, 500);
}

function cleanTitle(file) {
  return path.basename(file, path.extname(file)).replace(/[_.]+/g, ' ').trim();
}

// Stable id for an album, so its cached cover survives restarts/rescans.
function albumKey(artist, album) {
  return crypto.createHash('sha1')
    .update(`${(artist || '').toLowerCase()}::${(album || '').toLowerCase()}`)
    .digest('hex').slice(0, 16);
}

// Read (or reuse cached) tags for one file. Extracts + caches the cover art the
// first time an album's cover is seen.
async function readTags(file, stat, seenCovers) {
  const cache = await loadMetaCache();
  const cached = cache[file];
  let tags;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    tags = cached;
  } else {
    let common = {}, format = {}, picture = null;
    try {
      const parsed = await mm.parseFile(file, { duration: true });
      common = parsed.common || {};
      format = parsed.format || {};
      picture = (common.picture && common.picture[0]) || null;
    } catch {
      /* unreadable tags — fall back to the filename */
    }
    tags = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      title: common.title || cleanTitle(file),
      artist: common.artist || common.albumartist || 'Unknown Artist',
      albumArtist: common.albumartist || common.artist || 'Unknown Artist',
      album: common.album || 'Unknown Album',
      trackNo: common.track?.no ?? null,
      diskNo: common.disk?.no ?? null,
      year: common.year ?? null,
      genre: (common.genre && common.genre[0]) || null,
      duration: format.duration ? Math.round(format.duration) : null,
      hasPic: Boolean(picture),
    };
    cache[file] = tags;
    scheduleMetaSave();
    // Persist the embedded cover once per album.
    if (picture) {
      const key = albumKey(tags.albumArtist, tags.album);
      if (!seenCovers.has(key)) {
        seenCovers.add(key);
        await writeCover(key, picture).catch(() => {});
      }
    }
  }
  return tags;
}

async function writeCover(key, picture) {
  const ext = picture.format?.includes('png') ? 'png' : 'jpg';
  const dest = path.join(coversDir(), `${key}.${ext}`);
  try {
    await fs.access(dest);
    return; // already cached
  } catch { /* not there yet */ }
  await fs.writeFile(dest, Buffer.from(picture.data));
}

// Find a cached cover file for an album key, if any.
export async function coverFileForKey(key) {
  if (!/^[a-f0-9]{16}$/.test(key)) return null;
  for (const ext of ['jpg', 'png']) {
    const f = path.join(coversDir(), `${key}.${ext}`);
    try { await fs.access(f); return f; } catch { /* keep looking */ }
  }
  return null;
}

async function* walk(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      yield* walk(full);
    } else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
      yield full;
    }
  }
}

// Scan every library folder and return { tracks, albums, artists }.
export async function scanLibrary() {
  const libs = await getLibraries();
  const seenCovers = new Set();
  const tracks = [];

  for (const lib of libs) {
    for await (const file of walk(lib)) {
      let stat;
      try { stat = await fs.stat(file); } catch { continue; }
      const t = await readTags(file, stat, seenCovers);
      const key = albumKey(t.albumArtist, t.album);
      tracks.push({
        id: encodeId(file),
        title: t.title,
        artist: t.artist,
        albumArtist: t.albumArtist,
        album: t.album,
        albumId: key,
        trackNo: t.trackNo,
        diskNo: t.diskNo,
        year: t.year,
        genre: t.genre,
        duration: t.duration,
        size: stat.size,
      });
    }
  }

  // Which album keys actually have a cover on disk right now.
  const withCover = new Set();
  for (const t of tracks) {
    if (!withCover.has(t.albumId) && await coverFileForKey(t.albumId)) {
      withCover.add(t.albumId);
    }
  }

  // Group into albums.
  const albumMap = new Map();
  for (const t of tracks) {
    let a = albumMap.get(t.albumId);
    if (!a) {
      a = {
        id: t.albumId,
        name: t.album,
        artist: t.albumArtist,
        year: t.year,
        hasCover: withCover.has(t.albumId),
        trackCount: 0,
        trackIds: [],
      };
      albumMap.set(t.albumId, a);
    }
    a.trackCount += 1;
    a.trackIds.push(t.id);
    if (!a.year && t.year) a.year = t.year;
  }
  const albums = [...albumMap.values()].sort((x, y) =>
    x.artist.localeCompare(y.artist) || x.name.localeCompare(y.name));

  // Group into artists.
  const artistMap = new Map();
  for (const a of albums) {
    let ar = artistMap.get(a.artist);
    if (!ar) {
      ar = { name: a.artist, albumCount: 0, trackCount: 0, albumIds: [] };
      artistMap.set(a.artist, ar);
    }
    ar.albumCount += 1;
    ar.trackCount += a.trackCount;
    ar.albumIds.push(a.id);
  }
  const artists = [...artistMap.values()].sort((x, y) => x.name.localeCompare(y.name));

  // Sort tracks within an album by disk/track number, then title.
  tracks.sort((x, y) =>
    (x.diskNo || 0) - (y.diskNo || 0) ||
    (x.trackNo || 0) - (y.trackNo || 0) ||
    x.title.localeCompare(y.title));

  return { tracks, albums, artists };
}
