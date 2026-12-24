/* Velo — Player
   A full-screen video player with the pill's glass at the bottom:
   one long glass pill (time · seek line · duration) and a round glass
   play button beside it. The glass is a WebGL shader that refracts the
   video frame behind the controls, like src/glass.hlsl in the desktop app. */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const body = document.body;
  const video = $('#video');
  const stage = $('#stage');
  const canvas = $('#glass');
  const pill = $('#pill');
  const dock = $('#dock');
  const playBtn = $('#playBtn');
  const seek = $('#seek');
  const seekInput = $('#seekInput');
  const seekFill = $('#seekFill');
  const seekKnob = $('#seekKnob');
  const curEl = $('#cur');
  const durEl = $('#dur');
  const fsBtn = $('#fsBtn');
  const toastEl = $('#toast');
  const mediaName = $('#mediaName');
  const homeBtn = $('#homeBtn');
  const repeatBtn = $('#repeatBtn');
  const muteBtn = $('#muteBtn');
  const brandChip = $('.brand');
  const notch = $('#notch');
  const notchOpen = $('#notchOpen');
  const notchTitle = $('#notchTitle');
  const notchTime = $('#notchTime');
  const notchPlay = $('#notchPlay');
  const notchThumb = $('#notchThumb');
  const notchSeekInput = $('#notchSeekInput');
  const notchFill = $('#notchFill');
  const notchKnob = $('#notchKnob');
  const library = window.VeloLibrary || null;

  // ---- host bridge --------------------------------------------------------
  // When the page runs inside Velo's desktop big-player window (WebView2),
  // the pill and the player act as two sizes of one thing: state flows to the
  // compact pill, its buttons drive this video, and "Pill" collapses back.

  const host = (() => {
    const wv = window.chrome && window.chrome.webview;
    if (!wv || typeof wv.postMessage !== 'function' || typeof wv.addEventListener !== 'function') return null;
    return {
      post(message) {
        try { wv.postMessage(message); } catch (err) { /* host went away */ }
      },
      listen(fn) {
        wv.addEventListener('message', (event) => fn(event && event.data));
      },
    };
  })();

  // ---- state --------------------------------------------------------------

  let hostFullscreen = false;

  const BASE_LX = -0.47, BASE_LY = -0.88;
  let glass = null;
  let objectUrl = null;
  let isSeeking = false;
  let isNotchSeeking = false;
  let repeatOne = false;
  try { repeatOne = window.localStorage.getItem('velo.repeat') === '1'; } catch (err) { repeatOne = false; }
  let autoplayNext = false;
  let idleTimer = 0;
  let hoveringDock = false;
  let dragDepth = 0;
  let pulseStart = 0;
  let toastTimer = 0;
  let lightTargetX = BASE_LX;
  let lightTargetY = BASE_LY;

  // ---- helpers ------------------------------------------------------------

  function fmtTime(value) {
    if (!Number.isFinite(value) || value < 0) value = 0;
    const total = Math.floor(value + 1e-6);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  function durationOf() {
    const d = video.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  function isPlaying() {
    return !video.paused && !video.ended;
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function inPlayerView() {
    return body.classList.contains('view-player');
  }

  // The video stays loaded while the library is open and keeps playing there.
  function hasMedia() {
    return !!(video.currentSrc || video.getAttribute('src'));
  }

  function showToast(text, ms = 1300) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
      toastTimer = 0;
    }, ms);
  }

  // ---- the host (compact pill <-> big player) ------------------------------

  let thumbSrc = '';
  let thumbData = '';
  let notchThumbSrc = '';
  let thumbFrameCb = 0;
  let thumbTimer = 0;

  function captureThumbnail() {
    if (!video.videoWidth || !video.videoHeight) return '';
    try {
      const c = document.createElement('canvas');
      const s = Math.min(480, video.videoWidth);
      c.width = s;
      c.height = Math.max(1, Math.round(s * video.videoHeight / video.videoWidth));
      const ctx = c.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(video, 0, 0, s, c.height);
      return c.toDataURL('image/jpeg', 0.5);
    } catch (err) {
      return '';
    }
  }

  // Grab a decoded frame as soon as one is actually presented. Drawing at
  // loadedmetadata usually captures the first (often black) frame.
  function requestThumbnailFrame() {
    if (!video.currentSrc) return;
    if (thumbFrameCb && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(thumbFrameCb); } catch (err) { /* ignore */ }
      thumbFrameCb = 0;
    }
    clearTimeout(thumbTimer);
    const take = () => {
      thumbFrameCb = 0;
      thumbTimer = 0;
      if (!video.currentSrc) return;
      const data = captureThumbnail();
      if (!data) return;
      const changed = thumbData !== data;
      thumbSrc = video.currentSrc;
      thumbData = data;
      if (changed) {
        updateNotch();
        sendState();
      }
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      thumbFrameCb = video.requestVideoFrameCallback(() => take());
    } else {
      thumbTimer = setTimeout(take, 120);
    }
  }

  function refreshThumbnail(force = false) {
    if (!video.currentSrc) return;
    if (!force && video.currentSrc === thumbSrc) return;
    requestThumbnailFrame();
  }

  function clearThumbnail() {
    clearTimeout(thumbTimer);
    thumbTimer = 0;
    if (thumbFrameCb && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(thumbFrameCb); } catch (err) { /* ignore */ }
    }
    thumbFrameCb = 0;
    thumbSrc = '';
    thumbData = '';
    notchThumbSrc = '';
    if (notchThumb) {
      notchThumb.style.backgroundImage = '';
      notchThumb.hidden = true;
    }
  }

  function sendState() {
    if (!host) return;
    const active = hasMedia();
    const title = active ? ((mediaName.textContent || 'Video').trim() || 'Video') : 'Velo';
    host.post({
      type: 'state',
      title,
      playing: active && isPlaying(),
      pos: active && Number.isFinite(video.currentTime) ? video.currentTime : 0,
      dur: active ? durationOf() : 0,
      muted: !!video.muted,
      hasMedia: active,
      ready: true,
      thumbnail: thumbData,
    });
  }

  function collapseToPill() {
    if (!host) return;
    host.post({ type: 'collapse' });
  }

  function seekToTime(value) {
    const d = durationOf();
    const t = Math.min(Math.max(Number(value) || 0, 0), Math.max(d - 0.01, 0));
    try { video.currentTime = t; } catch (err) { /* ignore */ }
    updateTimeline(true);
    sendState();
    bumpActivity();
  }

  function applyFullscreenUi(on) {
    fsBtn.classList.toggle('is-fs', on);
    fsBtn.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Fullscreen');
    fsBtn.title = on ? 'Exit fullscreen (F)' : 'Fullscreen (F)';
  }

  // ---- timeline -----------------------------------------------------------

  function paintRange(ratio, time) {
    ratio = Math.min(1, Math.max(0, ratio));
    seekFill.style.transform = `scaleX(${ratio.toFixed(5)})`;
    seekKnob.style.left = `${(ratio * 100).toFixed(3)}%`;
    if (time !== undefined) setText(curEl, fmtTime(time));
  }

  function updateTimeline(force = false) {
    if (isSeeking && !force) return;
    const d = durationOf();
    const t = Math.min(Math.max(video.currentTime || 0, 0), d || 0);
    const ratio = d > 0 ? t / d : 0;
    paintRange(ratio, t);
    setText(durEl, fmtTime(d));
    if (!isSeeking) seekInput.value = String(Math.round(ratio * 1000));
    seekInput.setAttribute('aria-valuetext', `${fmtTime(t)} of ${fmtTime(d)}`);
  }

  function previewSeek() {
    const d = durationOf();
    if (!d) return;
    const ratio = Number(seekInput.value) / 1000;
    const t = ratio * d;
    paintRange(ratio, t);
    seekInput.setAttribute('aria-valuetext', `${fmtTime(t)} of ${fmtTime(d)}`);
    try {
      video.currentTime = Math.min(Math.max(t, 0), Math.max(d - 0.01, 0));
    } catch (err) { /* not ready yet */ }
    bumpActivity();
  }

  function finishSeek() {
    if (!isSeeking) return;
    isSeeking = false;
    body.classList.remove('seeking');
    previewSeek();
    updateTimeline(true);
    sendState();
    bumpActivity();
  }

  seekInput.addEventListener('pointerdown', () => {
    isSeeking = true;
    body.classList.add('seeking');
    bumpActivity();
  });
  seekInput.addEventListener('input', previewSeek);
  seekInput.addEventListener('change', finishSeek);
  seekInput.addEventListener('blur', finishSeek);
  window.addEventListener('pointerup', () => {
    if (isSeeking) finishSeek();
    if (isNotchSeeking) finishNotchSeek();
  });
  window.addEventListener('pointercancel', () => {
    if (isSeeking) finishSeek();
    if (isNotchSeeking) finishNotchSeek();
  });

  // ---- now-playing bar (the transport that floats at the bottom of the library) ----

  function paintNotch(ratio, time, dur) {
    if (!notch) return;
    ratio = Math.min(1, Math.max(0, ratio));
    notchFill.style.transform = `scaleX(${ratio.toFixed(5)})`;
    notchKnob.style.left = `${(ratio * 100).toFixed(3)}%`;
    setText(notchTime, `${fmtTime(time)} / ${fmtTime(dur)}`);
    notchSeekInput.setAttribute('aria-valuetext', `${fmtTime(time)} of ${fmtTime(dur)}`);
  }

  function updateNotch() {
    if (!notch) return;
    const show = body.classList.contains('view-home') && hasMedia();
    notch.hidden = !show;
    body.classList.toggle('has-notch', show);
    if (!show) return;
    setText(notchTitle, (mediaName.textContent || 'Video').trim() || 'Video');
    if (notchThumb) {
      const hasThumb = !!thumbData;
      notchThumb.hidden = !hasThumb;
      if (hasThumb && notchThumbSrc !== thumbData) {
        notchThumbSrc = thumbData;
        notchThumb.style.backgroundImage = `url("${thumbData}")`;
      }
    }
    const playing = isPlaying();
    notch.classList.toggle('is-playing', playing);
    notchPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    notchPlay.title = playing ? 'Pause' : 'Play';
    if (isNotchSeeking) return;
    const d = durationOf();
    const t = Math.min(Math.max(video.currentTime || 0, 0), d || 0);
    const ratio = d > 0 ? t / d : 0;
    notchSeekInput.value = String(Math.round(ratio * 1000));
    paintNotch(ratio, t, d);
  }

  function previewNotchSeek() {
    const d = durationOf();
    if (!d) return;
    const ratio = Number(notchSeekInput.value) / 1000;
    const t = ratio * d;
    paintNotch(ratio, t, d);
    try {
      video.currentTime = Math.min(Math.max(t, 0), Math.max(d - 0.01, 0));
    } catch (err) { /* not ready yet */ }
  }

  function finishNotchSeek() {
    if (!isNotchSeeking) return;
    isNotchSeeking = false;
    previewNotchSeek();
    updateTimeline(true);
    updateNotch();
    sendState();
  }

  if (notchSeekInput) {
    notchSeekInput.addEventListener('pointerdown', () => {
      isNotchSeeking = true;
    });
    notchSeekInput.addEventListener('input', previewNotchSeek);
    notchSeekInput.addEventListener('change', finishNotchSeek);
    notchSeekInput.addEventListener('blur', finishNotchSeek);
  }

  // ---- transport ----------------------------------------------------------

  function syncPlaying() {
    const playing = isPlaying();
    body.classList.toggle('playing', playing);
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    playBtn.title = playing ? 'Pause (Space)' : 'Play (Space)';
  }

  function togglePlay() {
    pulseStart = performance.now();
    if (video.paused || video.ended) {
      const p = video.play();
      if (p && p.catch) {
        p.catch((err) => {
          if (err && err.name !== 'AbortError') {
            showToast('Playback was blocked');
            syncPlaying();
          }
          sendState();
        });
      }
    } else {
      video.pause();
    }
    bumpActivity();
  }

  playBtn.addEventListener('click', togglePlay);

  // Repeat the playing video over and over until it is turned off again.
  function applyRepeat() {
    video.loop = repeatOne;
    if (!repeatBtn) return;
    repeatBtn.classList.toggle('is-on', repeatOne);
    repeatBtn.setAttribute('aria-pressed', repeatOne ? 'true' : 'false');
    repeatBtn.setAttribute('aria-label', repeatOne ? 'Repeat one: on' : 'Repeat: off');
    repeatBtn.title = repeatOne ? 'Repeat one: on (R)' : 'Repeat: off (R)';
    // When repeat turns on the video will loop; force a fresh thumbnail so the
    // compact pill shows the current frame instead of a stale or missing one.
    if (repeatOne && hasMedia()) refreshThumbnail(true);
  }

  function toggleRepeat() {
    repeatOne = !repeatOne;
    applyRepeat();
    try { window.localStorage.setItem('velo.repeat', repeatOne ? '1' : '0'); } catch (err) { /* ignore */ }
    showToast(repeatOne ? 'Repeat one: on' : 'Repeat: off', 1200);
    bumpActivity();
  }

  if (repeatBtn) repeatBtn.addEventListener('click', toggleRepeat);

  function openPlayerFromNotch() {
    if (!hasMedia()) return;
    enterPlayerView();
    clearIdle();
    updateTimeline(true);
    syncPlaying();
    updateNotch();
    sendState();
    bumpActivity();
  }

  if (notchOpen) notchOpen.addEventListener('click', openPlayerFromNotch);
  if (notchPlay) notchPlay.addEventListener('click', togglePlay);

  stage.addEventListener('click', (e) => {
    if (e.target.closest('button, input, #dock, .topbar')) return;
    togglePlay();
  });

  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, #dock, .topbar')) return;
    toggleFullscreen();
  });

  function nudge(delta) {
    const d = durationOf();
    if (!d) return;
    const t = Math.min(Math.max((video.currentTime || 0) + delta, 0), Math.max(d - 0.05, 0));
    try { video.currentTime = t; } catch (err) { /* ignore */ }
    if (!isSeeking) updateTimeline(true);
    bumpActivity();
  }

  function setVolume(value) {
    const v = Math.min(1, Math.max(0, Math.round(value * 100) / 100));
    video.volume = v;
    if (v > 0 && video.muted) video.muted = false;
    showToast(video.muted ? 'Muted' : `Volume ${Math.round(v * 100)}%`);
    bumpActivity();
  }

  function toggleMute() {
    video.muted = !video.muted;
    syncMute();
    showToast(video.muted ? 'Muted' : 'Sound on');
    bumpActivity();
  }

  function syncMute() {
    const muted = !!video.muted || video.volume === 0;
    body.classList.toggle('muted', muted);
    if (!muteBtn) return;
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    muteBtn.title = muted ? 'Unmute (M)' : 'Mute (M)';
  }

  if (muteBtn) muteBtn.addEventListener('click', toggleMute);

  // ---- video events -------------------------------------------------------

  video.addEventListener('loadedmetadata', () => {
    refreshThumbnail(true);
    updateTimeline(true);
    sendState();
  });

  video.addEventListener('durationchange', () => {
    updateTimeline(true);
    sendState();
  });

  function markReady() {
    body.classList.remove('loading');
    body.classList.add('ready');
  }

  video.addEventListener('loadeddata', () => {
    markReady();
    refreshThumbnail();
    updateTimeline(true);
    sendState();
  });

  video.addEventListener('canplay', () => {
    markReady();
    if (!autoplayNext) return;
    autoplayNext = false;
    pulseStart = performance.now();
    const p = video.play();
    if (p && p.catch) p.catch(() => syncPlaying());
  });

  video.addEventListener('play', () => {
    syncPlaying();
    bumpActivity();
    sendState();
  });

  video.addEventListener('playing', () => {
    markReady();
    refreshThumbnail(true);
    syncPlaying();
    bumpActivity();
    sendState();
  });

  video.addEventListener('pause', () => {
    syncPlaying();
    clearIdle();
    bumpActivity();
    sendState();
  });

  video.addEventListener('ended', () => {
    syncPlaying();
    updateTimeline(true);
    clearIdle();
    sendState();
  });

  video.addEventListener('seeked', () => {
    refreshThumbnail(true);
  });

  video.addEventListener('timeupdate', () => {
    if (!isSeeking) updateTimeline();
    sendState();
  });

  video.addEventListener('seeked', () => {
    if (!isSeeking) updateTimeline(true);
    sendState();
  });

  video.addEventListener('volumechange', () => {
    syncMute();
    sendState();
  });

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    autoplayNext = false;
    markReady();
    syncPlaying();
    showToast("Couldn't play that video", 3000);
    sendState();
  });

  // ---- open local video ---------------------------------------------------

  function isVideoFile(file) {
    if (!file) return false;
    if (file.type && file.type.toLowerCase().startsWith('video/')) return true;
    return /\.(mp4|m4v|webm|mov|ogv|ogg|mkv|avi|wmv|flv|3gp|m2ts)$/i.test(file.name || '');
  }

  function enterPlayerView() {
    body.classList.remove('view-home', 'has-notch');
    body.classList.add('view-player');
    if (notch) notch.hidden = true;
  }

  function playFile(file, displayName = '', autoplay = true) {
    if (!isVideoFile(file)) {
      showToast('That file is not a video');
      return;
    }
    clearThumbnail();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    const rawName = displayName || file.name || 'Video';
    const title = rawName.replace(/\.[^.]+$/, '') || rawName;
    setText(mediaName, title);
    mediaName.hidden = !title;
    autoplayNext = autoplay;
    body.classList.add('loading');
    body.classList.remove('ready', 'idle', 'playing');
    video.src = objectUrl;
    video.load();
    syncPlaying();
    updateTimeline(true);
    showToast(`Opening ${title}`, 1300);
    sendState();
    bumpActivity();
  }

  function openLibraryItem(item, file) {
    enterPlayerView();
    clearIdle();
    playFile(file, item && item.name ? item.name : file.name, true);
  }

  function backToHome() {
    if (!inPlayerView()) return;
    if (hostFullscreen) {
      host.post({ type: 'fullscreen', on: false });
      hostFullscreen = false;
      applyFullscreenUi(false);
    }
    // Like a mini player: the library opens while the video carries on
    // playing, and the floating bar at the bottom holds its transport.
    clearIdle();
    body.classList.remove('view-player');
    body.classList.add('view-home');
    updateNotch();
    sendState();
    if (library && library.onShowHome) library.onShowHome();
  }

  if (homeBtn) homeBtn.addEventListener('click', backToHome);

  function dragHasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt || !dt.types) return false;
    for (let i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === 'Files') return true;
    }
    return false;
  }

  function setDragging(on) {
    if (on) {
      body.classList.add('dragging');
      clearIdle();
    } else {
      dragDepth = 0;
      body.classList.remove('dragging');
      bumpActivity();
    }
  }

  window.addEventListener('dragenter', (e) => {
    if (!inPlayerView() || !dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    setDragging(true);
  });

  window.addEventListener('dragover', (e) => {
    if (!inPlayerView() || !dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!body.classList.contains('dragging')) setDragging(true);
  });

  window.addEventListener('dragleave', (e) => {
    if (!inPlayerView() || !dragHasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragging(false);
  });

  window.addEventListener('drop', (e) => {
    if (!inPlayerView() || !dragHasFiles(e)) return;
    e.preventDefault();
    setDragging(false);
    if (library) {
      library.handlePlayerDrop(e.dataTransfer);
    } else {
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        enterPlayerView();
        playFile(file, file.name, true);
      }
    }
  });

  window.addEventListener('blur', () => {
    if (inPlayerView() && body.classList.contains('dragging')) setDragging(false);
  });

  // ---- fullscreen ---------------------------------------------------------

  function toggleFullscreen() {
    if (host) {
      // The desktop pill's window handles fullscreen itself; ask it and wait for the echo.
      host.post({ type: 'fullscreen', on: !hostFullscreen });
      bumpActivity();
      return;
    }
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (!req) {
      showToast('Fullscreen is not supported here');
      return;
    }
    const p = req.call(stage);
    if (p && p.catch) p.catch(() => showToast('Fullscreen is not available'));
  }

  fsBtn.addEventListener('click', toggleFullscreen);

  document.addEventListener('fullscreenchange', () => {
    const on = !!document.fullscreenElement;
    applyFullscreenUi(on);
    bumpActivity();
  });

  // ---- keyboard -----------------------------------------------------------

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyM') {
      if (host) {
        e.preventDefault();
        if (!e.repeat) collapseToPill();
      }
      return;
    }
    if (!inPlayerView()) return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const code = e.code;
    const tag = document.activeElement && document.activeElement.tagName;
    const onButton = tag === 'BUTTON';

    switch (code) {
      case 'Space':
      case 'KeyK':
        if (code === 'Space' && onButton) return; // let the focused button take Space
        e.preventDefault();
        if (!e.repeat) togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        nudge(e.shiftKey ? -10 : -5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        nudge(e.shiftKey ? 10 : 5);
        break;
      case 'ArrowUp':
        e.preventDefault();
        setVolume((video.muted ? 0 : video.volume) + 0.05);
        break;
      case 'ArrowDown':
        e.preventDefault();
        setVolume((video.muted ? 0 : video.volume) - 0.05);
        break;
      case 'KeyM':
        if (!e.repeat) toggleMute();
        break;
      case 'KeyR':
        if (!e.repeat) toggleRepeat();
        break;
      case 'KeyF':
        e.preventDefault();
        if (!e.repeat) toggleFullscreen();
        break;
      case 'KeyO':
        e.preventDefault();
        if (!e.repeat) {
          if (library) library.pickFiles({ playFirst: true });
        }
        break;
      case 'Escape':
        if (host) {
          e.preventDefault();
          if (!e.repeat) {
            if (hostFullscreen) host.post({ type: 'fullscreen', on: false });
            else collapseToPill();
          }
        } else if (!e.repeat) {
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          else backToHome();
        }
        break;
      case 'Home':
        e.preventDefault();
        nudge(-Math.max(durationOf(), 0));
        break;
      case 'End':
        e.preventDefault();
        nudge(Math.max(durationOf(), 0));
        break;
      default:
        break;
    }
    bumpActivity();
  });

  // ---- auto-hide controls -------------------------------------------------

  function clearIdle() {
    clearTimeout(idleTimer);
    idleTimer = 0;
    body.classList.remove('idle');
  }

  function bumpActivity() {
    body.classList.remove('idle');
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = 0;
    }
    if (!inPlayerView() || !isPlaying() || isSeeking || hoveringDock || body.classList.contains('dragging')) return;
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (inPlayerView() && isPlaying() && !isSeeking && !hoveringDock && !body.classList.contains('dragging') && !document.hidden) {
        body.classList.add('idle');
      }
    }, 2500);
  }

  dock.addEventListener('pointerenter', () => {
    hoveringDock = true;
    bumpActivity();
  });

  dock.addEventListener('pointerleave', () => {
    hoveringDock = false;
    bumpActivity();
  });

  window.addEventListener('pointermove', (e) => {
    if (!inPlayerView()) return;
    const x = e.clientX, y = e.clientY;
    const dr = dock.getBoundingClientRect();
    const over = x >= dr.left - 14 && x <= dr.right + 14 && y >= dr.top - 14 && y <= dr.bottom + 14;
    if (over) {
      const nx = (x - (dr.left + dr.width / 2)) / Math.max(dr.width / 2, 1);
      const ny = (y - (dr.top + dr.height / 2)) / Math.max(dr.height / 2, 1);
      let tx = BASE_LX * 0.35 + nx * 0.9 * 0.65;
      let ty = BASE_LY * 0.35 + (ny * 0.7 - 0.35) * 0.65;
      const l = Math.hypot(tx, ty) || 1;
      lightTargetX = tx / l;
      lightTargetY = ty / l;
    } else {
      lightTargetX = BASE_LX;
      lightTargetY = BASE_LY;
    }
    bumpActivity();
  }, { passive: true });

  document.documentElement.addEventListener('pointerleave', () => {
    lightTargetX = BASE_LX;
    lightTargetY = BASE_LY;
  });

  window.addEventListener('pointerdown', bumpActivity, { passive: true });
  window.addEventListener('wheel', bumpActivity, { passive: true });
  window.addEventListener('resize', () => bumpActivity());

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) bumpActivity();
  });

  window.addEventListener('pagehide', () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });

  // ---- the liquid glass overlay (WebGL) -----------------------------------

  const VERT_SRC = `
    attribute vec2 aPos;
    void main() {
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const FRAG_SRC = `
    precision highp float;

    uniform vec2  uRes;       // canvas size in device pixels
    uniform vec2  uCss;       // canvas size in CSS pixels
    uniform vec4  uVideoRect; // the video's contain-fit rect inside the stage, CSS px
    uniform vec4  uShape[8];  // every glass button: centre x,y and half extents x,y, CSS px
    uniform int   uShapeN;    // how many entries of uShape are in use
    uniform vec4  uPlay;      // play circle centre x,y and radius, CSS px
    uniform vec2  uLight;     // light direction, unit
    uniform float uPulse;     // 0..1 while a click ripple is alive, < 0 otherwise
    uniform float uTime;
    uniform sampler2D uVideo;

    const float TAU = 6.28318530718;
    const int MAX_SHAPES = 8;

    float sq(float x) { return x * x; }

    vec3 grab(vec2 css) {
      vec2 uv = (css - uVideoRect.xy) / uVideoRect.zw;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec3(0.0);
      return texture2D(uVideo, uv).rgb;
    }

    vec3 film(float x) {
      return 0.5 + 0.5 * cos(TAU * (x + vec3(0.0, 0.33, 0.62)));
    }

    float lens(float t) {
      return 1.0 - sqrt(max(1.0 - t * t, 0.0));
    }

    float sdRoundBox(vec2 p, vec2 b, float r, out vec2 n) {
      vec2 q = abs(p) - b + r;
      vec2 m = max(q, 0.0);
      float l = length(m);
      if (l > 1e-4) n = sign(p) * m / l;
      else n = q.x > q.y ? vec2(sign(p.x), 0.0) : vec2(0.0, sign(p.y));
      return l + min(max(q.x, q.y), 0.0) - r;
    }

    // Refract + chromatic split + disk blur, all read from the video.
    // Kept subtle so the glass feels like a thin pane, not a heavy lens.
    vec3 refraction(vec2 at, vec2 off, float radius) {
      vec2 oR = off * 0.85;
      vec2 oG = off;
      vec2 oB = off * 1.08;
      vec3 acc = vec3(grab(at + oR).r, grab(at + oG).g, grab(at + oB).b);
      float w = 1.0;
      for (int i = 0; i < 5; i++) {
        float a = float(i) * 2.51327 + 0.5;
        float k = sqrt((float(i) + 0.5) / 5.0);
        vec2 d = radius * k * vec2(cos(a), sin(a));
        acc += vec3(grab(at + d + oR).r, grab(at + d + oG).g, grab(at + d + oB).b);
        w += 1.0;
      }
      return acc / w;
    }

    float pulseWave(vec2 p) {
      if (uPulse < 0.0) return 0.0;
      float pr = uPulse * 170.0;
      float d = length(p - uPlay.xy);
      return exp(-sq((d - pr) / 18.0)) * (1.0 - uPulse);
    }

    vec4 glassPart(vec2 p, float sd, vec2 n, float edgeW, float maxRefr,
                   float frostBase, float frostEdge, float dim,
                   float localY, float halfH, float stripX) {
      float cov = 1.0 - smoothstep(-0.8, 0.8, sd);
      if (cov <= 0.0) return vec4(0.0);

      // 0 at the rim, 1 at the middle: how strongly the glass bends light here.
      float t = clamp(1.0 + sd / edgeW, 0.0, 1.0);
      float wave = pulseWave(p);
      vec2 fromPlay = p - uPlay.xy;
      vec2 dir = fromPlay / max(length(fromPlay), 1e-3);
      vec2 off = -n * lens(t) * maxRefr * 0.85 + dir * wave * 7.0;

      float r = frostBase + frostEdge * t * t * t;
      vec3 col = refraction(p, off, r);
      col = col * dim + 0.012;
      col += vec3(wave * 0.10);

      vec2 nd = dot(n, n) > 1e-6 ? n : vec2(0.0, -1.0);
      float L = dot(nd, uLight);
      float filmMix = 0.08 * pow(t, 4.0);
      col = mix(col, film(atan(nd.y, nd.x) / TAU + stripX * 0.0012 + uTime * 0.018), filmMix);

      // the rim: a hairline highlight, a soft inner glow and a top sheen.
      float hair = clamp(1.0 - abs(sd + 1.0) / 1.25, 0.0, 1.0);
      float up = max(L, 0.0);
      float spec = hair * (0.09 + 0.30 * L * L);
      spec += t * t * t * (0.018 + 0.07 * up * up);
      float sheen = clamp(1.0 - (localY + halfH) / (halfH * 1.5), 0.0, 1.0);
      spec += 0.035 * sheen * sheen;
      col += vec3(spec);
      col -= 0.04 * t * t * max(-L, 0.0);

      col = clamp(col, 0.0, 1.0);
      return vec4(col * cov, cov);
    }

    void main() {
      vec2 p = vec2(gl_FragCoord.x / uRes.x * uCss.x,
                    (1.0 - gl_FragCoord.y / uRes.y) * uCss.y);

      vec4 acc = vec4(0.0);
      float shadowA = 0.0;

      // Every control (timeline pill, play, repeat and the top-bar chips) is
      // one rounded box in uShape and goes through the same glass.
      for (int i = 0; i < MAX_SHAPES; i++) {
        if (i < uShapeN) {
          vec4 sh = uShape[i];
          vec2 bP = sh.zw;
          vec2 rel = p - sh.xy;
          if (abs(rel.x) < bP.x + 64.0 && abs(rel.y) < bP.y + 64.0) {
            float m = min(bP.x, bP.y);
            vec2 n;
            float sd = sdRoundBox(rel, bP, m, n);
            vec2 nTmp;
            float sdS = sdRoundBox(rel - vec2(0.0, 7.0), bP, m, nTmp);
            float x = max(sdS + 3.0, 0.0);
            shadowA = max(shadowA, 0.20 * exp(-x * x / 95.0) + 0.08 * exp(-x * x / 480.0));
            vec4 g = glassPart(p, sd, n, m * 0.80, m * 1.10, 1.35, 1.55, 0.82,
                               rel.y, bP.y, rel.x);
            acc = acc + g * (1.0 - acc.a);
          }
        }
      }

      float cov = clamp(acc.a, 0.0, 1.0);
      float sh = shadowA * (1.0 - cov);
      gl_FragColor = vec4(acc.rgb, cov + sh);
    }
  `;

  function createGlass() {
    if (!canvas) return null;
    let gl = null;
    try {
      gl = canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
    } catch (err) {
      gl = null;
    }
    if (!gl) return null;

    let failed = false;

    function fail(err) {
      if (failed) return;
      failed = true;
      if (err) console.warn('[Velo] glass overlay disabled:', err && err.message ? err.message : err);
      body.classList.add('no-gl');
    }

    function compile(type, src) {
      const sh = gl.createShader(type);
      if (!sh) throw new Error('could not create shader');
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh);
        gl.deleteShader(sh);
        throw new Error('shader compile failed: ' + log);
      }
      return sh;
    }

    let prog, tex;
    try {
      const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
      prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.bindAttribLocation(prog, 0, 'aPos');
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('program link failed: ' + gl.getProgramInfoLog(prog));
      }

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));

      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, 'uVideo'), 0);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
    } catch (err) {
      fail(err);
      return null;
    }

    const U = {};
    ['uRes', 'uCss', 'uVideoRect', 'uPlay', 'uLight', 'uPulse', 'uTime', 'uShapeN'].forEach((name) => {
      U[name] = gl.getUniformLocation(prog, name);
    });
    U.uShape = gl.getUniformLocation(prog, 'uShape[0]');
    const shapeBuf = new Float32Array(8 * 4);
    const glassEls = [pill, playBtn, muteBtn, repeatBtn, homeBtn, brandChip, fsBtn];

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      fail(new Error('context lost'));
    });

    const startTime = performance.now();
    let lastVideoTime = -1;
    let lastReadyState = -1;
    let lightX = BASE_LX;
    let lightY = BASE_LY;

    // a new source may start at the same time/readyState as the old one
    function forgetFrame() {
      lastVideoTime = -1;
      lastReadyState = -1;
    }
    video.addEventListener('loadstart', forgetFrame);
    video.addEventListener('emptied', forgetFrame);

    function uploadFrame() {
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
      const t = video.currentTime;
      if (t === lastVideoTime && video.readyState === lastReadyState) return true;
      try {
        // clear any stale GL error so we can catch upload failures (e.g. tainted file:// video)
        for (let guard = 0; guard < 8 && gl.getError() !== gl.NO_ERROR; guard++) { /* drain */ }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        const err = gl.getError();
        if (err !== gl.NO_ERROR) throw new Error('video upload failed (GL error ' + err + ')');
      } catch (err) {
        fail(err);
        return false;
      }
      lastVideoTime = t;
      lastReadyState = video.readyState;
      return true;
    }

    function resizeCanvas() {
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (!cw || !ch) return null;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(cw * dpr));
      const h = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      return { cw, ch };
    }

    function render(now, dt) {
      if (failed) return;
      const size = resizeCanvas();
      if (!size || !uploadFrame()) return;

      const pr = pill.getBoundingClientRect();
      const br = playBtn.getBoundingClientRect();
      if (pr.width < 2 || br.width < 2) return;

      const { cw, ch } = size;
      const vw = video.videoWidth || 16;
      const vh = video.videoHeight || 9;
      const fit = Math.min(cw / vw, ch / vh);
      const rw = vw * fit;
      const rh = vh * fit;
      const rx = (cw - rw) * 0.5;
      const ry = (ch - rh) * 0.5;

      // ease the light toward the pointer
      const k = 1 - Math.exp(-dt * 9);
      lightX += (lightTargetX - lightX) * k;
      lightY += (lightTargetY - lightY) * k;
      const ll = Math.hypot(lightX, lightY) || 1;
      lightX /= ll;
      lightY /= ll;

      let pulse = -1;
      if (pulseStart > 0) {
        const p = (now - pulseStart) / 850;
        if (p >= 1) pulseStart = 0;
        else pulse = p;
      }

      let shapeN = 0;
      for (let i = 0; i < glassEls.length && shapeN < 8; i++) {
        const el = glassEls[i];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const o = shapeN * 4;
        shapeBuf[o] = r.left + r.width * 0.5;
        shapeBuf[o + 1] = r.top + r.height * 0.5;
        shapeBuf[o + 2] = r.width * 0.5;
        shapeBuf[o + 3] = r.height * 0.5;
        shapeN++;
      }
      if (!shapeN) return;

      gl.useProgram(prog);
      gl.uniform2f(U.uRes, canvas.width, canvas.height);
      gl.uniform2f(U.uCss, cw, ch);
      gl.uniform4f(U.uVideoRect, rx, ry, rw, rh);
      gl.uniform4fv(U.uShape, shapeBuf);
      gl.uniform1i(U.uShapeN, shapeN);
      gl.uniform4f(U.uPlay, br.left + br.width * 0.5, br.top + br.height * 0.5, Math.min(br.width, br.height) * 0.5, 0);
      gl.uniform2f(U.uLight, lightX, lightY);
      gl.uniform1f(U.uPulse, pulse);
      gl.uniform1f(U.uTime, (now - startTime) / 1000);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    return { render, fail };
  }

  // ---- one frame loop for timeline + glass --------------------------------

  let lastTick = performance.now();

  function tick(now) {
    requestAnimationFrame(tick);
    const dt = Math.min(Math.max((now - lastTick) / 1000, 0), 0.1);
    lastTick = now;

    if (!isSeeking && isPlaying()) updateTimeline();
    if (body.classList.contains('view-home')) updateNotch();

    if (glass && inPlayerView() && !document.hidden && body.classList.contains('ready') && !body.classList.contains('idle')) {
      glass.render(now, dt);
    }
  }

  // ---- boot ---------------------------------------------------------------

  function initHost() {
    if (!host) return;
    body.classList.add('host');
    host.listen((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'cmd') {
        if (!hasMedia()) return;
        switch (msg.name) {
          case 'toggle': togglePlay(); break;
          case 'play': if (!isPlaying()) togglePlay(); break;
          case 'pause': if (isPlaying()) togglePlay(); break;
          case 'seek': seekToTime(Number(msg.posMs) / 1000); break;
          case 'seekBy': nudge(Number(msg.delta) || 0); sendState(); break;
          default: break;
        }
      } else if (msg.type === 'fullscreen') {
        hostFullscreen = !!msg.on;
        applyFullscreenUi(hostFullscreen);
        updateTimeline(true);
        bumpActivity();
      }
    });
    sendState();
    setInterval(() => { if (hasMedia() && isPlaying()) sendState(); }, 500);
  }

  syncPlaying();
  syncMute();
  applyRepeat();
  updateTimeline(true);
  initHost();

  glass = createGlass();
  if (!glass) body.classList.add('no-gl');

  if (library) {
    library.init({
      onOpen: openLibraryItem,
      toast: showToast,
    });
  }

  requestAnimationFrame(tick);
})();
