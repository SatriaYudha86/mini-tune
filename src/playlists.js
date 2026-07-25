import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { playlistsPath } from './config.js';

// Playlists are stored as an array of { id, name, trackIds, createdAt, updatedAt }.
// trackIds are the same base64url ids used everywhere else; they are resolved
// against the current library at read time, so a deleted file just drops out.
let cache = null;

async function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(playlistsPath(), 'utf8'));
    cache = Array.isArray(raw) ? raw : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function persist() {
  await fs.writeFile(playlistsPath(), JSON.stringify(cache, null, 2), 'utf8');
}

export async function listPlaylists() {
  return load();
}

export async function getPlaylist(id) {
  const all = await load();
  return all.find((p) => p.id === id) || null;
}

export async function createPlaylist(name) {
  const all = await load();
  const now = Date.now();
  const pl = {
    id: crypto.randomBytes(8).toString('hex'),
    name: String(name).trim().slice(0, 120) || 'New playlist',
    trackIds: [],
    createdAt: now,
    updatedAt: now,
  };
  all.push(pl);
  await persist();
  return pl;
}

export async function renamePlaylist(id, name) {
  const pl = await getPlaylist(id);
  if (!pl) return null;
  pl.name = String(name).trim().slice(0, 120) || pl.name;
  pl.updatedAt = Date.now();
  await persist();
  return pl;
}

export async function deletePlaylist(id) {
  const all = await load();
  const i = all.findIndex((p) => p.id === id);
  if (i < 0) return false;
  all.splice(i, 1);
  await persist();
  return true;
}

export async function addTracks(id, trackIds) {
  const pl = await getPlaylist(id);
  if (!pl) return null;
  const set = new Set(pl.trackIds);
  for (const t of trackIds) if (typeof t === 'string') set.add(t);
  pl.trackIds = [...set];
  pl.updatedAt = Date.now();
  await persist();
  return pl;
}

export async function removeTrack(id, trackId) {
  const pl = await getPlaylist(id);
  if (!pl) return null;
  pl.trackIds = pl.trackIds.filter((t) => t !== trackId);
  pl.updatedAt = Date.now();
  await persist();
  return pl;
}

// Replace the whole ordering (used for drag-reorder on the client).
export async function reorder(id, trackIds) {
  const pl = await getPlaylist(id);
  if (!pl) return null;
  const valid = new Set(pl.trackIds);
  const next = trackIds.filter((t) => valid.has(t));
  // keep any that the client somehow omitted, at the end
  for (const t of pl.trackIds) if (!next.includes(t)) next.push(t);
  pl.trackIds = next;
  pl.updatedAt = Date.now();
  await persist();
  return pl;
}
