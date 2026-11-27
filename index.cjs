'use strict';

const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { createSleepState } = require('./sleep-state.cjs');
const { app, BrowserWindow, screen, ipcMain, nativeTheme, nativeImage } = require('electron');
const { createTaskbarReader } = require('./native.cjs');
const { createLayoutTracker, normalizeMaxWidth } = require('./layout.cjs');
const { readGeometry, frameForSurface, hitAction, hitReveal, seekFraction } = require('./pixels.cjs');

const PREFIX = 'folia-taskbar-mini';
const ACTIONS = new Set(['previous', 'toggle', 'next', 'wake']);

module.exports = function activate(api) {
  if (process.platform !== 'win32') {
    api.log.info('任务栏迷你播放器仅支持 Windows。');
    return () => {};
  }
  const reader = createTaskbarReader({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, log: api.log });
  if (!reader?.host || typeof reader.createDisplay !== 'function') {
    api.log.warn('无法安全嵌入 Windows 任务栏，任务栏窗口未启动。');
    return () => {};
  }
  const entryPath = path.join(__dirname, 'view', 'index.html');
  const entryUrl = pathToFileURL(entryPath).href;
  let win = null;
  let nativeDisplay = null;
  let stopped = false;
  let ready = false;
  let retry = null;
  let repairTimer = null;
  let layer = null;
  let currentLayout = null;
  let physicalBounds = null;
  let geometry = null;
  let rawFrame = null;
  let contentSize = null;
  let pressed = null;
  let pointerState = '';
  let hoverAction = null;
  let groupHover = false;
  let drag = null;
  let dragTimer = null;
  let pendingSeek = null;
  let lastPlacementAt = 0;
  const layouts = createLayoutTracker();
  let lastSnapshotAt = 0;
  let hadSong = false;
  let lastActionAt = 0;
  let snapshot = { connected: false, songKey: '', title: '', artist: '', coverUrl: null, state: 'stopped', position: 0, duration: 0, offsetMs: 0, lines: [], capturedAt: Date.now() };

  const sleep = createSleepState();
  let host = null, hostPolicy = null, clientContext = null, override = null, wasForeground = false;
  let hostMissingLogged = false;
  let coverClickPending = false, coverSecondPress = false, coverClickTimer = null;
  let lastCoverCanOpen = false;
  function canOpenCover() {
    if (stopped || sleep.locked || sleep.request || !snapshot.connected || !snapshot.songKey
      || Date.now() - lastSnapshotAt > 5000 || !host) return false;
    try {
      return !host.isDestroyed() && !host.webContents.isDestroyed()
        && (host.isMinimized() || !host.isVisible() || !host.isFocused());
    } catch { return false; }
  }
  function resetCoverClick() {
    clearTimeout(coverClickTimer); coverClickTimer = null;
    coverClickPending = coverSecondPress = false;
    if (pressed === 'open-cover') pressed = null;
  }
  function openFolia() {
    if (!canOpenCover()) return;
    const target = findHost();
    if (!target || target !== host) return;
    try {
      if (target.isMinimized()) target.restore();
      if (!target.isVisible()) target.show();
      target.focus();
      send();
    } catch (error) { api.log.warn('打开 Folia 主窗口失败。', String(error)); }
  }
  let lastProbe = 0;
  let iconUrl = (() => {
    for (const filename of [path.join(app.getAppPath(), 'build', 'icon.png'), path.join(process.resourcesPath, 'icon.png')]) {
      try { const image = nativeImage.createFromPath(filename); if (!image.isEmpty()) return image.resize({ width: 64, height: 64 }).toDataURL(); } catch {}
    }
    return null;
  })();
  if (!iconUrl && typeof app.getFileIcon === 'function') {
    Promise.resolve(app.getFileIcon(process.execPath, { size: 'large' })).then(image => {
      if (!stopped && image && !image.isEmpty()) { iconUrl = image.toDataURL(); send(); }
    }).catch(() => {});
  }
  // Match the shipped main entry, not other mods, remote control or export windows.
  function findHost() {
    // The client entry is mounted only in Folia's main renderer. Its reported
    // exact page URL disambiguates packaged paths, including custom installs.
    const candidates = BrowserWindow.getAllWindows().filter(w => {
      try {
        if (w === win || w.isDestroyed() || w.webContents.isDestroyed()) return false;
        const url = new URL(w.webContents.getURL());
        if ([...url.searchParams.keys()].some(k => k !== 'splash')) return false;
        const mainEntry = url.protocol === 'file:' && /\/dist\/index\.html$/i.test(decodeURIComponent(url.pathname));
        const devEntry = url.origin === 'http://localhost:3000' && url.pathname === '/';
        const exact = clientContext?.url === url.href;
        if (!mainEntry && !devEntry && !exact) return false;
        const packaged = mainEntry && path.resolve(fileURLToPath(url)).toLowerCase() === path.resolve(app.getAppPath(), 'dist', 'index.html').toLowerCase();
        return exact || packaged || devEntry && (process.env.ELECTRON_DEV === 'true' || process.env.NODE_ENV === 'development');
      } catch { return false; }
    });
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && clientContext?.url) {
      const exact = candidates.filter(w => w.webContents.getURL() === clientContext.url);
      if (exact.length === 1) return exact[0];
    }
    return null;
  }
  function getThrottle(w) {
    try {
      const wc = w?.webContents;
      if (typeof wc?.getBackgroundThrottling === 'function') return wc.getBackgroundThrottling();
      return typeof wc?.backgroundThrottling === 'boolean' ? wc.backgroundThrottling : null;
    } catch { return null; }
  }
  function restoreThrottle() {
    const old = override; override = null;
    if (!old || old.window.isDestroyed() || old.window.webContents.isDestroyed()) return;
    // The host may have disabled the option or stood down while our lease was active.
    if (hostPolicy?.active === false) return;
    try { if (getThrottle(old.window) === false) old.window.webContents.setBackgroundThrottling(old.previous); }
    catch (error) { api.log.warn('恢复后台节流失败。', String(error)); }
  }
  function requestWake(background) {
    if (!sleep.locked || sleep.request) return;
    if (!host || host.isDestroyed()) host = findHost();
    if (background && !host) { api.log.warn('无法定位 Folia 主窗口，未强制改变其他窗口节流。'); send(); return; }
    const previous = getThrottle(host);
    // The icon can also be clicked just as Folia becomes visible or the host policy changes.
    const temporary = Boolean(background && host && (host.isMinimized() || !host.isVisible()) && previous === true);
    if (background && previous == null) { api.log.warn('无法确认主窗口节流状态，未修改节流设置。'); }
    const id = sleep.begin(Date.now(), temporary);
    if (!id) return;
    try {
      if (temporary) {
        override = { window: host, previous };
        host.webContents.setBackgroundThrottling(false);
      }
      api.rpc.send('wake', { id });
      lastProbe = Date.now();
    } catch (error) {
      sleep.cancel(); restoreThrottle(); api.log.warn('后台唤醒请求失败。', String(error));
    }
    send();
  }
  function checkSleep(now = Date.now(), foregroundEvent = false) {
    const target = findHost();
    // A temporary lookup miss must not clear an existing live host or wake lease.
    if (target && target !== host) {
      restoreThrottle(); sleep.cancel(); host = target; wasForeground = false;
    } else if (host?.isDestroyed()) {
      restoreThrottle(); sleep.cancel(); host = null; wasForeground = false;
    }
    const hidden = host ? host.isMinimized() || !host.isVisible() : Boolean(clientContext?.hidden || clientContext?.visibility === 'hidden');
    const foreground = host ? !hidden && host.isFocused() : Boolean(foregroundEvent && clientContext?.focused && clientContext?.visibility === 'visible');
    const actual = getThrottle(host);
    const enabled = override ? hostPolicy?.active !== false : (actual === true || hostPolicy?.active === true);
    if (!host && hidden && !hostMissingLogged) { hostMissingLogged = true; api.log.warn('等待状态使用客户端窗口信息辅助判定，暂未定位主窗口。'); }
    if (host) hostMissingLogged = false;
    if (foreground && sleep.locked && (!wasForeground || (!sleep.request && now - lastProbe >= 8000))) requestWake(false);
    wasForeground = foreground;
    const oldRequest = sleep.request;
    const change = sleep.tick({ now, hidden, foreground, enabled, paused: snapshot.state !== 'playing', stale: lastSnapshotAt > 0 && now - lastSnapshotAt > 5000 });
    if (change === 'restore') restoreThrottle();
    if (change || oldRequest !== sleep.request) {
      if (sleep.locked) { finishDrag(false); pendingSeek = null; api.log.info('任务栏等待状态已锁定，普通后台快照不会解除。'); }
      send();
    }
    if (sleep.request && now - lastProbe >= 1000) {
      lastProbe = now;
      try { api.rpc.send('wake', { id: sleep.request.id }); } catch {}
    }
  }
  // Once a previously available background-paused player loses its data, the
  // waiting view must be latched BEFORE publishing it or accepting recovery.
  // The native window is authoritative; renderer visibility is only a fallback.
  function latchUnavailable(reason, value = snapshot) {
    if (!hadSong || sleep.locked || sleep.request || value.state === 'playing') return false;
    let hidden = null;
    try { if (host && !host.isDestroyed()) hidden = host.isMinimized() || !host.isVisible(); } catch {}
    if (hidden === null && clientContext) {
      if (clientContext.hidden || clientContext.visibility === 'hidden') hidden = true;
      else if (clientContext.focused && clientContext.visibility === 'visible') hidden = false;
    }
    if (hidden === false) return false;
    const actual = getThrottle(host);
    // A temporary runtime override is not an opt-out. A positive host policy
    // also takes precedence over a transient false runtime reading.
    const enabled = Boolean(override || actual === true || hostPolicy?.active === true);
    const disabled = !enabled && (actual === false || hostPolicy?.active === false);
    if (disabled || (hidden === null && reason !== 'heartbeat timeout')) return false;
    if (!sleep.forceLock()) return false;
    restoreThrottle(); sleep.cancel();
    finishDrag(false); pendingSeek = null;
    api.log.info(`任务栏后台等待已锁定：${reason}；普通快照不会解除。`);
    return true;
  }
  const onHostFocus = (_event, focused) => { if (focused === host || focused === findHost()) checkSleep(); };
  app.on('browser-window-focus', onHostFocus);

  const dark = () => nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ?? nativeTheme.shouldUseDarkColors;
  const send = (patch = snapshot) => {
    if (!stopped && ready && win && !win.isDestroyed()) {
      if (!snapshot.connected || !snapshot.songKey) latchUnavailable('background snapshot unavailable');
      const optimistic = pendingSeek ? { position: pendingSeek.position, capturedAt: pendingSeek.capturedAt } : {};
      lastCoverCanOpen = canOpenCover();
      if (!lastCoverCanOpen && (coverClickPending || pressed === 'open-cover')) { resetCoverClick(); publishPointer(); }
      win.webContents.send(`${PREFIX}:state`, { ...patch, ...optimistic, connected: snapshot.connected && !sleep.locked, sleepLocked: sleep.locked, waking: Boolean(sleep.request), foliaIcon: iconUrl, coverCanOpen: lastCoverCanOpen, coverDoubleClickMs: nativeDisplay?.doubleClickTime?.() || 500, dark: dark() });
    }
  };
  const requestRepair = () => {
    if (stopped || repairTimer !== null) return;
    repairTimer = setTimeout(() => {
      repairTimer = null;
      place();
    }, 0);
  };
  const place = (refreshLayout = false) => {
    if (stopped || !ready || !layer || !win || win.isDestroyed()) return;
    const display = screen.getPrimaryDisplay();
    if (refreshLayout || Date.now() - lastPlacementAt >= 1000) {
      lastPlacementAt = Date.now();
      const geometry = reader.read((rect) => screen.screenToDipRect(null, rect));
      currentLayout = layouts.update(display, geometry, lastPlacementAt, snapshot.appearance?.maxPluginWidth);
    }
    const nextBounds = currentLayout ? screen.dipToScreenRect(null, currentLayout) : null;
    const changed = JSON.stringify(nextBounds) !== JSON.stringify(physicalBounds);
    if (changed) { finishDrag(false); resetCoverClick(); publishPointer(); }
    physicalBounds = nextBounds;
    if (currentLayout) {
      const resized = !contentSize || contentSize.width !== currentLayout.width || contentSize.height !== currentLayout.height;
      try {
        if (resized) win.setContentSize(currentLayout.width, currentLayout.height);
        if (resized || changed) nativeDisplay.resizeRenderer(physicalBounds);
        contentSize = { width: currentLayout.width, height: currentLayout.height };
      } catch (error) {
        api.log.warn('隐藏渲染窗口尺寸同步失败。', String(error));
        win.destroy(); return;
      }
    }
    if (changed) updateFrame(false);
    const status = layer.present(physicalBounds, screen.dipToScreenRect(null, display.bounds));
    if (status.visible === false) { finishDrag(false); resetCoverClick(); }
    if (status.waitingFrame) win.webContents.invalidate();
    if (status.recreate && !win.isDestroyed()) win.destroy();
  };
  const updateFrame = (schedule = true) => {
    if (!layer || !rawFrame || !geometry || !currentLayout
      || Math.abs(geometry.width - currentLayout.width) > 1
      || Math.abs(geometry.height - currentLayout.height) > 1) return;
    const frame = frameForSurface(rawFrame.image, geometry, physicalBounds);
    if (frame) { layer.setFrame(frame); if (schedule) requestRepair(); }
  };
  const ownSender = (event) => Boolean(win && !win.isDestroyed()
    && event.sender === win.webContents
    && (!event.senderFrame || event.senderFrame === win.webContents.mainFrame));
  const control = (action) => {
    if (stopped || !ACTIONS.has(action)) return;
    if (action === 'wake') {
      if (!sleep.locked && (!snapshot.connected || !snapshot.songKey)) sleep.forceLock();
      if (sleep.locked) requestWake(true); return;
    }
    if (sleep.locked || !snapshot.connected || !snapshot.songKey) return;
    const now = Date.now();
    if (now - lastSnapshotAt > 5000 || now - lastActionAt < 100) return;
    lastActionAt = now;
    api.rpc.send('control', { action });
    sleep.activity(now);
  };
  const onControl = (event, action) => { if (ownSender(event)) control(action); };
  const canSeek = songKey => !stopped && !sleep.locked && snapshot.connected && Boolean(songKey) && songKey === snapshot.songKey
    && Date.now() - lastSnapshotAt <= 5000 && Number.isFinite(snapshot.duration) && snapshot.duration > 0;
  const seek = (value) => {
    if (!value || typeof value !== 'object') return;
    const { position, songKey } = value;
    if (!canSeek(songKey) || !Number.isFinite(position)) return;
    const target = Math.max(0, Math.min(snapshot.duration, position));
    pendingSeek = { position: target, songKey, capturedAt: Date.now(), expiresAt: Date.now() + 1500 };
    try {
      api.rpc.send('control', { action: 'seek', position: target, songKey });
      sleep.activity(Date.now());
      send();
    } catch (error) { pendingSeek = null; send(); api.log.warn('播放跳转失败。', String(error)); }
  };
  const onSeek = (event, value) => { if (ownSender(event)) seek(value); };
  function publishPointer() {
    if (!ready || !win || win.isDestroyed()) return;
    const value = { hover: hoverAction, pressed, groupHover: groupHover && !coverClickPending && pressed !== 'open-cover',
      seekPreview: drag ? { position: drag.position, songKey: drag.songKey } : null };
    const state = JSON.stringify(value);
    if (state !== pointerState) { pointerState = state; win.webContents.send(`${PREFIX}:pointer`, value); }
  }
  function finishDrag(commit) {
    if (!drag) return;
    const finished = drag;
    drag = null; pressed = hoverAction = null;
    clearInterval(dragTimer); dragTimer = null;
    nativeDisplay?.endDrag();
    if (commit) seek(finished);
    publishPointer();
  }
  function moveDrag(point) {
    if (!drag) return;
    const ratio = seekFraction(point, physicalBounds, geometry);
    if (!canSeek(drag.songKey) || ratio === null) { finishDrag(false); return; }
    drag.position = ratio * Math.min(drag.duration, snapshot.duration);
    publishPointer();
  }
  function beginDrag(point) {
    if (!canSeek(snapshot.songKey)) return;
    drag = { songKey: snapshot.songKey, duration: snapshot.duration, position: 0 };
    pressed = 'seek';
    moveDrag(point);
    if (!drag) return;
    try { nativeDisplay.beginDrag(); }
    catch (error) { finishDrag(false); api.log.warn('进度拖动启动失败。', String(error)); return; }
    // A no-activate taskbar child is not the foreground window. Capture alone
    // may miss motion outside it; poll only for the duration of this gesture.
    dragTimer = setInterval(() => {
      if (!drag) return;
      const pointer = nativeDisplay?.readDrag();
      if (!pointer || pointer.cancel || !canSeek(drag.songKey)) { finishDrag(false); return; }
      moveDrag(pointer.point);
      if (!pointer.down) finishDrag(true);
    }, 16);
  }
  const onNativeInput = ({ message, point }) => {
    if (stopped || !ready || !win || win.isDestroyed()) return;
    if (message === 0x0215 || message === 0x001f) {
      finishDrag(false); resetCoverClick(); pressed = hoverAction = null; groupHover = false; publishPointer(); return;
    }
    if (drag) {
      if (message === 0x0200 || message === 0x0202) moveDrag(point);
      if (message === 0x0202) finishDrag(true);
      return;
    }
    let action = null;
    if (message === 0x02a3) { resetCoverClick(); pressed = null; groupHover = false; }
    else {
      groupHover = hitReveal(point, physicalBounds, geometry);
      action = hitAction(point, physicalBounds, geometry);
      if (message === 0x0200) layer?.trackMouseLeave();
      if (message === 0x0201 || message === 0x0203) {
        const second = message === 0x0203 && coverClickPending;
        resetCoverClick();
        if (action === 'open-cover') {
          // A double-click that began on the sleep icon or another control must
          // never open the main window after a state/layout change.
          if (canOpenCover() && (message === 0x0201 || second)) {
            pressed = action;
            coverSecondPress = second;
          }
        } else if (!second) {
          // CS_DBLCLKS changes the second down message for all controls;
          // preserve their original single-click behavior.
          if (action === 'seek') { hoverAction = action; beginDrag(point); return; }
          pressed = action;
        }
      }
      if (message === 0x0202) {
        const shouldRun = pressed && pressed === action;
        const wasCover = pressed === 'open-cover';
        const second = coverSecondPress;
        pressed = null;
        coverSecondPress = false;
        if (wasCover && shouldRun && canOpenCover()) {
          if (second) { resetCoverClick(); openFolia(); }
          else {
            coverClickPending = true;
            coverClickTimer = setTimeout(() => { resetCoverClick(); publishPointer(); }, nativeDisplay?.doubleClickTime?.() || 500);
          }
        } else if (shouldRun) control(action);
      }
    }
    hoverAction = action;
    publishPointer();
  };
  const onReady = (event) => { if (ownSender(event)) send(); };
  const onGeometry = (event, value) => {
    if (!ownSender(event)) return;
    const next = readGeometry(value);
    if (next) {
      if (!next.reveal && groupHover) { groupHover = false; publishPointer(); }
      // A pending press must not be committed after its target is hidden.
      if (pressed && pressed !== 'seek' && !next.buttons.some(button => button.action === pressed)) pressed = null;
      if (!next.buttons.some(button => button.action === 'open-cover') && (coverClickPending || coverSecondPress)) { resetCoverClick(); publishPointer(); }
      geometry = next; updateFrame();
    }
  };
  ipcMain.on(`${PREFIX}:control`, onControl);
  ipcMain.on(`${PREFIX}:seek`, onSeek);
  ipcMain.on(`${PREFIX}:ready`, onReady);
  ipcMain.on(`${PREFIX}:geometry`, onGeometry);

  api.rpc.handle('snapshot', (patch) => {
    if (stopped || !patch || typeof patch !== 'object') return false;
    const previousMaxWidth = normalizeMaxWidth(snapshot.appearance?.maxPluginWidth);
    const { wakeId, hostContext, foregroundEvent, foregroundAt, ...data } = patch;
    const now = Date.now();
    const heartbeat = data.connected === true && Number.isFinite(data.capturedAt) && typeof data.state === 'string'
      && now - data.capturedAt <= 5000 && data.capturedAt <= now + 1000;
    const gap = lastSnapshotAt > 0 && now - lastSnapshotAt > 5000;
    // Evaluate the missing interval against the LAST context, not just the
    // recovery packet's context. A later packet cannot erase an earlier loss.
    if (gap) latchUnavailable('heartbeat timeout', snapshot);
    if (hostContext && typeof hostContext.url === 'string' && hostContext.url.length < 4096) {
      clientContext = hostContext;
      if (typeof hostContext.active === 'boolean') hostPolicy = { active: hostContext.active };
    }
    // Re-evaluate with new policy/window information if the old context was incomplete.
    if (gap) { checkSleep(now); latchUnavailable('heartbeat timeout', snapshot); }
    if (foregroundEvent === true && Number.isFinite(foregroundAt) && foregroundAt <= now + 1000 && now - foregroundAt <= 2000) checkSleep(now, true);
    snapshot = { ...snapshot, ...data, connected: data.connected === false ? false : heartbeat || snapshot.connected };
    if (heartbeat) lastSnapshotAt = now;
    if (snapshot.connected && snapshot.songKey) hadSong = true;
    if (!snapshot.connected || !snapshot.songKey) latchUnavailable('background snapshot unavailable', snapshot);
    // Cover/title/settings patches never reset the idle clock.
    checkSleep(now);
    const unlocked = heartbeat && typeof wakeId === 'string' && sleep.acknowledge(wakeId, now, snapshot.state !== 'playing');
    if (drag && !canSeek(drag.songKey)) finishDrag(false);
    if (pendingSeek && (!canSeek(pendingSeek.songKey) || Date.now() >= pendingSeek.expiresAt
      || (Number.isFinite(patch.position) && Math.abs(patch.position - pendingSeek.position) < 1))) pendingSeek = null;
    if (unlocked) api.log.info('任务栏收到主动唤醒回执，解除等待锁定。');
    send(unlocked ? snapshot : data);
    if (normalizeMaxWidth(snapshot.appearance?.maxPluginWidth) !== previousMaxWidth) place(true);
    return true;
  });

  function createWindow() {
    if (stopped || (win && !win.isDestroyed())) return;
    ready = false;
    const pair = reader.host.createWindow(() => {
      const display = reader.createDisplay(onNativeInput);
      let window;
      try {
        window = new BrowserWindow({
          width: 500, height: 48, minWidth: 1, minHeight: 1, show: false,
          // A permanently hidden image producer. Its HWND is never the taskbar
          // surface: showing it would expose Electron's offscreen-mode placeholder.
          frame: false, thickFrame: false, transparent: true, backgroundColor: '#00000000',
          hasShadow: false, resizable: false, movable: false,
          minimizable: false, maximizable: false, fullscreenable: false,
          focusable: false, skipTaskbar: true, alwaysOnTop: false,
          title: 'Folia 任务栏迷你播放器',
          webPreferences: {
            preload: path.join(__dirname, 'view', 'preload.cjs'),
            contextIsolation: true, nodeIntegration: false, sandbox: true,
            backgroundThrottling: false, offscreen: { useSharedTexture: false }, paintWhenInitiallyHidden: true,
          },
        });
        display.attachRenderer(window.getNativeWindowHandle());
        return { display, window };
      } catch (error) {
        if (window && !window.isDestroyed()) window.destroy();
        display.dispose();
        throw error;
      }
    });
    if (!pair) { scheduleWindow(); return; }
    const window = pair.window;
    nativeDisplay = pair.display;
    win = window;
    window.on('show', () => {
      // The private hidden parent also prevents this HWND from reaching the
      // desktop. Never display or attach this producer to Shell_TrayWnd.
      if (!window.isDestroyed()) window.hide();
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => { if (url !== entryUrl) event.preventDefault(); });
    window.webContents.setFrameRate(30);
    window.webContents.on('paint', (_event, _dirty, image) => {
      if (stopped || win !== window || window.isDestroyed()) return;
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      if (width <= 0 || height <= 0 || bitmap.length !== width * height * 4) return;
      if (rawFrame && rawFrame.width === width && rawFrame.height === height && rawFrame.bitmap.equals(bitmap)) return;
      rawFrame = { width, height, bitmap, image };
      updateFrame();
    });
    window.webContents.once('did-finish-load', () => {
      if (stopped || win !== window || window.isDestroyed()) return;
      ready = true;
      try { layer = reader.host.bind(pair.display.handle, requestRepair); }
      catch (error) { api.log.warn('任务栏嵌入启动失败。', String(error)); window.destroy(); return; }
      send();
      updateFrame();
      place(true);
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      api.log.warn('任务栏窗口进程退出。', details.reason);
      if (!window.isDestroyed()) window.destroy();
    });
    window.on('closed', () => {
      if (win !== window) return;
      finishDrag(false);
      layer?.dispose();
      layer = null;
      pair.display.dispose();
      nativeDisplay = null;
      clearTimeout(repairTimer);
      repairTimer = null;
      win = null;
      ready = false;
      currentLayout = null;
      physicalBounds = null;
      resetCoverClick();
      rawFrame = geometry = pressed = null;
      contentSize = null;
      pointerState = '';
      hoverAction = null;
      groupHover = false;
      scheduleWindow();
    });
    window.loadFile(entryPath).catch((error) => {
      api.log.warn('任务栏界面加载失败。', String(error));
      if (!window.isDestroyed()) window.destroy();
    });
  }

  function scheduleWindow() {
    if (!stopped && retry === null) retry = setTimeout(() => {
      retry = null;
      try { createWindow(); }
      catch (error) { api.log.warn('任务栏窗口重建失败，稍后重试。', String(error)); scheduleWindow(); }
    }, 1200);
  }

  const onDisplay = () => place(true);
  const onTheme = () => send();
  screen.on('display-metrics-changed', onDisplay);
  screen.on('display-added', onDisplay);
  screen.on('display-removed', onDisplay);
  nativeTheme.on('updated', onTheme);
  const timer = setInterval(() => {
    checkSleep();
    if (snapshot.connected && Date.now() - lastSnapshotAt > 5000) {
      // If native host identification is temporarily unavailable, an observed
      // paused timeout is still latched unless the host explicitly reports
      // foreground or disabled throttling. Never let a periodic packet clear it.
      latchUnavailable('heartbeat timeout');
      snapshot = { ...snapshot, connected: false };
      finishDrag(false); pendingSeek = null;
      send();
    }
    if (pendingSeek && Date.now() >= pendingSeek.expiresAt) { pendingSeek = null; send(); }
    if (canOpenCover() !== lastCoverCanOpen) send();
    place();
  }, 250);
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    resetCoverClick();
    restoreThrottle(); sleep.cancel();
    app.removeListener('browser-window-focus', onHostFocus);
    finishDrag(false); pendingSeek = null;
    clearInterval(timer);
    clearTimeout(retry);
    clearTimeout(repairTimer);
    repairTimer = null;
    layer?.dispose();
    layer = null;
    ipcMain.removeListener(`${PREFIX}:control`, onControl);
    ipcMain.removeListener(`${PREFIX}:seek`, onSeek);
    ipcMain.removeListener(`${PREFIX}:ready`, onReady);
    ipcMain.removeListener(`${PREFIX}:geometry`, onGeometry);
    screen.removeListener('display-metrics-changed', onDisplay);
    screen.removeListener('display-added', onDisplay);
    screen.removeListener('display-removed', onDisplay);
    nativeTheme.removeListener('updated', onTheme);
    app.removeListener('before-quit', dispose);
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    nativeDisplay?.dispose();
    nativeDisplay = null;
    win = null;
  };
  app.on('before-quit', dispose);
  try { createWindow(); }
  catch (error) { dispose(); throw error; }
  return dispose;
};
