const { createApp } = Vue;
const { createPinia, defineStore } = Pinia;

const PLACEHOLDER = '/placeholder.svg';

function shuffleArray(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// The <audio> element is a non-reactive singleton kept in module scope (not in
// store state) so Vue never proxies a DOM node. An optional error callback lets
// the store surface "can't play this track" toasts to the UI layer.
let audioEl = null;
let onErrorToast = null;

// ---------- Player store (Pinia) ----------
// Holds the "currently playing" state + all playback actions. The queue holds
// resolved track OBJECTS (not ids), so currentTrack needs no external lookup.
const usePlayerStore = defineStore('player', {
  state: () => ({
    queue: [],            // track objects in play order
    base: [],             // pre-shuffle order (for toggling shuffle)
    currentIndex: -1,
    playing: false,
    currentTime: 0,
    duration: 0,
    volume: 1,
    shuffle: false,
    repeat: 'off',        // off | all | one
  }),
  getters: {
    currentTrack: (s) => s.queue[s.currentIndex] || null,
    progressPct: (s) => (s.duration ? (s.currentTime / s.duration) * 100 : 0),
  },
  actions: {
    initAudio(onError) {
      if (audioEl) return;
      onErrorToast = onError;
      const a = new Audio();
      a.preload = 'metadata';
      a.volume = this.volume;
      a.addEventListener('timeupdate', () => { this.currentTime = a.currentTime; });
      a.addEventListener('loadedmetadata', () => { this.duration = a.duration || 0; });
      a.addEventListener('play', () => { this.playing = true; });
      a.addEventListener('pause', () => { this.playing = false; });
      a.addEventListener('ended', () => this.onEnded());
      a.addEventListener('error', () => {
        if (a.src) { onErrorToast?.('Cannot play this track — skipping.'); this.next(true); }
      });
      audioEl = a;
    },
    playTracks(tracks, startIndex = 0) {
      if (!tracks.length) return;
      this.base = [...tracks];
      const start = tracks[startIndex] || tracks[0];
      if (this.shuffle) {
        const rest = tracks.filter((_, i) => i !== startIndex);
        shuffleArray(rest);
        this.queue = [start, ...rest];
      } else {
        this.queue = [...tracks];
      }
      this.currentIndex = this.queue.indexOf(start);
      this.loadCurrent(true);
    },
    loadCurrent(autoplay) {
      const t = this.currentTrack;
      if (!t || !audioEl) return;
      audioEl.src = `/api/stream/${t.id}`;
      this.currentTime = 0;
      this.updateMediaSession();
      if (autoplay) audioEl.play().catch(() => {});
    },
    toggle() {
      if (!this.currentTrack || !audioEl) return;
      if (audioEl.paused) audioEl.play().catch(() => {}); else audioEl.pause();
    },
    pause() { if (audioEl) audioEl.pause(); },
    onEnded() {
      if (this.repeat === 'one') { this.loadCurrent(true); return; }
      this.next(true);
    },
    next(fromEnded) {
      if (this.currentIndex < this.queue.length - 1) { this.currentIndex++; this.loadCurrent(true); }
      else if (this.repeat === 'all') { this.currentIndex = 0; this.loadCurrent(true); }
      else if (fromEnded) { this.playing = false; }
      else if (this.queue.length) { this.currentIndex = 0; this.loadCurrent(true); }
    },
    prev() {
      if (audioEl && audioEl.currentTime > 3) { audioEl.currentTime = 0; return; }
      if (this.currentIndex > 0) { this.currentIndex--; this.loadCurrent(true); }
      else if (audioEl) { audioEl.currentTime = 0; }
    },
    jumpTo(i) { this.currentIndex = i; this.loadCurrent(true); },
    toggleShuffle() {
      this.shuffle = !this.shuffle;
      if (!this.base.length) return;
      const cur = this.currentTrack;
      if (this.shuffle) {
        const rest = this.base.filter((t) => t !== cur);
        shuffleArray(rest);
        this.queue = [cur, ...rest];
      } else {
        this.queue = [...this.base];
      }
      this.currentIndex = this.queue.indexOf(cur);
    },
    cycleRepeat() {
      this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    },
    seekToPct(pct) { if (audioEl && this.duration) audioEl.currentTime = pct * this.duration; },
    setVolumePct(pct) { this.volume = pct; if (audioEl) audioEl.volume = pct; },
    updateMediaSession() {
      if (!('mediaSession' in navigator)) return;
      const t = this.currentTrack;
      if (!t) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title, artist: t.artist, album: t.album,
        artwork: [{ src: `/api/cover/${t.albumId}`, sizes: '300x300' }],
      });
      navigator.mediaSession.setActionHandler('play', () => this.toggle());
      navigator.mediaSession.setActionHandler('pause', () => this.toggle());
      navigator.mediaSession.setActionHandler('previoustrack', () => this.prev());
      navigator.mediaSession.setActionHandler('nexttrack', () => this.next());
    },
  },
});

const app = createApp({
  data() {
    return {
      status: 'loading',        // loading | setup | login | ready
      pw: '', pw2: '', authError: '', authBusy: false,

      view: 'home',             // home | songs | albums | artists | album | artist | playlist | search | settings
      openAlbumId: null,
      openArtistName: null,
      openPlaylistId: null,

      lib: { tracks: [], albums: [], artists: [] },
      trackMap: {},
      albumsById: {},
      playlists: [],
      likes: [],                // liked track ids (newest first)
      loadingLib: true,
      query: '',

      // right-hand panel: null | 'now' (now playing) | 'queue'
      // (playback state itself lives in the Pinia player store)
      rightPanel: null,
      // sidebar "Your Library" filter chip
      sideTab: 'playlists',     // playlists | albums | artists
      // simple back-navigation stack (topbar back arrow, Spotify-style)
      navStack: [],

      // ui
      theme: localStorage.getItem('mt-theme') || 'system',  // system | light | dark
      menuOpen: false,
      heroRgb: null,            // [r,g,b] dominant colour of the open album/playlist cover

      // settings / modals
      libraries: [],
      libInput: '',
      libBusy: false,
      fsModal: false, fsCur: '', fsParent: '', fsDirs: [],
      plModal: false, plName: '',
      addModal: false, addTrackId: null,
      renameModal: false, renameId: null, renameVal: '',

      toasts: [], toastId: 0,
    };
  },

  computed: {
    // The Pinia player store; template/methods read playback state through here.
    player() { return usePlayerStore(); },
    // Read-only proxies so the (large) template keeps using the same names.
    currentTrack() { return this.player.currentTrack; },
    playing() { return this.player.playing; },
    shuffle() { return this.player.shuffle; },
    repeat() { return this.player.repeat; },
    currentTime() { return this.player.currentTime; },
    duration() { return this.player.duration; },
    volume() { return this.player.volume; },
    queue() { return this.player.queue; },
    qIndex() { return this.player.currentIndex; },
    allSongs() {
      return [...this.lib.tracks].sort((a, b) => a.title.localeCompare(b.title));
    },
    activeAlbum() {
      return this.albumsById[this.openAlbumId] || null;
    },
    albumTracks() {
      const a = this.activeAlbum;
      if (!a) return [];
      return a.trackIds.map((id) => this.trackMap[id]).filter(Boolean);
    },
    artistAlbums() {
      if (!this.openArtistName) return [];
      return this.lib.albums.filter((a) => a.artist === this.openArtistName);
    },
    activePlaylist() {
      return this.playlists.find((p) => p.id === this.openPlaylistId) || null;
    },
    playlistTracks() {
      const p = this.activePlaylist;
      if (!p) return [];
      return p.trackIds.map((id) => this.trackMap[id]).filter(Boolean);
    },
    likedSet() {
      return new Set(this.likes);
    },
    likedTracks() {
      return this.likes.map((id) => this.trackMap[id]).filter(Boolean);
    },
    searchResults() {
      const q = this.query.trim().toLowerCase();
      if (!q) return { albums: [], artists: [], tracks: [] };
      const has = (s) => (s || '').toLowerCase().includes(q);
      return {
        albums: this.lib.albums.filter((a) => has(a.name) || has(a.artist)).slice(0, 12),
        artists: this.lib.artists.filter((a) => has(a.name)).slice(0, 12),
        tracks: this.lib.tracks.filter((t) => has(t.title) || has(t.artist) || has(t.album)).slice(0, 40),
      };
    },
    progressPct() { return this.player.progressPct; },
    // Dynamic hero gradient: dominant cover colour fading into the page bg (so it
    // works in both light and dark themes). Empty when no colour was extracted.
    heroStyle() {
      if (!this.heroRgb) return {};
      const [r, g, b] = this.heroRgb;
      return {
        background: `linear-gradient(180deg, rgb(${r},${g},${b}) 0%, ` +
          `rgba(${r},${g},${b},0.55) 32%, rgba(${r},${g},${b},0) 90%)`,
      };
    },
  },

  async mounted() {
    this.applyTheme();
    // React to OS light/dark changes while in "system" mode.
    this.systemMedia = window.matchMedia('(prefers-color-scheme: dark)');
    this.systemMedia.addEventListener('change', () => {
      if (this.theme === 'system') this.applyTheme();
    });
    // Close the top-right menu when clicking anywhere else.
    document.addEventListener('click', (e) => {
      if (this.menuOpen && !e.target.closest('.menu-wrap')) this.menuOpen = false;
    });
    this.player.initAudio((msg) => this.toast(msg, true));
    await this.boot();
  },

  methods: {
    // ---------- Theme ----------
    applyTheme() {
      const resolved = this.theme === 'system'
        ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : this.theme;
      document.documentElement.dataset.theme = resolved;
    },
    setTheme(t) {
      this.theme = t;
      localStorage.setItem('mt-theme', t);
      this.applyTheme();
    },

    // ---------- API helper ----------
    async api(path, opts = {}) {
      const res = await fetch(path, {
        headers: opts.body ? { 'Content-Type': 'application/json' } : {},
        ...opts,
      });
      if (res.status === 401) { this.status = 'login'; throw new Error('unauthorized'); }
      let data = null;
      try { data = await res.json(); } catch { /* no body */ }
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return data;
    },

    // ---------- Boot / auth ----------
    async boot() {
      try {
        const s = await this.api('/api/status');
        if (!s.configured) { this.status = 'setup'; return; }
        if (!s.authenticated) { this.status = 'login'; return; }
        this.status = 'ready';
        await this.loadAll();
      } catch {
        this.status = 'login';
      }
    },
    async doSetup() {
      this.authError = '';
      if (this.pw.length < 8) { this.authError = 'Password must be at least 8 characters.'; return; }
      if (this.pw !== this.pw2) { this.authError = 'Passwords do not match.'; return; }
      this.authBusy = true;
      try {
        await this.api('/api/setup', { method: 'POST', body: JSON.stringify({ password: this.pw }) });
        this.pw = this.pw2 = '';
        this.status = 'ready';
        await this.loadAll();
      } catch (e) { this.authError = e.message; }
      finally { this.authBusy = false; }
    },
    async doLogin() {
      this.authError = ''; this.authBusy = true;
      try {
        await this.api('/api/login', { method: 'POST', body: JSON.stringify({ password: this.pw }) });
        this.pw = '';
        this.status = 'ready';
        await this.loadAll();
      } catch (e) { this.authError = e.message; }
      finally { this.authBusy = false; }
    },
    async logout() {
      try { await this.api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      this.player.pause();
      this.status = 'login';
    },

    // ---------- Data ----------
    async loadAll() {
      await Promise.all([
        this.loadLibrary(false), this.loadPlaylists(), this.loadLibraries(), this.loadLikes(),
      ]);
    },
    async loadLibrary(refresh) {
      this.loadingLib = true;
      try {
        const data = await this.api('/api/library' + (refresh ? '?refresh=1' : ''));
        this.lib = data;
        this.trackMap = Object.fromEntries(data.tracks.map((t) => [t.id, t]));
        this.albumsById = Object.fromEntries(data.albums.map((a) => [a.id, a]));
      } catch (e) { this.toast(e.message, true); }
      finally { this.loadingLib = false; }
    },
    async loadPlaylists() {
      try { this.playlists = (await this.api('/api/playlists')).playlists; }
      catch { /* ignore */ }
    },
    async loadLibraries() {
      try { this.libraries = (await this.api('/api/libraries')).libraries; }
      catch { /* ignore */ }
    },
    async loadLikes() {
      try { this.likes = (await this.api('/api/likes')).likes; }
      catch { /* ignore */ }
    },

    // ---------- Liked Songs ----------
    isLiked(id) { return this.likedSet.has(id); },
    async toggleLike(id) {
      if (!id) return;
      try {
        this.likes = this.isLiked(id)
          ? (await this.api(`/api/likes/${id}`, { method: 'DELETE' })).likes
          : (await this.api('/api/likes', { method: 'POST', body: JSON.stringify({ trackId: id }) })).likes;
      } catch (e) { this.toast(e.message, true); }
    },
    openLiked() {
      if (this.view !== 'liked') this.navPush();
      this.view = 'liked';
      const first = this.likedTracks[0];
      this.extractHeroColor(first ? this.trackCover(first) : PLACEHOLDER);
    },

    // ---------- Navigation ----------
    navPush() {
      this.navStack.push({
        view: this.view,
        openAlbumId: this.openAlbumId,
        openArtistName: this.openArtistName,
        openPlaylistId: this.openPlaylistId,
      });
      if (this.navStack.length > 50) this.navStack.shift();
    },
    goBack() {
      const s = this.navStack.pop();
      if (!s) return;
      this.view = s.view;
      this.openAlbumId = s.openAlbumId;
      this.openArtistName = s.openArtistName;
      this.openPlaylistId = s.openPlaylistId;
      // Restore the hero colour for detail views.
      if (s.view === 'album' && s.openAlbumId) {
        this.extractHeroColor(this.albumCover(s.openAlbumId));
      } else if (s.view === 'playlist' && s.openPlaylistId) {
        const p = this.playlists.find((x) => x.id === s.openPlaylistId);
        const first = p && this.trackMap[p.trackIds[0]];
        this.extractHeroColor(first ? this.trackCover(first) : PLACEHOLDER);
      } else if (s.view === 'liked') {
        const first = this.likedTracks[0];
        this.extractHeroColor(first ? this.trackCover(first) : PLACEHOLDER);
      }
    },
    go(view) {
      if (view !== this.view) this.navPush();
      this.view = view;
    },
    openAlbum(id) {
      this.navPush();
      this.openAlbumId = id; this.view = 'album';
      this.extractHeroColor(this.albumCover(id));
    },
    openArtist(name) {
      this.navPush();
      this.openArtistName = name; this.view = 'artist';
    },
    openPlaylist(id) {
      this.navPush();
      this.openPlaylistId = id; this.view = 'playlist';
      const p = this.playlists.find((x) => x.id === id);
      const first = p && this.trackMap[p.trackIds[0]];
      this.extractHeroColor(first ? this.trackCover(first) : PLACEHOLDER);
    },
    toggleRight(which) {
      this.rightPanel = this.rightPanel === which ? null : which;
    },
    toggleFullscreen() {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen().catch(() => {});
    },

    // Pull the dominant colour out of a cover image with color-thief (vendored
    // locally). Same-origin covers, so no CORS/canvas-taint issues.
    extractHeroColor(url) {
      this.heroRgb = null;
      if (!url || url === PLACEHOLDER || !window.ColorThief) return;
      const img = new Image();
      const run = () => {
        try { this.heroRgb = new window.ColorThief().getColor(img); }
        catch { this.heroRgb = null; }
      };
      img.addEventListener('load', run, { once: true });
      img.addEventListener('error', () => { this.heroRgb = null; }, { once: true });
      img.src = url;
      if (img.complete && img.naturalWidth) run(); // already cached
    },

    // ---------- Cover helpers ----------
    albumCover(id) {
      const a = this.albumsById[id];
      return a && a.hasCover ? `/api/cover/${id}` : PLACEHOLDER;
    },
    trackCover(t) { return t ? this.albumCover(t.albumId) : PLACEHOLDER; },
    playlistCover(p) {
      const first = p && p.trackIds.length ? this.trackMap[p.trackIds[0]] : null;
      return first ? this.trackCover(first) : PLACEHOLDER;
    },

    // ---------- Player (thin wrappers over the Pinia store) ----------
    // Resolve the id lists the template passes into track objects for the store.
    playContext(ids, startIndex) {
      const tracks = ids.map((id) => this.trackMap[id]).filter(Boolean);
      if (!tracks.length) return;
      const startId = ids[startIndex];
      let idx = tracks.findIndex((t) => t.id === startId);
      if (idx < 0) idx = 0;
      this.player.playTracks(tracks, idx);
    },
    playShuffled(ids) {
      const tracks = ids.map((id) => this.trackMap[id]).filter(Boolean);
      if (!tracks.length) return;
      this.player.shuffle = true;
      this.player.playTracks(tracks, Math.floor(Math.random() * tracks.length));
    },
    togglePlay() {
      if (!this.player.currentTrack) {
        if (this.lib.tracks.length) this.playContext(this.allSongs.map((t) => t.id), 0);
        return;
      }
      this.player.toggle();
    },
    next(fromEnded) { this.player.next(fromEnded); },
    prev() { this.player.prev(); },
    jumpTo(i) { this.player.jumpTo(i); },
    toggleShuffle() { this.player.toggleShuffle(); },
    cycleRepeat() { this.player.cycleRepeat(); },
    seek(e) {
      if (!this.player.duration) return;
      const r = e.currentTarget.getBoundingClientRect();
      this.player.seekToPct(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
    },
    setVolume(e) {
      const r = e.currentTarget.getBoundingClientRect();
      this.player.setVolumePct(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
    },

    // ---------- Playlists ----------
    async createPlaylist() {
      const name = this.plName.trim();
      if (!name) return;
      try {
        const { playlist } = await this.api('/api/playlists', { method: 'POST', body: JSON.stringify({ name }) });
        this.playlists.push(playlist);
        this.plModal = false; this.plName = '';
        this.toast(`Playlist “${playlist.name}” created`);
      } catch (e) { this.toast(e.message, true); }
    },
    openRename(p) { this.renameId = p.id; this.renameVal = p.name; this.renameModal = true; },
    async doRename() {
      try {
        const { playlist } = await this.api(`/api/playlists/${this.renameId}`, {
          method: 'PATCH', body: JSON.stringify({ name: this.renameVal }),
        });
        const i = this.playlists.findIndex((p) => p.id === playlist.id);
        if (i >= 0) this.playlists[i] = playlist;
        this.renameModal = false;
      } catch (e) { this.toast(e.message, true); }
    },
    async deletePlaylist(p) {
      if (!confirm(`Delete playlist “${p.name}”?`)) return;
      try {
        await this.api(`/api/playlists/${p.id}`, { method: 'DELETE' });
        this.playlists = this.playlists.filter((x) => x.id !== p.id);
        if (this.openPlaylistId === p.id) this.view = 'home';
      } catch (e) { this.toast(e.message, true); }
    },
    openAdd(trackId) { this.addTrackId = trackId; this.addModal = true; },
    async addToPlaylist(playlistId) {
      try {
        const { playlist } = await this.api(`/api/playlists/${playlistId}/tracks`, {
          method: 'POST', body: JSON.stringify({ trackIds: [this.addTrackId] }),
        });
        const i = this.playlists.findIndex((p) => p.id === playlist.id);
        if (i >= 0) this.playlists[i] = playlist;
        this.addModal = false;
        this.toast(`Added to “${playlist.name}”`);
      } catch (e) { this.toast(e.message, true); }
    },
    async removeFromPlaylist(trackId) {
      const p = this.activePlaylist; if (!p) return;
      try {
        const { playlist } = await this.api(`/api/playlists/${p.id}/tracks/${trackId}`, { method: 'DELETE' });
        const i = this.playlists.findIndex((x) => x.id === playlist.id);
        if (i >= 0) this.playlists[i] = playlist;
      } catch (e) { this.toast(e.message, true); }
    },

    // ---------- Library folders ----------
    async addLibrary() {
      const dir = this.libInput.trim();
      if (!dir) return;
      this.libBusy = true;
      try {
        const { libraries } = await this.api('/api/libraries', { method: 'POST', body: JSON.stringify({ dir }) });
        this.libraries = libraries; this.libInput = '';
        this.toast('Folder added — scanning…');
        await this.loadLibrary(true);
      } catch (e) { this.toast(e.message, true); }
      finally { this.libBusy = false; }
    },
    async removeLibrary(dir) {
      try {
        const { libraries } = await this.api('/api/libraries', { method: 'DELETE', body: JSON.stringify({ dir }) });
        this.libraries = libraries;
        await this.loadLibrary(true);
      } catch (e) { this.toast(e.message, true); }
    },
    async openBrowse() {
      this.fsModal = true;
      await this.browseTo('');
    },
    async browseTo(p) {
      try {
        const data = await this.api('/api/fs' + (p ? `?path=${encodeURIComponent(p)}` : ''));
        this.fsCur = data.current; this.fsParent = data.parent; this.fsDirs = data.dirs;
      } catch (e) { this.toast(e.message, true); }
    },
    pickCurrent() { this.libInput = this.fsCur; this.fsModal = false; },

    // ---------- Utils ----------
    fmt(sec) {
      if (!sec && sec !== 0) return '–:--';
      sec = Math.floor(sec);
      const m = Math.floor(sec / 60), s = sec % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    },
    toast(msg, err = false) {
      const id = ++this.toastId;
      this.toasts.push({ id, msg, err });
      setTimeout(() => { this.toasts = this.toasts.filter((t) => t.id !== id); }, 3200);
    },
  },

  template: `
<div v-if="status === 'loading'" class="auth-wrap"><div class="spinner"></div></div>

<!-- ===== Auth ===== -->
<div v-else-if="status === 'setup' || status === 'login'" class="auth-wrap">
  <div class="auth-card">
    <h1><i class="bi bi-music-note-beamed"></i> Mini-Tune</h1>
    <template v-if="status === 'setup'">
      <p>Welcome! Create a password to protect your music server.</p>
      <input type="password" v-model="pw" placeholder="New password (min. 8 chars)" @keyup.enter="doSetup">
      <input type="password" v-model="pw2" placeholder="Confirm password" @keyup.enter="doSetup">
      <div class="form-error">{{ authError }}</div>
      <button class="btn-primary" :disabled="authBusy" @click="doSetup">Create password</button>
    </template>
    <template v-else>
      <p>Enter your password to continue.</p>
      <input type="password" v-model="pw" placeholder="Password" @keyup.enter="doLogin">
      <div class="form-error">{{ authError }}</div>
      <button class="btn-primary" :disabled="authBusy" @click="doLogin">Log in</button>
    </template>
  </div>
</div>

<!-- ===== App ===== -->
<div v-else class="shell">
  <!-- Topbar -->
  <header class="topbar">
    <div class="brand"><i class="bi bi-music-note-beamed"></i><span>Mini-Tune</span></div>
    <div class="top-center">
      <div class="nav-arrows">
        <button title="Go back" :disabled="!navStack.length" @click="goBack()"><i class="bi bi-chevron-left"></i></button>
      </div>
      <button class="home-btn" :class="{active: view==='home'}" title="Home" @click="go('home')">
        <i class="bi" :class="view==='home' ? 'bi-house-door-fill' : 'bi-house-door'"></i>
      </button>
      <div class="search">
        <span class="s-ico"><i class="bi bi-search"></i></span>
        <input v-model="query" placeholder="What do you want to play?"
               @focus="go('search')" @input="view='search'">
      </div>
    </div>
    <div class="top-right">
      <button class="icon-btn" title="Settings" @click="go('settings')"><i class="bi bi-gear"></i></button>
      <div class="menu-wrap">
        <button class="icon-btn" title="Menu" @click="menuOpen = !menuOpen"><i class="bi bi-list"></i></button>
        <div v-if="menuOpen" class="dropdown">
          <button class="menu-item" @click="loadLibrary(true); menuOpen=false"><i class="bi bi-arrow-clockwise"></i> Rescan library</button>
          <button class="menu-item" @click="toggleRight('queue'); menuOpen=false"><i class="bi bi-list-ul"></i> Play queue</button>
          <button class="menu-item" @click="go('settings'); menuOpen=false"><i class="bi bi-gear"></i> Settings</button>
          <div class="menu-sep"></div>
          <div class="menu-label">Appearance</div>
          <div class="theme-seg">
            <button :class="{active: theme==='system'}" @click="setTheme('system')"><i class="bi bi-circle-half"></i> System</button>
            <button :class="{active: theme==='light'}" @click="setTheme('light')"><i class="bi bi-sun"></i> Light</button>
            <button :class="{active: theme==='dark'}" @click="setTheme('dark')"><i class="bi bi-moon-stars"></i> Dark</button>
          </div>
          <div class="menu-sep"></div>
          <button class="menu-item danger" @click="logout"><i class="bi bi-box-arrow-right"></i> Log out</button>
        </div>
      </div>
    </div>
  </header>

  <!-- Body: floating panels (sidebar / main / right panel) -->
  <div class="body">
    <!-- Sidebar: Your Library -->
    <aside class="sidebar">
      <div class="lib-head">
        <button class="lib-title" @click="sideTab='playlists'"><i class="bi bi-collection"></i> Your Library</button>
        <button class="lib-add" title="Create playlist" @click="plModal = true"><i class="bi bi-plus-lg"></i></button>
      </div>
      <div class="chips">
        <button class="chip" :class="{active: sideTab==='playlists'}" @click="sideTab='playlists'">Playlists</button>
        <button class="chip" :class="{active: sideTab==='albums'}" @click="sideTab='albums'">Albums</button>
        <button class="chip" :class="{active: sideTab==='artists'}" @click="sideTab='artists'">Artists</button>
      </div>
      <div class="side-list">
        <template v-if="sideTab==='playlists'">
          <div class="side-row" :class="{active: view==='liked'}" @click="openLiked()">
            <div class="side-cover liked-tile"><i class="bi bi-heart-fill"></i></div>
            <div class="side-meta">
              <div class="side-name">Liked Songs</div>
              <div class="side-sub"><i class="bi bi-pin-angle-fill pin"></i> Playlist · {{ likes.length }} songs</div>
            </div>
          </div>
          <div v-for="p in playlists" :key="p.id" class="side-row"
               :class="{active: view==='playlist' && openPlaylistId===p.id}" @click="openPlaylist(p.id)">
            <img class="side-cover" :src="playlistCover(p)" loading="lazy" alt="">
            <div class="side-meta">
              <div class="side-name">{{ p.name }}</div>
              <div class="side-sub">Playlist · {{ p.trackIds.length }} songs</div>
            </div>
          </div>
          <div v-if="!playlists.length" class="side-cta">
            <b>Create your first playlist</b>
            <span>It's easy, we'll help you</span>
            <button class="btn-pill-light" @click="plModal = true">Create playlist</button>
          </div>
        </template>
        <template v-else-if="sideTab==='albums'">
          <div v-for="a in lib.albums" :key="a.id" class="side-row"
               :class="{active: view==='album' && openAlbumId===a.id}" @click="openAlbum(a.id)">
            <img class="side-cover" :src="albumCover(a.id)" loading="lazy" alt="">
            <div class="side-meta">
              <div class="side-name">{{ a.name }}</div>
              <div class="side-sub">Album · {{ a.artist }}</div>
            </div>
          </div>
          <div v-if="!lib.albums.length" class="side-cta"><span>No albums yet.</span></div>
        </template>
        <template v-else>
          <div v-for="a in lib.artists" :key="a.name" class="side-row"
               :class="{active: view==='artist' && openArtistName===a.name}" @click="openArtist(a.name)">
            <img class="side-cover round" :src="albumCover(a.albumIds[0])" loading="lazy" alt="">
            <div class="side-meta">
              <div class="side-name">{{ a.name }}</div>
              <div class="side-sub">Artist</div>
            </div>
          </div>
          <div v-if="!lib.artists.length" class="side-cta"><span>No artists yet.</span></div>
        </template>
      </div>
    </aside>

  <!-- Main -->
  <main class="main">
    <div v-if="['home','songs','albums','artists','search','liked'].includes(view)" class="main-chips">
      <button class="chip" :class="{active: view==='home'}" @click="go('home')">All</button>
      <button class="chip" :class="{active: view==='songs'}" @click="go('songs')">Songs</button>
      <button class="chip" :class="{active: view==='albums'}" @click="go('albums')">Albums</button>
      <button class="chip" :class="{active: view==='artists'}" @click="go('artists')">Artists</button>
      <button class="chip" :class="{active: view==='liked'}" @click="openLiked()">Liked Songs</button>
    </div>

    <div class="content">
      <div v-if="loadingLib && !lib.tracks.length" class="spinner"></div>

      <!-- Home -->
      <template v-else-if="view==='home'">
        <h1 class="page-title">Good vibes <i class="bi bi-headphones"></i></h1>
        <div v-if="!lib.albums.length" class="empty">
          <div class="big"><i class="bi bi-music-note-beamed"></i></div>
          <h3>Your library is empty</h3>
          <p>Go to <b>Settings</b> and add a folder full of music to get started.</p>
          <button class="btn-ghost" @click="go('settings')" style="margin-top:14px">Open Settings</button>
        </div>
        <template v-else>
          <div class="section-sub">{{ lib.tracks.length }} songs · {{ lib.albums.length }} albums · {{ lib.artists.length }} artists</div>
          <div class="grid">
            <div v-for="a in lib.albums.slice(0, 18)" :key="a.id" class="card" @click="openAlbum(a.id)">
              <img class="cover" :src="albumCover(a.id)" loading="lazy" alt="">
              <button class="card-play" @click.stop="playContext(a.trackIds, 0)"><i class="bi bi-play-fill"></i></button>
              <div class="card-title">{{ a.name }}</div>
              <div class="card-sub">{{ a.artist }}</div>
            </div>
          </div>
        </template>
      </template>

      <!-- Songs -->
      <template v-else-if="view==='songs'">
        <h1 class="page-title">All Songs</h1>
        <div v-if="!allSongs.length" class="empty"><div class="big"><i class="bi bi-music-note-beamed"></i></div><h3>No songs found</h3></div>
        <div class="tracklist" v-else>
          <div v-for="(t, i) in allSongs" :key="t.id" class="trow"
               :class="{playing: currentTrack && currentTrack.id===t.id}"
               @dblclick="playContext(allSongs.map(x=>x.id), i)">
            <div class="idx">
              <span class="num">{{ i+1 }}</span>
              <span class="play" @click="playContext(allSongs.map(x=>x.id), i)" style="cursor:pointer"><i class="bi bi-play-fill"></i></span>
            </div>
            <div class="tt-main">
              <img class="mini-cover" :src="trackCover(t)" loading="lazy" alt="">
              <div style="min-width:0">
                <div class="tt-title">{{ t.title }}</div>
                <div class="tt-artist">{{ t.artist }}</div>
              </div>
            </div>
            <div class="tt-album" @click="openAlbum(t.albumId)" style="cursor:pointer">{{ t.album }}</div>
            <button class="row-like" :class="{on: isLiked(t.id)}" :title="isLiked(t.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'" @click="toggleLike(t.id)"><i class="bi" :class="isLiked(t.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i></button>
            <div class="tt-dur">{{ fmt(t.duration) }}</div>
            <button class="row-menu" title="Add to playlist" @click="openAdd(t.id)"><i class="bi bi-plus-lg"></i></button>
          </div>
        </div>
      </template>

      <!-- Albums -->
      <template v-else-if="view==='albums'">
        <h1 class="page-title">Albums</h1>
        <div class="grid">
          <div v-for="a in lib.albums" :key="a.id" class="card" @click="openAlbum(a.id)">
            <img class="cover" :src="albumCover(a.id)" loading="lazy" alt="">
            <button class="card-play" @click.stop="playContext(a.trackIds, 0)"><i class="bi bi-play-fill"></i></button>
            <div class="card-title">{{ a.name }}</div>
            <div class="card-sub">{{ a.artist }}<span v-if="a.year"> · {{ a.year }}</span></div>
          </div>
        </div>
      </template>

      <!-- Artists -->
      <template v-else-if="view==='artists'">
        <h1 class="page-title">Artists</h1>
        <div class="grid">
          <div v-for="a in lib.artists" :key="a.name" class="card" @click="openArtist(a.name)">
            <img class="cover avatar" :src="albumCover(a.albumIds[0])" loading="lazy" alt="">
            <div class="card-title">{{ a.name }}</div>
            <div class="card-sub">{{ a.albumCount }} albums · {{ a.trackCount }} songs</div>
          </div>
        </div>
      </template>

      <!-- Album detail -->
      <template v-else-if="view==='album' && activeAlbum">
        <div class="track-head" :style="heroStyle">
          <img class="cover-lg" :src="albumCover(activeAlbum.id)" alt="">
          <div class="meta">
            <div class="kind">Album</div>
            <h2>{{ activeAlbum.name }}</h2>
            <div class="by">{{ activeAlbum.artist }} · {{ activeAlbum.trackCount }} songs<span v-if="activeAlbum.year"> · {{ activeAlbum.year }}</span></div>
            <div class="head-actions">
              <button class="btn-play-round" title="Play" @click="playContext(albumTracks.map(t=>t.id), 0)"><i class="bi bi-play-fill"></i></button>
              <button class="icon-ghost" title="Shuffle" @click="playShuffled(albumTracks.map(t=>t.id))"><i class="bi bi-shuffle"></i></button>
            </div>
          </div>
        </div>
        <div class="tracklist">
          <div v-for="(t, i) in albumTracks" :key="t.id" class="trow"
               :class="{playing: currentTrack && currentTrack.id===t.id}"
               @dblclick="playContext(albumTracks.map(x=>x.id), i)">
            <div class="idx">
              <span class="num">{{ t.trackNo || i+1 }}</span>
              <span class="play" @click="playContext(albumTracks.map(x=>x.id), i)" style="cursor:pointer"><i class="bi bi-play-fill"></i></span>
            </div>
            <div class="tt-main">
              <div style="min-width:0">
                <div class="tt-title">{{ t.title }}</div>
                <div class="tt-artist">{{ t.artist }}</div>
              </div>
            </div>
            <div class="tt-album"></div>
            <button class="row-like" :class="{on: isLiked(t.id)}" :title="isLiked(t.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'" @click="toggleLike(t.id)"><i class="bi" :class="isLiked(t.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i></button>
            <div class="tt-dur">{{ fmt(t.duration) }}</div>
            <button class="row-menu" title="Add to playlist" @click="openAdd(t.id)"><i class="bi bi-plus-lg"></i></button>
          </div>
        </div>
      </template>

      <!-- Artist detail -->
      <template v-else-if="view==='artist' && openArtistName">
        <h1 class="page-title">{{ openArtistName }}</h1>
        <div class="section-sub">{{ artistAlbums.length }} albums</div>
        <div class="grid">
          <div v-for="a in artistAlbums" :key="a.id" class="card" @click="openAlbum(a.id)">
            <img class="cover" :src="albumCover(a.id)" loading="lazy" alt="">
            <button class="card-play" @click.stop="playContext(a.trackIds, 0)"><i class="bi bi-play-fill"></i></button>
            <div class="card-title">{{ a.name }}</div>
            <div class="card-sub"><span v-if="a.year">{{ a.year }} · </span>{{ a.trackCount }} songs</div>
          </div>
        </div>
      </template>

      <!-- Playlist detail -->
      <template v-else-if="view==='playlist' && activePlaylist">
        <div class="track-head" :style="heroStyle">
          <img class="cover-lg" :src="playlistTracks.length ? trackCover(playlistTracks[0]) : '/placeholder.svg'" alt="">
          <div class="meta">
            <div class="kind">Playlist</div>
            <h2>{{ activePlaylist.name }}</h2>
            <div class="by">{{ playlistTracks.length }} songs</div>
            <div class="head-actions">
              <button class="btn-play-round" title="Play" :disabled="!playlistTracks.length" @click="playContext(playlistTracks.map(t=>t.id), 0)"><i class="bi bi-play-fill"></i></button>
              <button class="icon-ghost" title="Shuffle" :disabled="!playlistTracks.length" @click="playShuffled(playlistTracks.map(t=>t.id))"><i class="bi bi-shuffle"></i></button>
              <button class="icon-ghost" title="Rename" @click="openRename(activePlaylist)"><i class="bi bi-pencil"></i></button>
              <button class="icon-ghost" title="Delete" @click="deletePlaylist(activePlaylist)"><i class="bi bi-trash"></i></button>
            </div>
          </div>
        </div>
        <div v-if="!playlistTracks.length" class="empty"><div class="big"><i class="bi bi-music-note-list"></i></div><h3>This playlist is empty</h3><p>Add songs with the <i class="bi bi-plus-lg"></i> button in any track list.</p></div>
        <div class="tracklist" v-else>
          <div v-for="(t, i) in playlistTracks" :key="t.id" class="trow"
               :class="{playing: currentTrack && currentTrack.id===t.id}"
               @dblclick="playContext(playlistTracks.map(x=>x.id), i)">
            <div class="idx">
              <span class="num">{{ i+1 }}</span>
              <span class="play" @click="playContext(playlistTracks.map(x=>x.id), i)" style="cursor:pointer"><i class="bi bi-play-fill"></i></span>
            </div>
            <div class="tt-main">
              <img class="mini-cover" :src="trackCover(t)" loading="lazy" alt="">
              <div style="min-width:0">
                <div class="tt-title">{{ t.title }}</div>
                <div class="tt-artist">{{ t.artist }}</div>
              </div>
            </div>
            <div class="tt-album">{{ t.album }}</div>
            <button class="row-like" :class="{on: isLiked(t.id)}" :title="isLiked(t.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'" @click="toggleLike(t.id)"><i class="bi" :class="isLiked(t.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i></button>
            <div class="tt-dur">{{ fmt(t.duration) }}</div>
            <button class="row-menu" title="Remove from playlist" @click="removeFromPlaylist(t.id)"><i class="bi bi-x-lg"></i></button>
          </div>
        </div>
      </template>

      <!-- Liked Songs -->
      <template v-else-if="view==='liked'">
        <div class="track-head" :style="heroStyle">
          <div class="cover-lg liked-hero"><i class="bi bi-heart-fill"></i></div>
          <div class="meta">
            <div class="kind">Playlist</div>
            <h2>Liked Songs</h2>
            <div class="by">{{ likedTracks.length }} songs</div>
            <div class="head-actions">
              <button class="btn-play-round" title="Play" :disabled="!likedTracks.length" @click="playContext(likedTracks.map(t=>t.id), 0)"><i class="bi bi-play-fill"></i></button>
              <button class="icon-ghost" title="Shuffle" :disabled="!likedTracks.length" @click="playShuffled(likedTracks.map(t=>t.id))"><i class="bi bi-shuffle"></i></button>
            </div>
          </div>
        </div>
        <div v-if="!likedTracks.length" class="empty">
          <div class="big"><i class="bi bi-heart"></i></div>
          <h3>Songs you like will appear here</h3>
          <p>Tap the <i class="bi bi-heart"></i> in the player bar while a song is playing.</p>
        </div>
        <div class="tracklist" v-else>
          <div v-for="(t, i) in likedTracks" :key="t.id" class="trow"
               :class="{playing: currentTrack && currentTrack.id===t.id}"
               @dblclick="playContext(likedTracks.map(x=>x.id), i)">
            <div class="idx">
              <span class="num">{{ i+1 }}</span>
              <span class="play" @click="playContext(likedTracks.map(x=>x.id), i)" style="cursor:pointer"><i class="bi bi-play-fill"></i></span>
            </div>
            <div class="tt-main">
              <img class="mini-cover" :src="trackCover(t)" loading="lazy" alt="">
              <div style="min-width:0">
                <div class="tt-title">{{ t.title }}</div>
                <div class="tt-artist">{{ t.artist }}</div>
              </div>
            </div>
            <div class="tt-album" @click="openAlbum(t.albumId)" style="cursor:pointer">{{ t.album }}</div>
            <button class="row-like on" title="Remove from Liked Songs" @click="toggleLike(t.id)"><i class="bi bi-check-circle-fill"></i></button>
            <div class="tt-dur">{{ fmt(t.duration) }}</div>
            <button class="row-menu" title="Add to playlist" @click="openAdd(t.id)"><i class="bi bi-plus-lg"></i></button>
          </div>
        </div>
      </template>

      <!-- Search -->
      <template v-else-if="view==='search'">
        <div v-if="!query.trim()" class="empty"><div class="big"><i class="bi bi-search"></i></div><h3>Search your library</h3></div>
        <template v-else>
          <template v-if="searchResults.artists.length">
            <h1 class="page-title" style="font-size:20px">Artists</h1>
            <div class="grid" style="margin-bottom:26px">
              <div v-for="a in searchResults.artists" :key="a.name" class="card" @click="openArtist(a.name)">
                <img class="cover avatar" :src="albumCover(a.albumIds[0])" loading="lazy" alt="">
                <div class="card-title">{{ a.name }}</div>
                <div class="card-sub">{{ a.trackCount }} songs</div>
              </div>
            </div>
          </template>
          <template v-if="searchResults.albums.length">
            <h1 class="page-title" style="font-size:20px">Albums</h1>
            <div class="grid" style="margin-bottom:26px">
              <div v-for="a in searchResults.albums" :key="a.id" class="card" @click="openAlbum(a.id)">
                <img class="cover" :src="albumCover(a.id)" loading="lazy" alt="">
                <button class="card-play" @click.stop="playContext(a.trackIds, 0)"><i class="bi bi-play-fill"></i></button>
                <div class="card-title">{{ a.name }}</div>
                <div class="card-sub">{{ a.artist }}</div>
              </div>
            </div>
          </template>
          <template v-if="searchResults.tracks.length">
            <h1 class="page-title" style="font-size:20px">Songs</h1>
            <div class="tracklist">
              <div v-for="(t, i) in searchResults.tracks" :key="t.id" class="trow"
                   :class="{playing: currentTrack && currentTrack.id===t.id}"
                   @dblclick="playContext(searchResults.tracks.map(x=>x.id), i)">
                <div class="idx"><span class="num">{{ i+1 }}</span><span class="play" @click="playContext(searchResults.tracks.map(x=>x.id), i)" style="cursor:pointer"><i class="bi bi-play-fill"></i></span></div>
                <div class="tt-main">
                  <img class="mini-cover" :src="trackCover(t)" loading="lazy" alt="">
                  <div style="min-width:0"><div class="tt-title">{{ t.title }}</div><div class="tt-artist">{{ t.artist }}</div></div>
                </div>
                <div class="tt-album">{{ t.album }}</div>
                <button class="row-like" :class="{on: isLiked(t.id)}" :title="isLiked(t.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'" @click="toggleLike(t.id)"><i class="bi" :class="isLiked(t.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i></button>
                <div class="tt-dur">{{ fmt(t.duration) }}</div>
                <button class="row-menu" title="Add to playlist" @click="openAdd(t.id)"><i class="bi bi-plus-lg"></i></button>
              </div>
            </div>
          </template>
          <div v-if="!searchResults.artists.length && !searchResults.albums.length && !searchResults.tracks.length" class="empty">
            <div class="big"><i class="bi bi-emoji-frown"></i></div><h3>No results for “{{ query }}”</h3>
          </div>
        </template>
      </template>

      <!-- Settings -->
      <template v-else-if="view==='settings'">
        <h1 class="page-title">Settings</h1>
        <div class="settings-block">
          <h3 style="margin:0 0 12px">Music folders</h3>
          <div v-if="!libraries.length" style="color:var(--muted);margin-bottom:14px">No folders added yet.</div>
          <div v-for="dir in libraries" :key="dir" class="lib-row">
            <span><i class="bi bi-folder"></i></span><span class="path">{{ dir }}</span>
            <button title="Remove" @click="removeLibrary(dir)"><i class="bi bi-trash"></i></button>
          </div>
          <div class="add-lib">
            <input v-model="libInput" placeholder="/path/to/your/music" @keyup.enter="addLibrary">
            <button class="btn-ghost" @click="openBrowse">Browse…</button>
            <button class="btn-primary" style="width:auto;padding:11px 20px" :disabled="libBusy" @click="addLibrary">Add</button>
          </div>
          <p style="color:var(--muted);font-size:13px;margin-top:18px">
            Supported: MP3, M4A/AAC, FLAC, OGG, Opus, WAV. Album art & tags are read automatically.
          </p>
        </div>
      </template>
    </div>
  </main>

  <!-- Right panel: Now Playing / Queue -->
  <aside v-if="rightPanel" class="right-panel">
    <div class="rp-head">
      <div class="rp-title">{{ rightPanel==='queue' ? 'Queue' : (currentTrack ? currentTrack.album : 'Now playing') }}</div>
      <button class="rp-close" title="Close" @click="rightPanel=null"><i class="bi bi-x-lg"></i></button>
    </div>

    <template v-if="rightPanel==='now'">
      <template v-if="currentTrack">
        <img class="rp-cover" :src="trackCover(currentTrack)" alt="">
        <div class="rp-song">
          <div style="min-width:0">
            <div class="rp-name">{{ currentTrack.title }}</div>
            <div class="rp-artist" @click="openArtist(currentTrack.albumArtist)" style="cursor:pointer">{{ currentTrack.artist }}</div>
          </div>
          <button class="like-btn" :class="{liked: isLiked(currentTrack.id)}"
                  :title="isLiked(currentTrack.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'"
                  @click="toggleLike(currentTrack.id)">
            <i class="bi" :class="isLiked(currentTrack.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i>
          </button>
        </div>
        <div v-if="queue[qIndex+1]" class="rp-next">
          <div class="rp-next-head">Next in queue <button @click="rightPanel='queue'">Open queue</button></div>
          <div class="q-item" style="cursor:pointer" @dblclick="jumpTo(qIndex+1)">
            <img :src="trackCover(queue[qIndex+1])" alt="">
            <div class="qt">
              <div class="tt-title">{{ queue[qIndex+1].title }}</div>
              <div class="tt-artist">{{ queue[qIndex+1].artist }}</div>
            </div>
          </div>
        </div>
      </template>
      <div v-else class="rp-empty">Nothing playing.</div>
    </template>

    <template v-else>
      <div v-if="!queue.length" class="rp-empty">Nothing queued.</div>
      <div v-for="(t, i) in queue" :key="t.id + '-' + i" class="q-item"
           :class="{playing: i===qIndex}" @dblclick="jumpTo(i)" style="cursor:pointer">
        <img :src="trackCover(t)" alt="">
        <div class="qt">
          <div class="tt-title">{{ t.title }}</div>
          <div class="tt-artist">{{ t.artist }}</div>
        </div>
      </div>
    </template>
  </aside>
  </div><!-- /.body -->

  <!-- Player bar -->
  <footer class="player">
    <div class="np">
      <template v-if="currentTrack">
        <img :src="trackCover(currentTrack)" alt="">
        <div style="min-width:0">
          <div class="np-title">{{ currentTrack.title }}</div>
          <div class="np-artist" @click="openAlbum(currentTrack.albumId)" style="cursor:pointer">{{ currentTrack.artist }}</div>
        </div>
        <button class="like-btn" :class="{liked: isLiked(currentTrack.id)}"
                :title="isLiked(currentTrack.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'"
                @click="toggleLike(currentTrack.id)">
          <i class="bi" :class="isLiked(currentTrack.id) ? 'bi-check-circle-fill' : 'bi-plus-circle'"></i>
        </button>
      </template>
      <div v-else style="color:var(--muted);font-size:13px">Nothing playing</div>
    </div>

    <div class="player-center">
      <div class="controls">
        <button :class="{active: shuffle}" title="Shuffle" @click="toggleShuffle"><i class="bi bi-shuffle"></i></button>
        <button title="Previous" @click="prev"><i class="bi bi-skip-start-fill"></i></button>
        <button class="btn-pp" :title="playing ? 'Pause' : 'Play'" @click="togglePlay"><i class="bi" :class="playing ? 'bi-pause-fill' : 'bi-play-fill'"></i></button>
        <button title="Next" @click="next(false)"><i class="bi bi-skip-end-fill"></i></button>
        <button :class="{active: repeat!=='off'}" :title="'Repeat: ' + repeat" @click="cycleRepeat"><i class="bi" :class="repeat==='one' ? 'bi-repeat-1' : 'bi-repeat'"></i></button>
      </div>
      <div class="seek">
        <span class="t">{{ fmt(currentTime) }}</span>
        <div class="bar" @click="seek">
          <div class="fill" :style="{width: progressPct + '%'}"></div>
          <div class="knob" :style="{left: progressPct + '%'}"></div>
        </div>
        <span class="t">{{ fmt(duration) }}</span>
      </div>
    </div>

    <div class="player-right">
      <button class="pr-btn" :class="{active: rightPanel==='now'}" title="Now playing view" @click="toggleRight('now')"><i class="bi bi-play-btn"></i></button>
      <button class="pr-btn" :class="{active: rightPanel==='queue'}" title="Queue" @click="toggleRight('queue')"><i class="bi bi-list-ul"></i></button>
      <div class="vol">
        <span><i class="bi bi-volume-up-fill"></i></span>
        <div class="bar" @click="setVolume">
          <div class="fill" :style="{width: (volume*100) + '%'}"></div>
          <div class="knob" :style="{left: (volume*100) + '%'}"></div>
        </div>
      </div>
      <button class="pr-btn" title="Full screen" @click="toggleFullscreen"><i class="bi bi-arrows-fullscreen"></i></button>
    </div>
  </footer>

  <!-- Modals -->
  <div v-if="plModal" class="modal-back" @click.self="plModal=false">
    <div class="modal">
      <h3>New playlist</h3>
      <input v-model="plName" placeholder="Playlist name" @keyup.enter="createPlaylist" autofocus>
      <div class="modal-actions">
        <button class="btn-ghost" @click="plModal=false">Cancel</button>
        <button class="btn-primary" style="width:auto;padding:11px 20px" @click="createPlaylist">Create</button>
      </div>
    </div>
  </div>

  <div v-if="renameModal" class="modal-back" @click.self="renameModal=false">
    <div class="modal">
      <h3>Rename playlist</h3>
      <input v-model="renameVal" @keyup.enter="doRename" autofocus>
      <div class="modal-actions">
        <button class="btn-ghost" @click="renameModal=false">Cancel</button>
        <button class="btn-primary" style="width:auto;padding:11px 20px" @click="doRename">Save</button>
      </div>
    </div>
  </div>

  <div v-if="addModal" class="modal-back" @click.self="addModal=false">
    <div class="modal">
      <h3>Add to playlist</h3>
      <div v-if="!playlists.length" style="color:var(--muted);margin-bottom:14px">No playlists yet — create one first.</div>
      <div v-for="p in playlists" :key="p.id" class="pl-pick" style="cursor:pointer" @click="addToPlaylist(p.id)">
        <i class="bi bi-music-note-list"></i> {{ p.name }} <span style="color:var(--muted);font-size:12px">· {{ p.trackIds.length }} songs</span>
      </div>
      <div class="modal-actions" style="margin-top:14px">
        <button class="btn-ghost" @click="addModal=false; plModal=true"><i class="bi bi-plus-lg"></i> New playlist</button>
        <button class="btn-ghost" @click="addModal=false">Close</button>
      </div>
    </div>
  </div>

  <div v-if="fsModal" class="modal-back" @click.self="fsModal=false">
    <div class="modal">
      <h3>Pick a folder</h3>
      <div class="fs-cur">{{ fsCur }}</div>
      <div class="fs-list">
        <div class="fs-row" style="cursor:pointer" @click="browseTo(fsParent)"><i class="bi bi-folder"></i> ..</div>
        <div v-for="d in fsDirs" :key="d.path" class="fs-row" style="cursor:pointer" @click="browseTo(d.path)"><i class="bi bi-folder"></i> {{ d.name }}</div>
        <div v-if="!fsDirs.length" class="fs-row" style="color:var(--muted)">No subfolders</div>
      </div>
      <div class="modal-actions">
        <button class="btn-ghost" @click="fsModal=false">Cancel</button>
        <button class="btn-primary" style="width:auto;padding:11px 20px" @click="pickCurrent">Use this folder</button>
      </div>
    </div>
  </div>

  <!-- Toasts -->
  <div class="toasts">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="{err: t.err}">{{ t.msg }}</div>
  </div>
</div>
`,
});

app.use(createPinia());
app.mount('#app');
