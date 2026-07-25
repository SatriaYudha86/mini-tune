import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

const DEFAULT_CONFIG = {
  passwordHash: null, // "salt:hash" (scrypt), null = not set up yet
  libraries: [],      // list of absolute music folder paths
};

let cache = null;

export async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(coversDir(), { recursive: true });
}

export function coversDir() {
  return path.join(DATA_DIR, 'covers');
}

export function metaCachePath() {
  return path.join(DATA_DIR, 'meta-cache.json');
}

export function playlistsPath() {
  return path.join(DATA_DIR, 'playlists.json');
}

export function likesPath() {
  return path.join(DATA_DIR, 'likes.json');
}

export function sessionsPath() {
  return path.join(DATA_DIR, 'sessions.json');
}

export async function loadConfig() {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf8');
    cache = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    cache = { ...DEFAULT_CONFIG };
  }
  return cache;
}

export async function saveConfig(next) {
  cache = { ...cache, ...next };
  await ensureDataDir();
  await fs.writeFile(CONFIG_PATH, JSON.stringify(cache, null, 2), 'utf8');
  return cache;
}

export async function getLibraries() {
  const cfg = await loadConfig();
  return cfg.libraries;
}

// Roots that the folder browser and library manager are allowed to touch.
// Guards against someone adding e.g. "/etc" as a library and reading arbitrary
// files through the stream/cover endpoints. Override with MINITUNE_ROOTS (a
// list of absolute paths separated by the OS path delimiter, ":" on Linux).
// Defaults to the current user's home directory.
export function allowedRoots() {
  const raw = process.env.MINITUNE_ROOTS;
  const list = raw
    ? raw.split(path.delimiter).map((p) => p.trim()).filter(Boolean)
    : [os.homedir()];
  return list.map((p) => path.resolve(p));
}
