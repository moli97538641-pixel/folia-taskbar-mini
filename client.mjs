// This file runs in Folia's main window. Only the cover and lyric offsets
// require read-only legacy internals; controls and lyrics use public services.
import { normalizeLines } from './view/timeline.mjs';
import { appearanceFromSettings, lyricSettings } from './view/appearance.mjs';

export default function activate(folium) {
  if (typeof navigator !== 'undefined' && !/Windows/i.test(navigator.userAgent)) return () => {};
  let disposed = false;
  let pending = null;
  let sending = false;
  let dirtyLyrics = true;
  let rawLyrics = null;
  let songKey = null;
  let last = {};
  let lastSentAt = 0;
  let coverSource = null;
  let coverVersion = 0;
  let coverAbort = null;
  let coverData = null;
  const releases = [];
  let policy = null;
  const hostContext = () => ({ url: window.location.href, hidden: Boolean(policy?.hidden), active: policy?.active ?? null, visibility: document.visibilityState, focused: document.hasFocus() });
  const keyOf = song => song ? `${song.source ?? ''}:${song.id ?? song.ref ?? song.title}` : '';

  async function flush() {
    if (sending || disposed) return;
    sending = true;
    try {
      while (pending && !disposed) {
        const patch = pending;
        pending = null;
        try { await folium.rpc.call('snapshot', patch); }
        catch { /* The next heartbeat retries after a main-window reload. */ }
      }
    } finally { sending = false; }
  }
  function send(patch) {
    if (disposed) return;
    pending = { ...pending, ...patch };
    void flush();
  }
  let stores = null;
  try { stores = folium.internals?.stores ?? null; }
  catch { /* Basic playback and lyric display also work without internals. */ }

  async function resolveCover(url, revision) {
    // Blob URLs belong to the host renderer's origin. Materialize a small
    // image there before sending it to the separate file:// overlay window.
    if (!url?.startsWith('blob:')) return url;
    const controller = new AbortController();
    coverAbort = controller;
    const response = await fetch(url, { signal: controller.signal });
    const blob = await response.blob();
    if (disposed || revision !== coverVersion) return null;
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 128;
      canvas.height = 128;
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0, 128, 128);
      return canvas.toDataURL('image/png');
    } finally { bitmap.close(); }
  }
  function updateCover(url) {
    if (url === coverSource) return;
    coverSource = url;
    const revision = ++coverVersion;
    coverAbort?.abort();
    coverData = null;
    send({ coverUrl: null });
    void resolveCover(url, revision).then((resolved) => {
      if (disposed || revision !== coverVersion) return;
      coverData = resolved || null;
      send({ coverUrl: coverData });
    }).catch((error) => {
      if (!disposed && revision === coverVersion && error?.name !== 'AbortError') {
        folium.log.warn('封面读取失败，将显示默认封面。');
      }
    });
  }
  function getCover(state, internal) {
    if (!state.song) return null;
    const display = internal?.transitionDisplay;
    const raw = display?.song || internal?.currentSong;
    // An old cached cover can remain briefly while changing tracks.
    const matches = raw && (state.song.id == null || String(raw.id) === String(state.song.id));
    if (matches) {
      const cover = display?.coverUrl || internal.cachedCoverUrl || raw.album?.coverUrl || raw.coverUrl || raw.picUrl;
      if (typeof cover === 'string' && cover) return cover;
    }
    try { return folium.omni?.describeSong?.(state.song)?.coverUrl || null; }
    catch { return null; }
  }
  function refresh(wakeId = null) {
    if (disposed) return;
    try {
      const state = folium.playback.getState();
      const internal = stores?.playback?.getState?.();
      const nextKey = keyOf(state.song);
      const changedSong = songKey !== nextKey;
      if (changedSong) {
        songKey = nextKey;
        dirtyLyrics = true;
        rawLyrics = null;
        coverSource = undefined;
      }
      const currentRawLyrics = internal?.transitionDisplay?.lyrics || internal?.lyrics;
      if (currentRawLyrics !== rawLyrics) { rawLyrics = currentRawLyrics; dirtyLyrics = true; }
      const forced = typeof wakeId === 'string';
      const patch = {};
      if (forced) dirtyLyrics = true;
      const metadata = {
        songKey: nextKey,
        title: state.song?.title || '',
        artist: state.song?.artist || '',
        state: state.state || 'stopped',
        position: Number.isFinite(state.position) ? state.position : 0,
        duration: Number.isFinite(state.duration) ? state.duration : 0,
        offsetMs: (Number(internal?.lyricTimelineOffsetMs) || 0)
          + (Number(stores?.lyricSettings?.getState?.()?.globalLyricTimelineOffsetMs) || 0),
      };
      for (const [key, value] of Object.entries(metadata)) if (forced || last[key] !== value) patch[key] = value;
      last = metadata;
      if (dirtyLyrics) {
        const lines = state.song ? folium.lyrics.getLines() : [];
        patch.lines = normalizeLines(lines);
        dirtyLyrics = false;
      }
      const now = Date.now();
      if (Object.keys(patch).length || state.state === 'playing' || now - lastSentAt >= 1000) {
        lastSentAt = now;
        // Always pair a timestamp with its exact playback position.
        send({ ...patch, position: metadata.position, state: metadata.state, capturedAt: now, connected: true, hostContext: hostContext(), ...(forced ? { wakeId, coverUrl: changedSong ? null : coverData } : {}) });
      }
      updateCover(getCover(state, internal));
    } catch (error) {
      // Startup can precede the host's playback action registration. Polling
      // retries; logging once avoids flooding Folia's log on every tick.
      if (!last.errorLogged) { folium.log.warn('等待播放器接口就绪。', String(error)); last.errorLogged = true; }
    }
  }
  const reportPolicy = value => { if (value && typeof value.active === 'boolean') { policy = { active: value.active, hidden: Boolean(value.hidden) }; send({ hostContext: hostContext() }); } };
  // Real focus notification is separate from the periodic heartbeat.
  const reportFocus = () => { if (document.hasFocus() && document.visibilityState === 'visible') send({ hostContext: hostContext(), foregroundEvent: true, foregroundAt: Date.now() }); };
  window.addEventListener('focus', reportFocus);
  releases.push(() => window.removeEventListener('focus', reportFocus));
  try {
    const electron = window.electron;
    const off = electron?.onBackgroundThrottlingChanged?.(reportPolicy);
    if (typeof off === 'function') releases.push(off);
    electron?.getBackgroundThrottlingState?.().then(reportPolicy).catch(() => {});
  } catch {}
  releases.push(folium.rpc.on('wake', ({ id } = {}) => { if (typeof id === 'string' && id.length <= 64) refresh(id); }));
  releases.push(folium.rpc.on('control', ({ action, position, songKey: expectedKey } = {}) => {
    if (disposed || !['previous', 'toggle', 'next', 'seek'].includes(action)) return;
    try {
      let result;
      if (action === 'seek') {
        const state = folium.playback.getState();
        // A song can change between mouse-down and release, or while RPC is in flight.
        if (!expectedKey || keyOf(state.song) !== expectedKey || !Number.isFinite(position)
          || !Number.isFinite(state.duration) || state.duration <= 0) return;
        result = folium.playback.seek(Math.max(0, Math.min(state.duration, position)));
      } else result = folium.playback[action]();
      Promise.resolve(result).then(() => refresh()).catch((error) => folium.log.warn('播放控制失败。', String(error)));
    } catch (error) { folium.log.warn('播放控制失败。', String(error)); }
  }));
  for (const name of ['playback.songChanged', 'lyrics.loaded', 'playback.stateChanged', 'playback.seeked']) {
    releases.push(folium.events.on(name, () => {
      if (name === 'lyrics.loaded' || name === 'playback.songChanged') dirtyLyrics = true;
      refresh();
    }));
  }
  const appearanceSection = folium.registries.settingsSections.register({
    id: 'lyrics-appearance', label: { 'zh-CN': '任务栏歌词外观' },
    description: { 'zh-CN': '可调整歌词字体、字号、加粗、字距、上下偏移和颜色，进度条跟随高亮色；也可设置整个插件最大宽度、调整歌曲信息最大宽度、曲名、歌手与按钮位置；时间文字保持原样。更改立即生效。' },
    settings: lyricSettings,
  });
  const syncAppearance = () => send({ appearance: appearanceFromSettings(appearanceSection.settings.get()) });
  releases.push(appearanceSection.settings.onChange(syncAppearance));
  releases.push(() => appearanceSection.unregister());
  syncAppearance();
  refresh();
  const poll = setInterval(refresh, 250);
  return () => {
    if (disposed) return;
    disposed = true;
    ++coverVersion;
    coverAbort?.abort();
    clearInterval(poll);
    releases.forEach((release) => { try { release(); } catch {} });
    pending = null;
    void folium.rpc.call('snapshot', { connected: false }).catch(() => {});
  };
}
