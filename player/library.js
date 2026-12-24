/* Velo — Home and Video library
   The landing page of the big player. It keeps a library of local videos
   (file and folder handles in IndexedDB), draws 16:9 thumbnail cards, and
   hands a video to app.js when one is picked. Files never leave this PC. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);

  const VIDEO_RE = /\.(mp4|m4v|webm|mov|ogv|ogg|mkv|avi|wmv|flv|3gp|m2ts)$/i;
  const VIDEO_TYPES = [{
    description: 'Videos',
    accept: {
      'video/*': ['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.ogg', '.mkv', '.avi', '.wmv', '.flv', '.3gp', '.m2ts'],
    },
  }];
  const MAX_SCAN_VIDEOS = 500;
  const MAX_SCAN_DEPTH = 8;
  const DB_NAME = 'velo-library';
  const DB_VERSION = 2;

  const ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2c0-.9 1-1.5 1.8-1l9.1 6a1.2 1.2 0 0 1 0 2l-9.1 6c-.8.5-1.8-.1-1.8-1V5.2z"/></svg>',
    film: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9.6 9.2l4.9 2.8-4.9 2.8V9.2z" fill="currentColor"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.6A2.1 2.1 0 0 1 5.6 5.5h3.3l1.9 2.1h7.6a2.1 2.1 0 0 1 2.1 2.1v6.8a2.1 2.1 0 0 1-2.1 2.1H5.6a2.1 2.1 0 0 1-2.1-2.1V7.6z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>',
    chevron: '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    empty: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.8" y="4.6" width="18.4" height="14.8" rx="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m10 9 5.2 3-5.2 3V9z" fill="currentColor"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    upload: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V6M8 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 15.5v2A2.5 2.5 0 0 0 7 20h10a2.5 2.5 0 0 0 2.5-2.5v-2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  const ui = { onOpen: null, toast: () => {} };
  let db = null;

  const state = {
    ready: false,
    folders: [],
    videos: [],
    dismissed: new Set(),    // ids removed from a folder that the folder has not brought back
    sessionFiles: new Map(), // id -> File for picks that have no persistable handle
    view: 'home',            // 'home' | 'videos' | 'folders' | 'playlists'
    libraryTab: 'videos',    // 'videos' | 'folders' — kept for backwards compat within Videos view
    folderFilter: 'all',
    folderPath: '',          // sub-folder inside folderFilter, e.g. 'PHONK/2024'
    collapsed: new Set(),    // root folders folded in Video folders view
    query: '',
    sort: 'recent',          // 'recent' | 'modified' | 'name' | 'duration'
    scanning: new Map(),     // token -> status label
    picking: false,
    dragDepth: 0,
  };

  let renderQueued = false;
  let statusQueued = false;

  // ---- small helpers -------------------------------------------------------

  function uid() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  }

  function isVideoName(name) {
    return VIDEO_RE.test(String(name || ''));
  }

  function isVideoFile(file) {
    if (!file) return false;
    if (file.type && file.type.toLowerCase().startsWith('video/')) return true;
    return isVideoName(file.name);
  }

  function plural(n, word) {
    return `${n} ${n === 1 ? word : word + 's'}`;
  }

  function fmtTime(value) {
    if (!Number.isFinite(value) || value < 0) value = 0;
    const total = Math.floor(value + 1e-6);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  function formatDate(stamp) {
    const t = Number(stamp) || 0;
    if (!t) return '';
    try {
      return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric' });
    } catch (err) {
      return '';
    }
  }

  function normalizeRel(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function dirOfRel(relPath) {
    const rel = normalizeRel(relPath);
    const i = rel.lastIndexOf('/');
    return i >= 0 ? rel.slice(0, i) : '';
  }

  function compareNames(a, b) {
    return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
  }

  function fmtTotal(seconds) {
    if (!Number.isFinite(seconds) || seconds < 60) return `${Math.round(seconds || 0)} sec`;
    const mins = Math.round(seconds / 60);
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }

  function stripExt(name) {
    return String(name || '').replace(/\.[^.]+$/, '') || String(name || '');
  }

  function h(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function icon(html) {
    const span = document.createElement('span');
    span.className = 'ico';
    span.innerHTML = html;
    return span.firstElementChild;
  }

  function toast(text, ms) {
    try { ui.toast(text, ms); } catch (err) { /* ignore */ }
  }

  // ---- IndexedDB persistence ----------------------------------------------

  function openDb() {
    return new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (err) { return resolve(null); }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('folders')) d.createObjectStore('folders', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('videos')) d.createObjectStore('videos', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('dismissed')) d.createObjectStore('dismissed', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }

  function idbGetAll(store) {
    return new Promise((resolve) => {
      if (!db) return resolve([]);
      try {
        const req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch (err) { resolve([]); }
    });
  }

  function idbPut(store, value) {
    return new Promise((resolve) => {
      if (!db) return resolve(false);
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (err) { resolve(false); }
    });
  }

  function idbDelete(store, key) {
    return new Promise((resolve) => {
      if (!db) return resolve(false);
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (err) { resolve(false); }
    });
  }

  function videoRecord(v) {
    return {
      id: v.id,
      name: v.name,
      handle: v.handle || null,
      source: v.source,
      folderId: v.folderId || null,
      folderName: v.folderName || '',
      relPath: v.relPath || '',
      size: v.size || 0,
      mtime: v.mtime || 0,
      mime: v.mime || '',
      duration: v.duration || 0,
      width: v.width || 0,
      height: v.height || 0,
      thumb: v.thumb || '',
      addedAt: v.addedAt || Date.now(),
      lastPlayed: v.lastPlayed || 0,
      info: !!v.info,
    };
  }

  function saveVideo(v) {
    if (!v || v.source === 'session' || !v.handle) return Promise.resolve(false);
    return idbPut('videos', videoRecord(v));
  }

  function saveFolder(f) {
    if (!f || !f.handle) return Promise.resolve(false);
    return idbPut('folders', {
      id: f.id,
      name: f.name,
      handle: f.handle,
      addedAt: f.addedAt || Date.now(),
      dirs: Array.isArray(f.dirs) ? f.dirs : [],
    });
  }

  // ---- thumbnails and video info ------------------------------------------

  function drawThumb(v) {
    try {
      const w = 400, hgt = 225;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = hgt;
      const ctx = c.getContext('2d');
      if (!ctx) return '';
      const vw = v.videoWidth, vh = v.videoHeight;
      if (!vw || !vh) return '';
      ctx.fillStyle = '#0b0d13';
      ctx.fillRect(0, 0, w, hgt);
      const s = Math.max(w / vw, hgt / vh);
      const dw = vw * s, dh = vh * s;
      ctx.drawImage(v, (w - dw) / 2, (hgt - dh) / 2, dw, dh);
      return c.toDataURL('image/jpeg', 0.72);
    } catch (err) {
      return '';
    }
  }

  function inspectVideo(file) {
    return new Promise((resolve) => {
      const out = { duration: 0, width: 0, height: 0, thumb: '' };
      let url = '';
      try { url = URL.createObjectURL(file); } catch (err) { return resolve(out); }
      const v = document.createElement('video');
      let done = false;
      let seekTried = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { v.removeAttribute('src'); v.load(); } catch (err) { /* ignore */ }
        try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
        resolve(out);
      };
      const timer = setTimeout(finish, 7000);
      v.preload = 'auto';
      v.muted = true;
      v.playsInline = true;
      v.addEventListener('loadedmetadata', () => {
        out.duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
        out.width = v.videoWidth || 0;
        out.height = v.videoHeight || 0;
        if (!out.width || !out.height) finish();
      });
      v.addEventListener('loadeddata', () => {
        if (done || seekTried) return;
        if (!out.width || !out.height) return finish();
        const target = out.duration > 0 ? Math.min(out.duration * 0.1, 1.5) : 0.2;
        if (target > 0.05) {
          try { v.currentTime = target; } catch (err) { seekTried = true; out.thumb = drawThumb(v); finish(); }
        } else {
          seekTried = true;
          out.thumb = drawThumb(v);
          finish();
        }
      });
      v.addEventListener('seeked', () => {
        if (done || seekTried) return;
        seekTried = true;
        out.thumb = drawThumb(v);
        finish();
      });
      v.addEventListener('error', finish);
      v.src = url;
    });
  }

  async function runPool(items, limit, worker) {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        try { await worker(items[i], i); } catch (err) { /* keep going */ }
      }
    });
    await Promise.all(workers);
  }

  const inspecting = new Set();

  function queueMetadata(items, label) {
    const queue = (items || []).filter((v) => v && !inspecting.has(v.id));
    if (!queue.length) return Promise.resolve();
    queue.forEach((v) => { inspecting.add(v.id); v._pending = true; });
    const token = 'meta-' + uid();
    state.scanning.set(token, label || `Preparing ${plural(queue.length, 'video')}…`);
    queueRender();
    return runPool(queue, 2, async (v) => {
      try {
        const file = v.handle ? await v.handle.getFile() : state.sessionFiles.get(v.id);
        if (!file) throw new Error('file is gone');
        v.size = file.size || 0;
        v.mtime = file.lastModified || v.mtime || 0;
        v.mime = file.type || '';
        const meta = await inspectVideo(file);
        v.duration = meta.duration || 0;
        v.width = meta.width || 0;
        v.height = meta.height || 0;
        if (meta.thumb) v.thumb = meta.thumb;
      } catch (err) {
        console.warn('[Velo] video info failed:', v.name, err);
      }
      inspecting.delete(v.id);
      v.info = true;
      v._pending = false;
      if (state.videos.includes(v)) {
        await saveVideo(v);
        queueRender();
      }
    }).finally(() => {
      state.scanning.delete(token);
      queueRender();
    });
  }

  async function queueMtimes(items) {
    const queue = (items || []).filter((v) => v && v.handle && !v.mtime);
    if (!queue.length) return;
    let changed = false;
    await runPool(queue, 4, async (v) => {
      try {
        const file = await v.handle.getFile();
        if (!file) return;
        let dirty = false;
        if (file.lastModified && !v.mtime) {
          v.mtime = file.lastModified;
          dirty = true;
        }
        if (!v.size && file.size) {
          v.size = file.size;
          dirty = true;
        }
        if (dirty) {
          changed = true;
          await saveVideo(v);
        }
      } catch (err) { /* permission or file went away */ }
    });
    if (changed) queueRender();
  }

  // ---- folder scanning -----------------------------------------------------

  async function queryReadPermission(handle, request) {
    if (!handle) return 'denied';
    try {
      if (typeof handle.queryPermission === 'function') {
        let perm = await handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted' && request && typeof handle.requestPermission === 'function') {
          perm = await handle.requestPermission({ mode: 'read' });
        }
        return perm;
      }
      return 'granted';
    } catch (err) {
      return 'denied';
    }
  }

  async function sameHandle(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try { return typeof a.isSameEntry === 'function' ? await a.isSameEntry(b) : false; }
    catch (err) { return false; }
  }

  async function walkFolder(dir, prefix, depth, found, dirs, flags) {
    if (depth > MAX_SCAN_DEPTH) { flags.truncated = true; return; }
    let it;
    try { it = dir.values(); } catch (err) { flags.errors = true; return; }
    try {
      for await (const entry of it) {
        const name = entry.name || '';
        if (!name) continue;
        if (entry.kind === 'directory') {
          if (name.startsWith('.') || name.startsWith('$') || name === 'System Volume Information') continue;
          const rel = prefix ? `${prefix}/${name}` : name;
          if (dirs) dirs.push(rel);
          await walkFolder(entry, rel, depth + 1, found, dirs, flags);
        } else if (entry.kind === 'file' && !name.startsWith('.') && isVideoName(name)) {
          if (found.length >= MAX_SCAN_VIDEOS) { flags.truncated = true; continue; }
          found.push({ relPath: prefix ? `${prefix}/${name}` : name, name, handle: entry });
        }
      }
    } catch (err) {
      flags.errors = true;
    }
  }

  async function scanFolder(folder, { request = false, refresh = false } = {}) {
    if (!folder || !folder.handle) return { added: 0, removed: 0, error: true };
    if (folder._scanning) return { added: 0, removed: 0, busy: true };
    folder._scanning = true;
    const token = 'scan-' + folder.id;
    state.scanning.set(token, `Scanning “${folder.name}”…`);
    queueRender();

    let added = 0;
    let removed = 0;
    let truncated = false;
    try {
      const perm = await queryReadPermission(folder.handle, request);
      if (folder._removed) return { added: 0, removed: 0, error: false };
      if (perm !== 'granted') {
        folder.needsPermission = true;
        return { added: 0, removed: 0, error: true, denied: true };
      }
      folder.needsPermission = false;

      const found = [];
      const foundDirs = [];
      const flags = { truncated: false, errors: false };
      await walkFolder(folder.handle, '', 0, found, foundDirs, flags);
      truncated = flags.truncated;
      if (folder._removed || !state.folders.includes(folder)) return { added: 0, removed: 0, error: false };
      const complete = !truncated && !flags.errors;
      folder.dirs = complete
        ? foundDirs
        : Array.from(new Set([...(folder.dirs || []), ...foundDirs]));

      const previous = state.videos.filter((v) => v.folderId === folder.id && v.source === 'folder');
      const existingByRel = new Map(previous.map((v) => [v.relPath, v]));
      const seen = new Set();
      const created = [];
      for (const item of found) {
        const id = `d-${folder.id}-${item.relPath}`;
        if (state.dismissed.has(id)) continue;
        let rec = existingByRel.get(item.relPath) || state.videos.find((v) => v.id === id);
        if (rec) {
          rec.handle = item.handle;
          rec.name = item.name;
          rec.folderName = folder.name;
          rec.folderId = folder.id;
          rec.source = 'folder';
          rec.relPath = item.relPath;
          seen.add(rec.id);
          if (rec.info === undefined) rec.info = !!(rec.duration || rec.thumb);
        } else {
          rec = {
            id,
            name: item.name,
            handle: item.handle,
            source: 'folder',
            folderId: folder.id,
            folderName: folder.name,
            relPath: item.relPath,
            size: 0,
            mtime: 0,
            mime: '',
            duration: 0,
            width: 0,
            height: 0,
            thumb: '',
            addedAt: Date.now(),
            lastPlayed: 0,
            info: false,
            _pending: true,
          };
          state.videos.push(rec);
          existingByRel.set(item.relPath, rec);
          seen.add(rec.id);
          created.push(rec);
        }
      }

      if (complete) {
        const gone = previous.filter((v) => !seen.has(v.id));
        if (gone.length) {
          const goneSet = new Set(gone.map((v) => v.id));
          state.videos = state.videos.filter((v) => !goneSet.has(v.id));
          removed = gone.length;
          await Promise.all(gone.map((v) => idbDelete('videos', v.id)));
        }
      }

      added = created.length;
      await Promise.all([...created.map((v) => saveVideo(v)), saveFolder(folder)]);
      folder.lastScan = Date.now();
      if (created.length) {
        queueMetadata(created, `Preparing ${plural(created.length, 'video')} from “${folder.name}”…`);
      }
      if (truncated && !refresh) toast(`Showing the first ${MAX_SCAN_VIDEOS} videos in “${folder.name}”`, 3200);
      return { added, removed, error: false, truncated, refresh };
    } catch (err) {
      console.warn('[Velo] folder scan failed:', folder.name, err);
      return { added, removed, error: true };
    } finally {
      state.scanning.delete(token);
      folder._scanning = false;
      queueRender();
    }
  }

  async function refreshFolders() {
    for (const folder of [...state.folders]) {
      if (!folder.handle) continue;
      const perm = await queryReadPermission(folder.handle, false);
      if (perm === 'granted') {
        folder.needsPermission = false;
        await scanFolder(folder, { request: false, refresh: true });
      } else {
        folder.needsPermission = true;
        queueRender();
      }
    }
  }

  // ---- adding files and folders -------------------------------------------

  async function addFileHandles(handles) {
    const list = Array.from(handles || []);
    const entries = [];
    const created = [];
    let skipped = 0;
    for (const handle of list) {
      if (!handle || handle.kind !== 'file' || !isVideoName(handle.name)) { skipped++; continue; }
      let dup = null;
      for (const v of state.videos) {
        if (v.source === 'file' && v.handle && await sameHandle(v.handle, handle)) { dup = v; break; }
      }
      if (!dup) {
        for (const c of created) {
          if (await sameHandle(c.handle, handle)) { dup = c; break; }
        }
      }
      if (dup) { entries.push(dup); continue; }
      const v = {
        id: 'v-' + uid(),
        name: handle.name,
        handle,
        source: 'file',
        folderId: null,
        folderName: '',
        relPath: '',
        size: 0,
        mtime: 0,
        mime: '',
        duration: 0,
        width: 0,
        height: 0,
        thumb: '',
        addedAt: Date.now(),
        lastPlayed: 0,
        info: false,
        _pending: true,
      };
      state.videos.push(v);
      created.push(v);
      entries.push(v);
    }
    if (created.length) {
      await Promise.all(created.map((v) => saveVideo(v)));
      queueMetadata(created, '');
    }
    if (created.length || skipped) queueRender();
    return { entries, added: created.length, skipped, duplicates: entries.length - created.length };
  }

  async function addSessionFiles(files, folder = null) {
    const entries = [];
    const created = [];
    let skipped = 0;
    for (const file of files || []) {
      if (!isVideoFile(file)) { skipped++; continue; }
      const id = 's-' + uid();
      state.sessionFiles.set(id, file);
      const webkitRel = String(file.webkitRelativePath || '');
      const slash = webkitRel.indexOf('/');
      const rel = folder ? (slash >= 0 ? webkitRel.slice(slash + 1) : (file.name || '')) : '';
      const v = {
        id,
        name: file.name || 'Video',
        handle: null,
        source: 'session',
        folderId: folder ? folder.id : null,
        folderName: folder ? folder.name : '',
        relPath: rel,
        size: file.size || 0,
        mtime: file.lastModified || 0,
        mime: file.type || '',
        duration: 0,
        width: 0,
        height: 0,
        thumb: '',
        addedAt: Date.now(),
        lastPlayed: 0,
        info: false,
        _pending: true,
      };
      state.videos.push(v);
      entries.push(v);
      created.push(v);
    }
    if (created.length) queueMetadata(created, '');
    if (created.length || skipped) queueRender();
    return { entries, added: created.length, skipped, duplicates: 0 };
  }

  async function addFolderHandle(handle) {
    if (!handle || handle.kind !== 'directory') return null;
    let dup = null;
    for (const f of state.folders) {
      if (f.handle && await sameHandle(f.handle, handle)) { dup = f; break; }
    }
    if (dup) {
      toast(`“${dup.name}” is already in your library`);
      if (!dup._scanning) scanFolder(dup, { request: true, refresh: true });
      return dup;
    }
    const folder = {
      id: 'dir-' + uid(),
      name: handle.name || 'Folder',
      handle,
      addedAt: Date.now(),
      dirs: [],
    };
    state.folders.push(folder);
    await saveFolder(folder);
    queueRender();
    const res = await scanFolder(folder, { request: true });
    if (res.denied) toast(`Couldn’t read “${folder.name}”`);
    else if (res.added > 0) toast(`Added ${plural(res.added, 'video')} from “${folder.name}”`);
    else toast(`No videos found in “${folder.name}” yet`, 2200);
    return folder;
  }

  // ---- drag & drop ---------------------------------------------------------

  function collectDrop(dt) {
    const handlePromises = [];
    const files = [];
    const items = dt && dt.items ? Array.from(dt.items) : [];
    for (const item of items) {
      if (!item || item.kind !== 'file') continue;
      const plain = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (typeof item.getFileSystemHandle === 'function') {
        try {
          const promise = item.getFileSystemHandle();
          if (promise && typeof promise.then === 'function') {
            handlePromises.push(promise.then((handle) => ({ handle })).catch(() => (plain ? { file: plain } : null)));
            continue;
          }
        } catch (err) { /* fall through to a plain File */ }
      }
      if (plain) files.push(plain);
    }
    if (!items.length && dt && dt.files) files.push(...Array.from(dt.files));
    return { handlePromises, files };
  }

  async function adoptCollected(collected) {
    const entries = [];
    let added = 0, skipped = 0, folders = 0;
    const resolved = await Promise.all(collected.handlePromises || []);
    for (const item of resolved) {
      if (!item) continue;
      if (item.file) {
        const res = await addSessionFiles([item.file]);
        entries.push(...res.entries);
        added += res.added;
        skipped += res.skipped;
        continue;
      }
      if (!item.handle) continue;
      const handle = item.handle;
      if (handle.kind === 'directory') {
        const seen = new Set(state.videos.map((v) => v.id));
        const folder = await addFolderHandle(handle);
        if (folder) {
          folders++;
          const fresh = state.videos.filter((v) => v.folderId === folder.id && !seen.has(v.id));
          const inFolder = state.videos.filter((v) => v.folderId === folder.id);
          entries.push(...(fresh.length ? fresh : inFolder.slice(0, 1)));
          added += fresh.length;
        }
      } else if (handle.kind === 'file') {
        const res = await addFileHandles([handle]);
        entries.push(...res.entries);
        added += res.added;
        skipped += res.skipped;
      }
    }
    if (collected.files && collected.files.length) {
      const res = await addSessionFiles(collected.files);
      entries.push(...res.entries);
      added += res.added;
      skipped += res.skipped;
    }
    return { entries, added, skipped, folders };
  }

  async function handleHomeDrop(collected) {
    const res = await adoptCollected(collected);
    if (res.entries.length) {
      await playItem(res.entries[0]);
    } else if (res.skipped) {
      toast('Those files are not videos');
    } else if (!res.folders) {
      toast('That file is not a video');
    }
    return res;
  }

  async function handlePlayerDrop(dt) {
    const collected = collectDrop(dt);
    const res = await adoptCollected(collected);
    if (res.entries.length) {
      await playItem(res.entries[0]);
    } else if (res.folders === 0) {
      toast(res.skipped ? 'Those files are not videos' : 'That file is not a video');
    }
    return res;
  }

  // ---- file / folder pickers ----------------------------------------------

  function pickFilesFallback({ playFirst = false } = {}) {
    return new Promise((resolve) => {
      const input = $('#libraryFileInput');
      if (!input) return resolve();
      input.value = '';
      let settled = false;
      const onChange = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const files = Array.from(input.files || []);
        if (!files.length) return resolve();
        (async () => {
          const res = await addSessionFiles(files);
          if (playFirst && res.entries.length) await playItem(res.entries[0]);
          else if (!playFirst && res.entries.length && res.added > 0) toast(`Added ${plural(res.added, 'video')} to your library`);
          else if (!playFirst && res.skipped) toast('Those files are not videos');
          resolve(res);
        })();
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const cleanup = () => {
        input.removeEventListener('change', onChange);
        input.removeEventListener('cancel', onCancel);
      };
      input.addEventListener('change', onChange);
      input.addEventListener('cancel', onCancel);
      input.click();
    });
  }

  async function pickFiles({ playFirst = false } = {}) {
    if (state.picking) return;
    if (typeof window.showOpenFilePicker !== 'function') {
      return pickFilesFallback({ playFirst });
    }
    state.picking = true;
    try {
      let handles;
      try {
        handles = await window.showOpenFilePicker({
          id: 'velo-add-videos',
          multiple: true,
          types: VIDEO_TYPES,
          excludeAcceptAllOption: false,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (err && (err.name === 'SecurityError' || err.name === 'NotAllowedError' || err instanceof TypeError)) {
          state.picking = false;
          return await pickFilesFallback({ playFirst });
        }
        throw err;
      }
      const res = await addFileHandles(handles);
      if (playFirst && res.entries.length) {
        await playItem(res.entries[0]);
      } else if (!playFirst) {
        if (res.added > 0) {
          const extra = res.skipped ? ` · skipped ${res.skipped} non-video${res.skipped === 1 ? '' : 's'}` : '';
          toast(`Added ${plural(res.added, 'video')} to your library${extra}`);
        } else if (res.entries.length) {
          toast('Already in your library');
        } else if (res.skipped) {
          toast('Those files are not videos');
        }
      }
      return res;
    } catch (err) {
      console.warn('[Velo] add videos failed:', err);
      toast('Couldn’t add those videos');
    } finally {
      state.picking = false;
    }
  }

  function pickFolderFallback() {
    return new Promise((resolve) => {
      const input = $('#libraryFolderInput');
      if (!input) return resolve();
      input.value = '';
      let settled = false;
      const onChange = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const files = Array.from(input.files || []);
        if (!files.length) return resolve();
        (async () => {
          const first = files[0];
          const rel = first.webkitRelativePath || first.name || '';
          const folderName = rel.includes('/') ? rel.split('/')[0] : 'Folder';
          const folder = { id: 'dir-' + uid(), name: folderName, handle: null, addedAt: Date.now(), dirs: [] };
          state.folders.push(folder);
          const res = await addSessionFiles(files.filter(isVideoFile), folder);
          if (res.added > 0) toast(`Added ${plural(res.added, 'video')} from “${folderName}”`);
          else toast(`No videos found in “${folderName}” yet`, 2200);
          queueRender();
          if (res.entries && res.entries.length) await playItem(res.entries[0]);
          resolve(folder);
        })();
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const cleanup = () => {
        input.removeEventListener('change', onChange);
        input.removeEventListener('cancel', onCancel);
      };
      input.addEventListener('change', onChange);
      input.addEventListener('cancel', onCancel);
      input.click();
    });
  }

  async function pickFolder() {
    if (state.picking) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      return pickFolderFallback();
    }
    state.picking = true;
    try {
      let handle;
      try {
        handle = await window.showDirectoryPicker({ id: 'velo-add-folder', mode: 'read' });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (err && (err.name === 'SecurityError' || err.name === 'NotAllowedError' || err instanceof TypeError)) {
          state.picking = false;
          return await pickFolderFallback();
        }
        throw err;
      }
      const folder = await addFolderHandle(handle);
      if (folder) {
        const first = state.videos.find((v) => v.folderId === folder.id);
        if (first) await playItem(first);
      }
    } catch (err) {
      console.warn('[Velo] add folder failed:', err);
      toast('Couldn’t add that folder');
    } finally {
      state.picking = false;
    }
  }

  // ---- removing and playing -------------------------------------------------

  async function removeVideo(item) {
    if (!item) return;
    state.videos = state.videos.filter((v) => v.id !== item.id);
    if (state.sessionFiles.has(item.id)) state.sessionFiles.delete(item.id);
    else await idbDelete('videos', item.id);
    if (item.source === 'folder') {
      state.dismissed.add(item.id);
      await idbPut('dismissed', { id: item.id, at: Date.now() });
    }
    queueRender();
    toast(`Removed “${stripExt(item.name)}” from your library`, 2200);
  }

  async function removeFolder(folder) {
    if (!folder) return;
    folder._removed = true;
    state.folders = state.folders.filter((f) => f.id !== folder.id);
    const gone = state.videos.filter((v) => v.folderId === folder.id);
    const goneSet = new Set(gone.map((v) => v.id));
    state.videos = state.videos.filter((v) => !goneSet.has(v.id));
    for (const v of gone) {
      if (state.sessionFiles.has(v.id)) state.sessionFiles.delete(v.id);
    }
    if (state.folderFilter === folder.id) {
      state.folderFilter = 'all';
      state.folderPath = '';
    }
    await Promise.all([
      idbDelete('folders', folder.id),
      ...gone.filter((v) => v.source !== 'session').map((v) => idbDelete('videos', v.id)),
      ...gone.map((v) => { state.dismissed.delete(v.id); return idbDelete('dismissed', v.id); }),
    ]);
    const prefix = `d-${folder.id}-`;
    for (const id of [...state.dismissed]) {
      if (!id.startsWith(prefix)) continue;
      state.dismissed.delete(id);
      await idbDelete('dismissed', id);
    }
    queueRender();
    toast(`Removed “${folder.name}” from your library`);
  }

  async function playItem(item) {
    if (!item) return;
    let file = null;
    try {
      if (state.sessionFiles.has(item.id)) {
        file = state.sessionFiles.get(item.id);
      } else if (item.handle) {
        let perm = await queryReadPermission(item.handle, true);
        if (perm === 'granted') {
          file = await item.handle.getFile();
        } else if (item.folderId) {
          const folder = state.folders.find((f) => f.id === item.folderId);
          if (folder && folder.handle) {
            perm = await queryReadPermission(folder.handle, true);
            if (perm === 'granted') {
              folder.needsPermission = false;
              file = await item.handle.getFile();
            }
          }
        }
      }
    } catch (err) {
      console.warn('[Velo] could not read file:', item.name, err);
    }
    if (!file) {
      toast('Couldn’t open that video — try adding its folder again', 2800);
      return;
    }
    item.lastPlayed = Date.now();
    if (item.source !== 'session' && item.handle) await saveVideo(item);
    if (typeof ui.onOpen === 'function') ui.onOpen(item, file);
  }

  // ---- rendering -----------------------------------------------------------

  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  function sortedVideos(list) {
    const arr = [...list];
    if (state.sort === 'name') {
      arr.sort((a, b) => compareNames(a.name, b.name));
    } else if (state.sort === 'duration') {
      arr.sort((a, b) => (b.duration || 0) - (a.duration || 0) || compareNames(a.name, b.name));
    } else if (state.sort === 'modified') {
      arr.sort((a, b) => (b.mtime || b.addedAt || 0) - (a.mtime || a.addedAt || 0) || compareNames(a.name, b.name));
    } else {
      arr.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    }
    return arr;
  }

  function countInFolder(folderId) {
    return state.videos.reduce((n, v) => n + (v.folderId === folderId ? 1 : 0), 0);
  }

  // ---- folder tree ---------------------------------------------------------

  function makeTreeNode(path, name) {
    return {
      path,
      name,
      children: [],
      videos: [],
      totalCount: 0,
      folderCount: 0,
      mtime: 0,
    };
  }

  function buildFolderTree(folder) {
    const root = makeTreeNode('', folder.name || 'Folder');
    const nodes = new Map([['', root]]);

    function ensure(rawPath) {
      const path = normalizeRel(rawPath);
      if (!path) return root;
      let node = nodes.get(path);
      if (node) return node;
      const parts = path.split('/');
      const parent = ensure(parts.slice(0, -1).join('/'));
      node = makeTreeNode(path, parts[parts.length - 1]);
      parent.children.push(node);
      nodes.set(path, node);
      return node;
    }

    for (const raw of folder.dirs || []) {
      if (normalizeRel(raw)) ensure(raw);
    }
    for (const v of state.videos) {
      if (v.folderId !== folder.id) continue;
      let rel = normalizeRel(v.relPath);
      if (!rel) rel = v.name || '';
      ensure(dirOfRel(rel)).videos.push(v);
    }

    function sortNode(node) {
      let total = node.videos.length;
      let folders = 0;
      let mtime = 0;
      for (const v of node.videos) mtime = Math.max(mtime, v.mtime || 0);
      for (const child of node.children) {
        sortNode(child);
        total += child.totalCount;
        folders += 1 + child.folderCount;
        mtime = Math.max(mtime, child.mtime || 0);
      }
      if (state.sort === 'modified') {
        node.children.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || compareNames(a.name, b.name));
      } else {
        node.children.sort((a, b) => compareNames(a.name, b.name));
      }
      node.totalCount = total;
      node.folderCount = folders;
      node.mtime = mtime;
    }

    sortNode(root);
    return root;
  }

  function findTreeNode(root, path) {
    const norm = normalizeRel(path);
    if (!norm || !root) return root || null;
    let node = root;
    for (const part of norm.split('/')) {
      node = node.children.find((child) => child.name === part);
      if (!node) return null;
    }
    return node;
  }

  function buildAllTrees() {
    const trees = new Map();
    for (const folder of state.folders) trees.set(folder.id, buildFolderTree(folder));
    return trees;
  }

  function folderTotals(trees) {
    let subfolders = 0;
    for (const folder of state.folders) {
      const root = trees.get(folder.id);
      if (root) subfolders += root.folderCount;
    }
    return {
      roots: state.folders.length,
      subfolders,
      total: state.folders.length + subfolders,
    };
  }

  function collapseKey(scope, folderId, path) {
    return `${scope}:${folderId}:${path || ''}`;
  }

  function isCollapsed(scope, folderId, path) {
    return state.collapsed.has(collapseKey(scope, folderId, path));
  }

  function toggleCollapsed(scope, folderId, path) {
    const key = collapseKey(scope, folderId, path);
    if (state.collapsed.has(key)) state.collapsed.delete(key);
    else state.collapsed.add(key);
    queueRender();
  }

  function expandPath(scope, folderId, path) {
    const parts = normalizeRel(path).split('/').filter(Boolean);
    state.collapsed.delete(collapseKey(scope, folderId, ''));
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      state.collapsed.delete(collapseKey(scope, folderId, acc));
    }
  }

  function buildCard(item) {
    const card = h('div', 'video-card' + (item._pending ? ' is-pending' : ''));
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Play ${stripExt(item.name)}`);
    card.dataset.id = item.id;

    const thumb = h('div', 'card-thumb');
    if (item.thumb) {
      const img = new Image();
      img.src = item.thumb;
      img.alt = '';
      img.draggable = false;
      thumb.append(img);
    } else {
      const ph = h('div', 'card-placeholder');
      ph.append(icon(ICONS.film));
      thumb.append(ph);
    }

    if (item.duration > 0) {
      thumb.append(h('span', 'card-duration', fmtTime(item.duration)));
    }

    const playHint = h('span', 'card-play');
    playHint.innerHTML = ICONS.play;
    thumb.append(playHint);

    const remove = h('button', 'card-remove');
    remove.type = 'button';
    remove.title = 'Remove from library';
    remove.setAttribute('aria-label', `Remove ${item.name} from library`);
    remove.innerHTML = ICONS.close;
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      removeVideo(item);
    });
    remove.addEventListener('keydown', (e) => e.stopPropagation());
    thumb.append(remove);

    const body = h('div', 'card-body');
    card.append(thumb, body);

    const title = h('div', 'card-title', stripExt(item.name));
    title.title = stripExt(item.name);
    body.append(title);

    const metaParts = [];
    const ext = (String(item.name || '').match(/\.([^.]+)$/) || [])[1];
    if (item.folderName) metaParts.push(item.folderName);
    else metaParts.push(ext ? ext.toUpperCase() : 'Video');
    const cardDate = formatDate(item.mtime || item.addedAt);
    if (cardDate) metaParts.push(cardDate);
    const meta = h('div', 'card-meta');
    meta.title = metaParts.join(' · ');
    for (let i = 0; i < metaParts.length; i++) {
      if (i) meta.append(h('span', 'card-meta-sep', '·'));
      meta.append(document.createTextNode(metaParts[i]));
    }
    body.append(meta);

    card.addEventListener('click', () => playItem(item));
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        playItem(item);
      }
    });
    return card;
  }

  function buildHero(item) {
    const hero = h('div', 'resume-hero');
    hero.tabIndex = 0;
    hero.setAttribute('role', 'button');
    hero.setAttribute('aria-label', `Continue watching ${stripExt(item.name)}`);
    const bg = h('div', 'hero-bg');
    if (item.thumb) {
      bg.style.backgroundImage = `url("${item.thumb}")`;
    } else {
      bg.classList.add('is-empty');
    }
    hero.append(bg, h('div', 'hero-shade'));
    const body = h('div', 'hero-body');
    body.append(h('div', 'hero-title', stripExt(item.name)));
    const bits = ['Continue watching'];
    if (item.duration > 0) bits.push(fmtTime(item.duration));
    if (item.folderName) bits.push(item.folderName);
    const date = formatDate(item.mtime || item.addedAt);
    if (date) bits.push(date);
    if (bits.length) body.append(h('div', 'hero-meta', bits.join(' · ')));
    const cta = h('span', 'hero-cta');
    cta.innerHTML = ICONS.play;
    cta.append(document.createTextNode('Play'));
    body.append(cta);
    hero.append(body);
    hero.addEventListener('click', () => playItem(item));
    hero.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        playItem(item);
      }
    });
    return hero;
  }

  function buildGrid(list) {
    const grid = h('div', 'video-grid');
    for (const item of list) grid.append(buildCard(item));
    return grid;
  }

  function buildStatus() {
    if (!state.scanning.size) return null;
    const status = h('div', 'home-status');
    status.append(h('span', 'spinner'), document.createTextNode(Array.from(state.scanning.values()).join(' · ')));
    return status;
  }

  function viewHead(title, sub) {
    const head = h('div', 'view-head');
    const text = h('div', 'view-head-text');
    text.append(h('h1', 'view-title', title));
    if (sub) text.append(h('div', 'view-sub', sub));
    head.append(text);
    return head;
  }

  function sectionHead(title, sub, linkText, onLink) {
    const head = h('div', 'section-head');
    head.append(h('h2', 'section-title', title));
    if (sub) head.append(h('span', 'section-sub', sub));
    if (linkText) {
      const link = h('button', 'section-link');
      link.type = 'button';
      link.append(document.createTextNode(linkText), icon(ICONS.chevron));
      link.addEventListener('click', onLink);
      head.append(link);
    }
    return head;
  }

  function emptyState({ title, text, actions = true, compact = false, art = true, extra = null }) {
    const box = h('div', 'empty' + (compact ? ' compact' : ''));
    if (art) {
      const artEl = h('div', 'empty-art');
      artEl.append(icon(ICONS.empty));
      box.append(artEl);
    }
    box.append(h('h2', null, title));
    box.append(h('p', null, text));
    if (actions) {
      const row = h('div', 'empty-actions');
      if (extra) {
        const extraBtn = h('button', 'home-btn');
        extraBtn.type = 'button';
        extraBtn.dataset.action = extra.action;
        extraBtn.append(document.createTextNode(extra.label));
        row.append(extraBtn);
      }
      const addVideos = h('button', 'home-btn primary');
      addVideos.type = 'button';
      addVideos.dataset.action = 'add-videos';
      addVideos.append(icon(ICONS.plus), h('span', null, 'Add videos'));
      const addFolder = h('button', 'home-btn');
      addFolder.type = 'button';
      addFolder.dataset.action = 'add-folder';
      addFolder.append(icon(ICONS.folder), h('span', null, 'Add folder'));
      row.append(addVideos, addFolder);
      box.append(row);
    }
    const hint = h('div', 'empty-hint');
    hint.append(icon(ICONS.upload), h('span', null, 'or drag and drop videos and folders here'));
    box.append(hint);
    return box;
  }

  function buildFolderCard(folder, node = null) {
    const path = node ? node.path : '';
    const label = node ? node.name : folder.name;
    const count = node ? node.totalCount : countInFolder(folder.id);
    const subCount = node ? node.folderCount : 0;
    const card = h('button', 'folder-card');
    card.type = 'button';
    card.dataset.folderOpen = folder.id;
    card.dataset.openFolder = folder.id;
    card.dataset.openPath = path;
    card.title = path ? `${folder.name} / ${path}` : folder.name;
    const ic = h('span', 'folder-card-icon');
    ic.append(icon(ICONS.folder));
    const text = h('span', 'folder-card-text');
    text.append(h('span', 'folder-card-name', label));
    const metaParts = [plural(count, 'video')];
    if (subCount > 0) metaParts.push(plural(subCount, 'folder'));
    if (!path && folder.needsPermission) metaParts.push('access needed');
    text.append(h('span', 'folder-card-meta', metaParts.join(' · ')));
    card.append(ic, text, icon(ICONS.chevron));
    return card;
  }

  function buildSortSelect() {
    const select = h('select', 'sort-select');
    select.id = 'sortSelect';
    select.setAttribute('aria-label', 'Sort videos');
    const opts = [
      ['recent', 'Newest first'],
      ['modified', 'Date modified'],
      ['name', 'Name (A–Z)'],
      ['duration', 'Duration'],
    ];
    for (const [value, label] of opts) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      if (state.sort === value) o.selected = true;
      select.append(o);
    }
    return select;
  }

  function clearSearch() {
    if (!state.query) return;
    state.query = '';
    const input = $('#librarySearch');
    if (input) input.value = '';
    syncSearchUi();
  }

  function showAllVideos() {
    clearSearch();
    state.view = 'videos';
    state.libraryTab = 'videos';
    state.folderFilter = 'all';
    state.folderPath = '';
    scrollHomeTop();
    queueRender();
  }

  function showHome() {
    clearSearch();
    state.view = 'home';
    state.folderFilter = 'all';
    state.folderPath = '';
    scrollHomeTop();
    queueRender();
  }

  function showFolders() {
    clearSearch();
    state.view = 'folders';
    state.folderFilter = 'all';
    state.folderPath = '';
    scrollHomeTop();
    queueRender();
  }

  function showPlaylists() {
    clearSearch();
    state.view = 'playlists';
    state.folderFilter = 'all';
    state.folderPath = '';
    scrollHomeTop();
    queueRender();
  }

  function openFolder(folderId, path = '') {
    const folder = state.folders.find((f) => f.id === folderId);
    if (!folder) return;
    clearSearch();
    state.view = 'videos';
    state.libraryTab = 'videos';
    state.folderFilter = folderId;
    state.folderPath = normalizeRel(path);
    expandPath('tree', folderId, state.folderPath);
    expandPath('side', folderId, state.folderPath);
    scrollHomeTop();
    queueRender();
    if (folder.needsPermission) scanFolder(folder, { request: true });
  }

  function scrollHomeTop() {
    const scroller = $('#homeScroll');
    if (scroller) scroller.scrollTop = 0;
  }

  function renderSidebar(trees) {
    const nav = $('.home-nav');
    if (nav) {
      nav.querySelectorAll('.nav-item').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.view === state.view);
      });
    }
    const count = $('#libraryCount');
    if (count) {
      const n = state.videos.length;
      count.textContent = n > 0 ? String(n) : '';
    }
    const wrap = $('#sideFoldersWrap');
    const list = $('#sideFolders');
    if (!wrap || !list) return;
    wrap.hidden = state.folders.length === 0;
    const frag = document.createDocumentFragment();

    function appendNode(folder, node, depth) {
      const isRoot = depth === 0;
      const label = node.name;
      const row = h('div', 'side-folder-row');
      row.style.setProperty('--depth', String(depth));
      const exact = state.view === 'videos' && state.folderFilter === folder.id && state.folderPath === node.path;
      const current = state.folderFilter === folder.id ? state.folderPath : null;
      const ancestor = current !== null && !exact && (node.path === '' ? current !== '' : current.startsWith(node.path + '/'));
      if (exact) row.classList.add('is-active');
      if (ancestor) row.classList.add('is-ancestor');
      if (isRoot && folder.needsPermission) row.classList.add('needs-access');

      const hasKids = node.children.length > 0;
      const collapsed = isCollapsed('side', folder.id, node.path);
      if (hasKids) {
        const tg = h('button', 'side-folder-toggle' + (collapsed ? '' : ' is-open'));
        tg.type = 'button';
        tg.dataset.treeToggle = '1';
        tg.dataset.treeScope = 'side';
        tg.dataset.treeFolder = folder.id;
        tg.dataset.treePath = node.path;
        tg.title = collapsed ? 'Expand subfolders' : 'Collapse subfolders';
        tg.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} ${label}`);
        tg.setAttribute('aria-expanded', String(!collapsed));
        tg.innerHTML = ICONS.chevron;
        row.append(tg);
      } else {
        row.append(h('span', 'side-folder-spacer'));
      }

      const btn = h('button', 'side-folder');
      btn.type = 'button';
      btn.dataset.folderId = folder.id;
      btn.dataset.openFolder = folder.id;
      btn.dataset.openPath = node.path;
      btn.title = (node.path ? `${folder.name} / ${node.name}` : folder.name) + (isRoot && folder.needsPermission ? ' — access needed' : '');
      btn.append(icon(ICONS.folder));
      btn.append(h('span', 'side-folder-name', label));
      btn.append(h('span', 'side-folder-count', String(node.totalCount)));
      row.append(btn);

      if (isRoot) {
        const rm = h('button', 'side-folder-remove');
        rm.type = 'button';
        rm.dataset.removeFolder = folder.id;
        rm.title = 'Remove folder from library';
        rm.setAttribute('aria-label', `Remove folder ${folder.name} from library`);
        rm.innerHTML = ICONS.close;
        row.append(rm);
      }
      frag.append(row);

      if (hasKids && !collapsed) {
        for (const child of node.children) appendNode(folder, child, depth + 1);
      }
    }

    for (const folder of state.folders) {
      const root = trees ? trees.get(folder.id) : null;
      if (root) appendNode(folder, root, 0);
    }
    const prevScroll = list.scrollTop;
    list.replaceChildren(frag);
    list.scrollTop = prevScroll;
  }

  function renderHome(root, trees) {
    root.append(viewHead('Home', state.videos.length ? 'Pick up where you left off, or add more to your library.' : 'Your library'));

    const status = buildStatus();
    if (status) root.append(status);

    if (state.videos.length === 0) {
      if (state.folders.length > 0) {
        root.append(emptyState({
          title: state.scanning.size ? 'Looking through your folders…' : 'No videos found yet',
          text: 'We haven’t found any videos in your folders yet. Add more videos or another folder — everything stays on this PC.',
        }));
      } else {
        root.append(emptyState({
          title: 'Your library is empty',
          text: 'Add video files or a whole folder to get started. They’ll show up here with thumbnails, ready to play — and nothing leaves this PC.',
        }));
      }
      return;
    }

    const recent = state.videos
      .filter((v) => v.lastPlayed > 0)
      .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0))
      .slice(0, 6);

    let heroId = null;
    if (recent.length) {
      heroId = recent[0].id;
      const sec = h('section', 'home-section');
      sec.append(sectionHead(
        'Jump back in',
        state.videos.length > 1 ? `${state.videos.length} in your library` : '',
        state.videos.length > 1 ? `Open all videos` : '',
        () => { showAllVideos(); }
      ));
      sec.append(buildHero(recent[0]));
      if (recent.length > 1) sec.append(buildGrid(recent.slice(1, 5)));
      root.append(sec);
    }

    const added = [...state.videos]
      .filter((v) => v.id !== heroId)
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .slice(0, 10);
    if (added.length) {
      const addedSec = h('section', 'home-section');
      addedSec.append(sectionHead(
        'Recently added',
        state.videos.length > added.length ? `${state.videos.length} in your library` : '',
        state.videos.length > added.length ? `See all ${state.videos.length}` : 'Open library',
        () => {
          showAllVideos();
        }
      ));
      addedSec.append(buildGrid(added));
      root.append(addedSec);
    }

    if (state.folders.length) {
      const totals = folderTotals(trees || new Map());
      const foldersSec = h('section', 'home-section');
      const subText = totals.subfolders > 0
        ? `${plural(totals.roots, 'folder')} · ${plural(totals.subfolders, 'subfolder')}`
        : plural(totals.roots, 'folder');
      foldersSec.append(sectionHead(
        'Folders',
        subText,
        'Open folders',
        () => { showFolders(); }
      ));
      const grid = h('div', 'folder-grid');
      for (const folder of state.folders) {
        const rootNode = trees ? trees.get(folder.id) : null;
        grid.append(buildFolderCard(folder, rootNode));
      }
      foldersSec.append(grid);
      root.append(foldersSec);
    }
  }

  function buildLibraryTabs(totals) {
    const bar = h('div', 'library-tabs');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', 'Library view');
    const items = [
      ['videos', 'Videos', state.videos.length],
      ['folders', 'Folders', totals.total],
    ];
    for (const [id, label, num] of items) {
      const active = state.libraryTab === id;
      const btn = h('button', 'library-tab' + (active ? ' is-active' : ''));
      btn.type = 'button';
      btn.dataset.libraryTab = id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(active));
      btn.append(h('span', 'library-tab-label', label), h('span', 'library-tab-count', String(num)));
      bar.append(btn);
    }
    return bar;
  }

  function buildCrumbs(folder, path) {
    const bar = h('nav', 'folder-crumbs');
    bar.setAttribute('aria-label', 'Folder path');
    const parts = normalizeRel(path).split('/').filter(Boolean);

    const up = h('button', 'crumb-up');
    up.type = 'button';
    up.dataset.crumbUp = '1';
    up.dataset.crumbFolder = folder.id;
    up.dataset.crumbPath = parts.join('/');
    up.title = parts.length ? 'Up one folder' : 'All videos';
    up.setAttribute('aria-label', up.title);
    up.innerHTML = ICONS.back;
    bar.append(up);

    const trail = h('div', 'crumb-trail');
    const all = h('button', 'crumb-link');
    all.type = 'button';
    all.dataset.crumbAll = '1';
    all.textContent = 'All videos';
    trail.append(all);

    const appendSep = () => trail.append(h('span', 'crumb-sep', '/'));
    if (!parts.length) {
      appendSep();
      const current = h('span', 'crumb-current', folder.name);
      current.setAttribute('aria-current', 'page');
      trail.append(current);
    } else {
      appendSep();
      const rootBtn = h('button', 'crumb-link');
      rootBtn.type = 'button';
      rootBtn.dataset.openFolder = folder.id;
      rootBtn.dataset.openPath = '';
      rootBtn.textContent = folder.name;
      rootBtn.title = folder.name;
      trail.append(rootBtn);
      let acc = '';
      parts.forEach((part, idx) => {
        acc = acc ? `${acc}/${part}` : part;
        appendSep();
        if (idx === parts.length - 1) {
          const current = h('span', 'crumb-current', part);
          current.setAttribute('aria-current', 'page');
          current.title = part;
          trail.append(current);
        } else {
          const btn = h('button', 'crumb-link');
          btn.type = 'button';
          btn.dataset.openFolder = folder.id;
          btn.dataset.openPath = acc;
          btn.textContent = part;
          btn.title = part;
          trail.append(btn);
        }
      });
    }
    bar.append(trail);
    return bar;
  }

  function buildTreeRows(container, folder, node, depth) {
    const row = h('div', 'folder-tree-row' + (depth ? ' is-nested' : ''));
    row.style.setProperty('--depth', String(depth));
    row.setAttribute('role', 'treeitem');
    const current = state.folderFilter === folder.id && state.folderPath === node.path;
    if (current) row.classList.add('is-active');
    if (!depth && folder.needsPermission) row.classList.add('needs-access');

    const hasKids = node.children.length > 0;
    const collapsed = isCollapsed('tree', folder.id, node.path);
    if (hasKids) row.setAttribute('aria-expanded', String(!collapsed));

    const nameCell = h('div', 'folder-tree-name');
    if (hasKids) {
      const tg = h('button', 'folder-tree-toggle' + (collapsed ? '' : ' is-open'));
      tg.type = 'button';
      tg.dataset.treeToggle = '1';
      tg.dataset.treeScope = 'tree';
      tg.dataset.treeFolder = folder.id;
      tg.dataset.treePath = node.path;
      tg.title = collapsed ? 'Expand subfolders' : 'Collapse subfolders';
      tg.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} ${node.name}`);
      tg.setAttribute('aria-expanded', String(!collapsed));
      tg.innerHTML = ICONS.chevron;
      nameCell.append(tg);
    } else {
      nameCell.append(h('span', 'folder-tree-spacer'));
    }

    const open = h('button', 'folder-tree-label');
    open.type = 'button';
    open.dataset.openFolder = folder.id;
    open.dataset.openPath = node.path;
    open.title = node.path ? `${folder.name} / ${node.path}` : folder.name;
    open.append(icon(ICONS.folder), h('span', 'folder-tree-label-text', node.name));
    nameCell.append(open);
    row.append(nameCell);

    row.append(h('div', 'folder-tree-count', String(node.totalCount)));
    row.append(h('div', 'folder-tree-subcount', String(node.folderCount)));
    const date = formatDate(node.mtime || (!depth ? folder.addedAt : 0));
    const dateEl = h('div', 'folder-tree-date', date || '—');
    if (date) dateEl.title = new Date(node.mtime || folder.addedAt).toLocaleString();
    row.append(dateEl);

    const action = h('div', 'folder-tree-action');
    if (!depth) {
      const rm = h('button', 'folder-tree-remove');
      rm.type = 'button';
      rm.dataset.removeFolder = folder.id;
      rm.title = 'Remove folder from library';
      rm.setAttribute('aria-label', `Remove folder ${folder.name} from library`);
      rm.innerHTML = ICONS.close;
      action.append(rm);
    }
    row.append(action);
    container.append(row);

    if (hasKids && !collapsed) {
      for (const child of node.children) buildTreeRows(container, folder, child, depth + 1);
    }
  }

  function renderFoldersTab(root, trees) {
    if (!state.folders.length) {
      root.append(emptyState({
        title: 'No folders yet',
        text: 'Add a folder and Velo will map every subfolder inside it, so you can browse and play videos level by level.',
      }));
      return;
    }
    const wrap = h('div', 'folder-tree');
    wrap.setAttribute('role', 'tree');
    const head = h('div', 'folder-tree-head');
    head.append(
      h('span', null, 'Name'),
      h('span', null, 'Videos'),
      h('span', null, 'Subfolders'),
      h('span', null, 'Modified'),
      h('span', null, ''),
    );
    wrap.append(head);
    const body = h('div', 'folder-tree-body');
    for (const folder of state.folders) {
      const rootNode = trees.get(folder.id);
      if (rootNode) buildTreeRows(body, folder, rootNode, 0);
    }
    wrap.append(body);
    root.append(wrap);
  }

  function renderPlaylists(root) {
    root.append(viewHead('Playlists', 'Organize your videos into playlists'));
    root.append(emptyState({
      title: 'No playlists yet',
      text: 'Playlists let you group videos to play in order. This space is ready for your first playlist.',
      compact: true,
      art: true,
      extra: { action: 'add-videos', label: 'Add videos' },
    }));
  }

  function renderLibrary(root, trees) {
    const validFilter = state.folderFilter !== 'all'
      ? state.folders.find((f) => f.id === state.folderFilter)
      : null;
    const activeFolder = validFilter || null;
    const allCount = state.videos.length;
    const totals = folderTotals(trees);

    if (allCount === 0 && !state.folders.length) {
      root.append(viewHead('Video library', 'Nothing here yet'));
      const status = buildStatus();
      if (status) root.append(status);
      root.append(emptyState({
        title: 'Your library is empty',
        text: 'Add video files or a whole folder to get started. They’ll show up here with thumbnails, ready to play — and nothing leaves this PC.',
      }));
      return;
    }

    const rootNode = activeFolder ? trees.get(activeFolder.id) : null;
    let activeNode = null;
    if (activeFolder) {
      activeNode = findTreeNode(rootNode, state.folderPath) || rootNode || null;
      if (!activeNode) {
        state.folderPath = '';
        activeNode = rootNode || null;
      } else {
        state.folderPath = activeNode.path;
      }
    } else {
      state.folderPath = '';
    }

    if (allCount === 0) {
      root.append(viewHead('Video library', 'Nothing here yet'));
      const status = buildStatus();
      if (status) root.append(status);
      root.append(emptyState({
        title: state.scanning.size ? 'Looking through your folders…' : 'No videos found yet',
        text: 'We haven’t found any videos in your folders yet. Add more videos or another folder — everything stays on this PC.',
      }));
      return;
    }

    const baseVideos = activeNode ? activeNode.videos : state.videos;
    const allInFolder = activeNode ? activeNode.totalCount : allCount;
    const allDurationSource = activeNode ? collectTreeVideos(activeNode) : state.videos;
    const totalDur = allDurationSource.reduce((sum, v) => sum + (v.duration || 0), 0);
    const subParts = [];
    if (activeFolder && activeNode) {
      const label = activeNode.path ? `${activeFolder.name} / ${activeNode.path.split('/').join(' / ')}` : activeFolder.name;
      subParts.push(`In “${label}”`);
      subParts.push(plural(allInFolder, 'video'));
    } else {
      subParts.push(plural(allCount, 'video'));
    }
    if (totalDur > 30) subParts.push(fmtTotal(totalDur));
    root.append(viewHead('Video library', subParts.join(' · ')));

    if (activeFolder && activeNode) {
      root.append(buildCrumbs(activeFolder, activeNode.path));
    }

    if (state.folders.length > 0) {
      const tools = h('div', 'library-tools');
      const chips = h('div', 'filter-chips');
      const allChip = h('button', 'filter-chip' + (!activeFolder ? ' is-active' : ''));
      allChip.type = 'button';
      allChip.dataset.filter = 'all';
      allChip.append(h('span', null, `All videos (${allCount})`));
      chips.append(allChip);
      for (const folder of state.folders) {
        const chip = h('button', 'filter-chip' + (activeFolder && activeFolder.id === folder.id ? ' is-active' : '') + (folder.needsPermission ? ' needs-access' : ''));
        chip.type = 'button';
        chip.dataset.filter = folder.id;
        chip.title = folder.name + (folder.needsPermission ? ' — access needed' : '');
        chip.append(h('span', null, `${folder.name} (${countInFolder(folder.id)})`));
        chips.append(chip);
      }
      tools.append(chips, buildSortSelect());
      root.append(tools);
    }

    const status = buildStatus();
    if (status) root.append(status);

    if (activeFolder && activeNode) {
      const children = activeNode.children || [];
      if (children.length) {
        const sec = h('section', 'home-section folder-children');
        sec.append(sectionHead(
          'Folders',
          `${plural(children.length, 'subfolder')} here`,
          `See all ${plural(children.length, 'subfolder')}`,
          () => { /* show all subfolders in this folder - already shown */ }
        ));
        const grid = h('div', 'folder-grid');
        for (const child of children) grid.append(buildFolderCard(activeFolder, child));
        sec.append(grid);
        root.append(sec);
      }
      const list = sortedVideos(baseVideos);
      if (list.length) {
        if (children.length) {
          const sec = h('section', 'home-section');
          sec.append(sectionHead(
            'Videos',
            `${plural(list.length, 'video')} directly in this folder`,
            `See all ${plural(list.length, 'video')}`,
            () => { /* show all videos in this folder - already shown */ }
          ));
          sec.append(buildGrid(list));
          root.append(sec);
        } else {
          root.append(buildGrid(list));
        }
        return;
      }
      if (children.length) {
        root.append(h('div', 'folder-hint', 'No videos directly in this folder. Open a subfolder above, or choose All videos to see everything.'));
        return;
      }
      root.append(emptyState({
        title: 'No videos in this folder yet',
        text: 'This folder doesn’t have any videos we can show right now. Add another folder, or head back to all videos.',
        compact: true,
        art: false,
        extra: { action: 'show-all', label: 'All videos' },
      }));
      return;
    }

    const list = sortedVideos(baseVideos);
    root.append(sectionHead(
      'All videos',
      `${plural(list.length, 'video')}`,
      'See all',
      () => { showAllVideos(); }
    ));
    root.append(buildGrid(list));
  }

  function collectTreeVideos(node) {
    const out = [...node.videos];
    for (const child of node.children) out.push(...collectTreeVideos(child));
    return out;
  }

  function matchQuery(video, query) {
    const hay = `${video.name} ${video.folderName || ''} ${video.relPath || ''}`.toLowerCase();
    return hay.includes(query);
  }

  function render() {
    if (!state.ready) return;
    if (state.folderFilter !== 'all' && !state.folders.some((f) => f.id === state.folderFilter)) {
      state.folderFilter = 'all';
      state.folderPath = '';
    }
    const trees = buildAllTrees();
    if (state.folderFilter !== 'all' && state.folderPath) {
      const rootNode = trees.get(state.folderFilter);
      if (!rootNode || !findTreeNode(rootNode, state.folderPath)) state.folderPath = '';
    }
    renderSidebar(trees);
    const root = $('#homeBody');
    if (!root) return;
    const frag = document.createDocumentFragment();
    const q = state.query.trim();
    if (q) {
      const query = q.toLowerCase();
      const results = sortedVideos(state.videos.filter((v) => matchQuery(v, query)));
      const head = viewHead('Search results', `${plural(results.length, 'video')} matching “${q}”`);
      frag.append(head);
      const status = buildStatus();
      if (status) frag.append(status);
      if (results.length) {
        frag.append(buildGrid(results));
      } else {
        frag.append(emptyState({
          title: 'No videos found',
          text: `Nothing in your library matches “${q}”. Try a shorter name, or add more videos and folders.`,
          compact: true,
          art: true,
        }));
      }
    } else if (state.view === 'videos') {
      renderLibrary(frag, trees);
    } else if (state.view === 'folders') {
      renderFoldersTab(frag, trees);
    } else if (state.view === 'playlists') {
      renderPlaylists(frag);
    } else {
      renderHome(frag, trees);
    }
    root.replaceChildren(frag);
  }

  // ---- events --------------------------------------------------------------

  let bound = false;

  function isHomeView() {
    return document.body.classList.contains('view-home');
  }

  function dragHasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt || !dt.types) return false;
    for (let i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === 'Files') return true;
    }
    return false;
  }

  function setHomeDragging(on) {
    const main = $('#homeMain');
    if (main) main.classList.toggle('is-dragging', on);
    if (!on) state.dragDepth = 0;
  }

  function syncSearchUi() {
    const input = $('#librarySearch');
    const clear = $('#searchClear');
    if (clear) clear.hidden = !(input && input.value);
  }

  function bindEvents() {
    if (bound) return;
    bound = true;

    const home = $('#home');
    if (!home) return;

    home.addEventListener('click', (e) => {
      const target = e.target.closest('button');
      if (!target) return;
      if (target.dataset.treeToggle) {
        toggleCollapsed(target.dataset.treeScope || 'tree', target.dataset.treeFolder, target.dataset.treePath || '');
        return;
      }
      if (target.dataset.removeFolder) {
        const folder = state.folders.find((f) => f.id === target.dataset.removeFolder);
        if (folder) removeFolder(folder);
        return;
      }
      if (target.dataset.crumbAll) { showAllVideos(); return; }
      if (target.dataset.crumbUp) {
        const folderId = target.dataset.crumbFolder || '';
        const path = normalizeRel(target.dataset.crumbPath || '');
        if (!folderId || !path) { showAllVideos(); return; }
        openFolder(folderId, path.split('/').slice(0, -1).join('/'));
        return;
      }
      if (target.dataset.openFolder) {
        openFolder(target.dataset.openFolder, target.dataset.openPath || '');
        return;
      }
      if (target.dataset.libraryTab) {
        clearSearch();
        scrollHomeTop();
        queueRender();
        return;
      }
      if (target.dataset.view) {
        clearSearch();
        state.view = target.dataset.view;
        scrollHomeTop();
        queueRender();
        return;
      }
      if (target.dataset.action === 'add-videos') { pickFiles({ playFirst: true }); return; }
      if (target.dataset.action === 'add-folder') { pickFolder(); return; }
      if (target.dataset.action === 'show-all') { showAllVideos(); return; }
      if (target.dataset.filter) {
        state.folderFilter = target.dataset.filter;
        state.folderPath = '';
        queueRender();
        return;
      }
    });

    home.addEventListener('change', (e) => {
      const target = e.target;
      if (target && target.id === 'sortSelect') {
        state.sort = target.value;
        queueRender();
      }
    });

    const search = $('#librarySearch');
    const clear = $('#searchClear');
    if (search) {
      search.addEventListener('input', () => {
        state.query = search.value || '';
        syncSearchUi();
        queueRender();
      });
      search.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && search.value) {
          e.preventDefault();
          e.stopPropagation();
          search.value = '';
          state.query = '';
          syncSearchUi();
          queueRender();
        }
      });
    }
    if (clear) {
      clear.addEventListener('click', () => {
        if (search) { search.value = ''; search.focus(); }
        state.query = '';
        syncSearchUi();
        queueRender();
      });
    }

    // Search shortcuts on the home page: Ctrl+F or '/' focuses the search box.
    window.addEventListener('keydown', (e) => {
      if (!isHomeView()) return;
      const active = document.activeElement;
      const tag = active && active.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (active && active.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyF') {
        e.preventDefault();
        if (search) { search.focus(); search.select(); }
        return;
      }
      if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (search) search.focus();
      }
    });

    // Drag & drop on the home page adds files and folders to the library.
    window.addEventListener('dragenter', (e) => {
      if (!isHomeView() || !dragHasFiles(e)) return;
      e.preventDefault();
      state.dragDepth++;
      setHomeDragging(true);
    });
    window.addEventListener('dragover', (e) => {
      if (!isHomeView() || !dragHasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      const main = $('#homeMain');
      if (main && !main.classList.contains('is-dragging')) setHomeDragging(true);
    });
    window.addEventListener('dragleave', (e) => {
      if (!isHomeView() || !dragHasFiles(e)) return;
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) setHomeDragging(false);
    });
    window.addEventListener('drop', (e) => {
      if (!isHomeView() || !dragHasFiles(e)) return;
      e.preventDefault();
      setHomeDragging(false);
      const collected = collectDrop(e.dataTransfer);
      handleHomeDrop(collected);
    });
    window.addEventListener('blur', () => {
      if (state.dragDepth) setHomeDragging(false);
    });
  }

  // ---- boot ----------------------------------------------------------------

  async function init(options = {}) {
    if (options.onOpen) ui.onOpen = options.onOpen;
    if (options.toast) ui.toast = options.toast;
    db = await openDb();
    if (db) {
      const [folders, videos, dismissed] = await Promise.all([
        idbGetAll('folders'),
        idbGetAll('videos'),
        idbGetAll('dismissed'),
      ]);
      state.dismissed = new Set((dismissed || []).map((d) => d && d.id).filter(Boolean));
      state.folders = folders
        .filter((f) => f && f.id && f.handle)
        .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      for (const f of state.folders) {
        f.dirs = Array.isArray(f.dirs) ? f.dirs.map(normalizeRel).filter(Boolean) : [];
      }
      state.videos = videos.filter((v) => v && v.id && v.name).map((v) => {
        if (v.info === undefined) v.info = !!(v.duration || v.thumb);
        v.mtime = v.mtime || 0;
        v._pending = !v.info;
        return v;
      });
    }
    state.ready = true;
    bindEvents();
    syncSearchUi();
    render();
    const pending = state.videos.filter((v) => !v.info && v.handle);
    if (pending.length) queueMetadata(pending, '');
    const noDates = state.videos.filter((v) => !v.mtime && v.handle);
    if (noDates.length) queueMtimes(noDates);
    refreshFolders();

    // Auto-sync: re-scan every added folder every 60 seconds so new videos
    // dropped into an already-added folder show up without re-adding it.
    setInterval(() => {
      refreshFolders();
    }, 60000);
  }

  window.VeloLibrary = {
    init,
    pickFiles,
    pickFolder,
    handlePlayerDrop,
    onShowHome() {
      if (state.ready) queueRender();
    },
    refresh() {
      if (state.ready) queueRender();
    },
    isVideoFile,
  };
})();
