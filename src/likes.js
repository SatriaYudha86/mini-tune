import { promises as fs } from 'node:fs';
import { likesPath } from './config.js';

// "Liked Songs" is just an ordered array of the same base64url track ids used
// everywhere else (most-recently-liked first). Ids are resolved against the
// current library at read time, so a deleted file simply drops out.
let cache = null;

async function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(likesPath(), 'utf8'));
    cache = Array.isArray(raw) ? raw : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function persist() {
  await fs.writeFile(likesPath(), JSON.stringify(cache, null, 2), 'utf8');
}

export async function listLikes() {
  return load();
}

export async function addLike(trackId) {
  const all = await load();
  if (typeof trackId === 'string' && !all.includes(trackId)) {
    all.unshift(trackId); // newest first
    await persist();
  }
  return all;
}

export async function removeLike(trackId) {
  const all = await load();
  const i = all.indexOf(trackId);
  if (i >= 0) {
    all.splice(i, 1);
    await persist();
  }
  return all;
}
