# 🎵 Mini-Tune

A **self-hosted music streaming server** — a mini Spotify built with Node.js +
Express on the backend and **Vue 3** on the frontend. It scans your music
folders, reads the ID3/FLAC tags and embedded album art, and plays everything
straight in the browser with seeking support (HTTP Range streaming).

**Fully offline:** Vue is served locally from `public/vendor/vue.js`, no CDN. Once
`npm install` has run, the whole app works with the internet disconnected.

![stack](https://img.shields.io/badge/stack-Node.js%20%2B%20Vue%203-22d3ee)

## ✨ Features
- 🔐 **Single-password login** — set up once on first launch (scrypt hashing,
  per-IP brute-force throttling, sessions persisted across restarts)
- 📁 **Manage music folders from the UI** (Settings) with a built-in folder browser
- 🏷️ **Automatic metadata** — title, artist, album, year, track number and
  **embedded cover art** read from MP3/FLAC/M4A/OGG tags (cached for speed)
- 💿 **Auto-grouped Albums & Artists** views + an All-Songs list
- 📝 **Playlists** — create, rename, delete, add/remove tracks
- ▶️ **Full player** — play/pause, next/prev, seek, volume, **shuffle**, **repeat
  (all / one)**, a live **play queue**, and OS media-key support (Media Session API)
- 🔎 **Instant search** across songs, albums and artists
- 🎨 **Light / Dark / System theme** (remembered in the browser), all actions
  tucked into a right-aligned **hamburger menu**
- 🎯 Crisp **Bootstrap Icons** (served locally — offline-friendly)
- 🌌 Spotify-style blue/cyan UI, responsive down to mobile

---

## 📦 Requirements
| Dependency | Required? | Purpose |
|---|---|---|
| **Node.js 18+** (tested on v22) | ✅ Yes | Runs the server |

No ffmpeg needed — tags & cover art are read by the pure-JS `music-metadata`
library. There is **no frontend build step**.

---

## 🚀 Install & Run
```bash
cd music

# 1. Install dependencies (Express, music-metadata, Vue)
npm install

# 2. Start the server
npm start
#   → open http://localhost:3100

# Different port:
PORT=8080 npm start

# Dev mode (auto-restart on file changes):
npm run dev
```

### First steps in the browser
1. Open `http://localhost:3100` → **create a password** (once, min. 8 characters).
2. Go to **Settings** → add a music folder (type a path or click **Browse…**).
3. Open **Albums / Songs** and press play. Double-click any row to play it and
   queue the rest of the list.

---

## 🎧 Supported formats
`.mp3`, `.m4a`, `.aac`, `.flac`, `.ogg`, `.opus`, `.wav`. In-browser playback is
most reliable with **MP3** and **M4A/AAC**; FLAC/OGG/Opus play in most modern
browsers. Files are streamed with HTTP Range so seeking works without
downloading the whole track.

---

## 🗂️ Project structure
```
server.js            # Express app + all API routes
src/config.js        # config.json (password, folders), data/cache paths
src/auth.js          # scrypt password, sessions, login throttling, cookies
src/library.js       # scan folders, parse tags, group albums/artists, cache covers
src/stream.js        # HTTP Range audio streaming
src/playlists.js     # playlist CRUD (data/playlists.json)
public/              # frontend — no build step
  ├─ index.html
  ├─ css/style.css
  ├─ js/app.js       #   the Vue 3 app (one file)
  ├─ vendor/vue.js   #   Vue served locally (offline-friendly)
  ├─ vendor/bootstrap-icons/  #   icon font + CSS, served locally
  └─ placeholder.svg
data/                # auto-created, NOT committed:
  ├─ config.json     #   password + folder list
  ├─ playlists.json
  ├─ sessions.json
  ├─ covers/         #   extracted album-art cache
  └─ meta-cache.json #   parsed-tag cache (keyed by mtime+size)
```

---

## 🔧 Reset / change password
Single-password mode; reset is done on the server:
```bash
# stop the server, then:
rm data/config.json   # (also clears the folder list)
# start again → the "create password" screen reappears
```

## 🔒 Security notes
- Every file request is validated to stay inside a configured library folder
  (path-traversal safe), and folders can only be added inside the allowed roots
  (defaults to your home dir; override with `MINITUNE_ROOTS`).
- Strict Content-Security-Policy; the framework version header is hidden.
- Intended for home/LAN. For internet access, put it behind a **reverse proxy +
  HTTPS** (Nginx / Caddy) and set `SECURE_COOKIES=1`.

## ⚙️ Environment variables
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3100` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address (LAN-reachable) |
| `MINITUNE_ROOTS` | your home dir | Allowed roots for library folders (`:`-separated) |
| `SECURE_COOKIES` | off | Set `1` when served over HTTPS |
| `ALLOW_LAN_SETUP` | off | Set `1` to allow first-time setup from other devices |
| `TRUST_PROXY` | off | Set when behind a trusted reverse proxy |

## 🛣️ Roadmap ideas
- Change password from Settings (without wiping config)
- Drag-to-reorder playlists (the API already supports reordering)
- On-the-fly transcoding for unsupported codecs
- Online metadata / lyrics, watch history, multi-user

## 📄 License
MIT — free to use & modify.
