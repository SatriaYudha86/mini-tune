import express from 'express';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ensureDataDir, loadConfig, saveConfig, getLibraries, allowedRoots,
} from './src/config.js';
import {
  isConfigured, setupPassword, checkPassword,
  createSession, destroySession, getSessionToken, isValidSession,
  setSessionCookie, clearSessionCookie, requireAuth,
  loadSessions, loginLockRemaining, recordFailedLogin, clearLoginAttempts,
} from './src/auth.js';
import {
  scanLibrary, decodeId, assertInsideLibrary, isInsideRoots, coverFileForKey,
} from './src/library.js';
import { streamAudio } from './src/stream.js';
import {
  listPlaylists, getPlaylist, createPlaylist, renamePlaylist,
  deletePlaylist, addTracks, removeTrack, reorder,
} from './src/playlists.js';
import { listLikes, addLike, removeLike } from './src/likes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3100;
const HOST = process.env.HOST || '0.0.0.0'; // 0.0.0.0 = reachable from the LAN
const MIN_PASSWORD = 8;
const app = express();

function lanAddress() {
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const net of iface || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return null;
}

app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

// Security headers on every response. Note media-src also allows blob: is not
// needed — we stream straight from same-origin URLs.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // API responses (auth status, library, playlists…) must never be cached, or a
  // stale /api/status can make the client show the wrong auth screen.
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "img-src 'self' data:",           // cover art + inline SVG
    "font-src 'self'",                // Bootstrap Icons webfont (served locally)
    "media-src 'self'",               // audio streaming
    "style-src 'self' 'unsafe-inline'",
    // Vue is served locally from /vendor. Its runtime template compiler uses
    // new Function(), so 'unsafe-eval' is required for the string templates in
    // app.js to compile. Acceptable for a self-hosted LAN app; to drop it you'd
    // need a build step that precompiles the templates to render functions.
    "script-src 'self' 'unsafe-eval'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '));
  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function isLoopback(req) {
  const ip = req.ip || req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// ---------- Auth ----------
app.get('/api/status', async (req, res) => {
  res.json({
    configured: await isConfigured(),
    authenticated: isValidSession(getSessionToken(req)),
  });
});

app.post('/api/setup', async (req, res) => {
  if (await isConfigured()) return res.status(400).json({ error: 'already set up' });
  if (!isLoopback(req) && process.env.ALLOW_LAN_SETUP !== '1') {
    return res.status(403).json({ error: 'setup is only allowed from the server itself' });
  }
  const { password } = req.body || {};
  if (!password || password.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD} characters` });
  }
  await setupPassword(password);
  const token = createSession();
  setSessionCookie(res, token);
  res.json({ ok: true });
});

app.post('/api/login', async (req, res) => {
  if (!(await isConfigured())) return res.status(400).json({ error: 'not set up yet' });
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const lockedFor = loginLockRemaining(ip);
  if (lockedFor > 0) {
    res.setHeader('Retry-After', String(lockedFor));
    return res.status(429).json({
      error: `too many attempts — try again in ${Math.ceil(lockedFor / 60)} minute(s)`,
    });
  }
  const { password } = req.body || {};
  if (!(await checkPassword(password || ''))) {
    recordFailedLogin(ip);
    return res.status(401).json({ error: 'wrong password' });
  }
  clearLoginAttempts(ip);
  const token = createSession();
  setSessionCookie(res, token);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const token = getSessionToken(req);
  if (token) destroySession(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---------- Libraries ----------
app.get('/api/libraries', requireAuth, async (req, res) => {
  res.json({ libraries: await getLibraries() });
});

app.post('/api/libraries', requireAuth, async (req, res) => {
  const { dir } = req.body || {};
  if (!dir || typeof dir !== 'string') {
    return res.status(400).json({ error: 'invalid path' });
  }
  const abs = path.resolve(dir);
  if (!(await isInsideRoots(abs, allowedRoots()))) {
    return res.status(403).json({ error: 'folder is outside the allowed media roots' });
  }
  let stat;
  try { stat = await fs.stat(abs); } catch {
    return res.status(400).json({ error: 'folder not found: ' + abs });
  }
  if (!stat.isDirectory()) return res.status(400).json({ error: 'not a folder: ' + abs });

  const cfg = await loadConfig();
  if (cfg.libraries.includes(abs)) {
    return res.status(400).json({ error: 'folder already added' });
  }
  cfg.libraries.push(abs);
  await saveConfig({ libraries: cfg.libraries });
  res.json({ libraries: cfg.libraries });
});

app.delete('/api/libraries', requireAuth, async (req, res) => {
  const { dir } = req.body || {};
  const cfg = await loadConfig();
  const next = cfg.libraries.filter((l) => l !== dir);
  await saveConfig({ libraries: next });
  res.json({ libraries: next });
});

// Browse server folders when picking a path.
app.get('/api/fs', requireAuth, async (req, res) => {
  const roots = allowedRoots();
  const dir = req.query.path ? path.resolve(String(req.query.path)) : roots[0];
  if (!(await isInsideRoots(dir, roots))) {
    return res.status(403).json({ error: 'path is outside the allowed media roots' });
  }
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const up = path.dirname(dir);
    const parent = (await isInsideRoots(up, roots)) ? up : dir;
    res.json({ current: dir, parent, dirs });
  } catch {
    res.status(400).json({ error: 'cannot read folder' });
  }
});

// ---------- Library data ----------
let libCache = null;      // { at, data }
const LIB_TTL = 30_000;   // re-scan at most twice a minute unless forced

async function getLibrary(force) {
  if (!force && libCache && Date.now() - libCache.at < LIB_TTL) return libCache.data;
  const data = await scanLibrary();
  libCache = { at: Date.now(), data };
  return data;
}

app.get('/api/library', requireAuth, async (req, res) => {
  try {
    const data = await getLibrary(req.query.refresh === '1');
    res.json(data);
  } catch (e) {
    console.error('scanLibrary failed:', e);
    res.status(500).json({ error: 'failed to scan libraries' });
  }
});

// Cover art for an album key (cached, revalidated cheaply).
app.get('/api/cover/:key', requireAuth, async (req, res) => {
  const file = await coverFileForKey(req.params.key);
  if (!file) {
    return res.status(404).sendFile(path.join(__dirname, 'public', 'placeholder.svg'));
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(file);
});

app.get('/api/stream/:id', requireAuth, async (req, res) => {
  const file = decodeId(req.params.id);
  if (!file || !(await assertInsideLibrary(file))) {
    return res.status(403).end();
  }
  await streamAudio(req, res, file);
});

// ---------- Playlists ----------
app.get('/api/playlists', requireAuth, async (req, res) => {
  res.json({ playlists: await listPlaylists() });
});

app.post('/api/playlists', requireAuth, async (req, res) => {
  const { name } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
  res.json({ playlist: await createPlaylist(name) });
});

app.patch('/api/playlists/:id', requireAuth, async (req, res) => {
  const { name } = req.body || {};
  const pl = await renamePlaylist(req.params.id, name || '');
  if (!pl) return res.status(404).json({ error: 'playlist not found' });
  res.json({ playlist: pl });
});

app.delete('/api/playlists/:id', requireAuth, async (req, res) => {
  const ok = await deletePlaylist(req.params.id);
  if (!ok) return res.status(404).json({ error: 'playlist not found' });
  res.json({ ok: true });
});

app.post('/api/playlists/:id/tracks', requireAuth, async (req, res) => {
  const { trackIds } = req.body || {};
  if (!Array.isArray(trackIds)) return res.status(400).json({ error: 'trackIds must be an array' });
  const pl = await addTracks(req.params.id, trackIds);
  if (!pl) return res.status(404).json({ error: 'playlist not found' });
  res.json({ playlist: pl });
});

app.delete('/api/playlists/:id/tracks/:trackId', requireAuth, async (req, res) => {
  const pl = await removeTrack(req.params.id, req.params.trackId);
  if (!pl) return res.status(404).json({ error: 'playlist not found' });
  res.json({ playlist: pl });
});

app.put('/api/playlists/:id/order', requireAuth, async (req, res) => {
  const { trackIds } = req.body || {};
  if (!Array.isArray(trackIds)) return res.status(400).json({ error: 'trackIds must be an array' });
  const pl = await reorder(req.params.id, trackIds);
  if (!pl) return res.status(404).json({ error: 'playlist not found' });
  res.json({ playlist: pl });
});

// ---------- Liked Songs ----------
app.get('/api/likes', requireAuth, async (req, res) => {
  res.json({ likes: await listLikes() });
});

app.post('/api/likes', requireAuth, async (req, res) => {
  const { trackId } = req.body || {};
  if (!trackId || typeof trackId !== 'string') {
    return res.status(400).json({ error: 'trackId required' });
  }
  res.json({ likes: await addLike(trackId) });
});

app.delete('/api/likes/:trackId', requireAuth, async (req, res) => {
  res.json({ likes: await removeLike(req.params.trackId) });
});

// ---------- Start ----------
const server = await (async () => {
  await ensureDataDir();
  await loadConfig();
  await loadSessions();
  const s = app.listen(PORT, HOST, () => {
    const lan = lanAddress();
    console.log(`\n🎵  Mini-Tune running (bind ${HOST}:${PORT})`);
    console.log(`    • Local  : http://localhost:${PORT}`);
    if (lan) console.log(`    • Network: http://${lan}:${PORT}`);
    console.log(`    • Media roots: ${allowedRoots().join(', ')}`);
    if (process.env.SECURE_COOKIES !== '1') {
      console.log('    ⚠  Plain HTTP: put a TLS reverse proxy in front and set SECURE_COOKIES=1.');
    }
    console.log('');
  });
  return s;
})();

process.on('SIGINT', () => { server.close(() => process.exit(0)); });
