'use strict';

const { createFullscreenTracker } = require('./fullscreen.cjs');
const { createBitmapSurface } = require('./bitmap-surface.cjs');

// A real taskbar child, not a desktop topmost overlay. Only the mod's own HWND
// is modified; Explorer's styles, layout and window procedure stay intact.
function createTaskbarHost({ koffi, user32, log, createSurface = createBitmapSurface }) {
  const find = user32.func('void * __stdcall FindWindowW(const char16_t *, const char16_t *)');
  const previous = user32.func('void * __stdcall GetWindow(void *, uint32_t)');
  const visible = user32.func('bool __stdcall IsWindowVisible(void *)');
  const valid = user32.func('bool __stdcall IsWindow(void *)');
  const style = user32.func('long __stdcall GetWindowLongW(void *, int)');
  const setStyle = user32.func('long __stdcall SetWindowLongW(void *, int, long)');
  const getParent = user32.func('void * __stdcall GetParent(void *)');
  const setParent = user32.func('void * __stdcall SetParent(void *, void *)');
  const getRect = user32.func('bool __stdcall GetWindowRect(void *, void *)');
  const map = user32.func('int __stdcall MapWindowPoints(void *, void *, void *, uint32_t)');
  const position = user32.func('bool __stdcall SetWindowPos(void *, intptr_t, int, int, int, int, uint32_t)');
  const show = user32.func('bool __stdcall ShowWindow(void *, int)');
  const trackMouse = user32.func('bool __stdcall TrackMouseEvent(void *)');
  const context = user32.func('void * __stdcall GetWindowDpiAwarenessContext(void *)');
  const threadContext = user32.func('void * __stdcall SetThreadDpiAwarenessContext(void *)');
  const sameContext = user32.func('bool __stdcall AreDpiAwarenessContextsEqual(void *, void *)');
  const foreground = user32.func('void * __stdcall GetForegroundWindow()');
  const getClass = user32.func('int __stdcall GetClassNameW(void *, void *, int)');
  const iconic = user32.func('bool __stdcall IsIconic(void *)');
  const zoomed = user32.func('bool __stdcall IsZoomed(void *)');
  const getPid = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *, void *)');
  const hook = user32.func('void * __stdcall SetWinEventHook(uint32_t, uint32_t, void *, void *, uint32_t, uint32_t, uint32_t)');
  const unhook = user32.func('bool __stdcall UnhookWinEvent(void *)');
  const dwm = koffi.load('dwmapi.dll').func('long __stdcall DwmGetWindowAttribute(void *, uint32_t, void *, uint32_t)');
  const kernel = koffi.load('kernel32.dll');
  const openProcess = kernel.func('void * __stdcall OpenProcess(uint32_t, bool, uint32_t)');
  const processImage = kernel.func('bool __stdcall QueryFullProcessImageNameW(void *, uint32_t, void *, void *)');
  const closeHandle = kernel.func('bool __stdcall CloseHandle(void *)');
  const callbackType = koffi.proto('__stdcall', null, 'void', [
    'void *', 'uint32_t', 'void *', 'int32_t', 'int32_t', 'uint32_t', 'uint32_t',
  ]);
  const processNames = new Map();
  const rect = (hwnd, frame = false) => {
    const out = Buffer.alloc(16);
    if (!(frame && dwm(hwnd, 9, out, 16) === 0) && !getRect(hwnd, out)) return null;
    const x = out.readInt32LE(0), y = out.readInt32LE(4);
    return { x, y, width: out.readInt32LE(8) - x, height: out.readInt32LE(12) - y };
  };
  const processName = (hwnd) => {
    const pid = Buffer.alloc(4);
    getPid(hwnd, pid);
    const id = pid.readUInt32LE();
    if (processNames.has(id)) return processNames.get(id);
    let name = '';
    const handle = openProcess(0x1000, false, id);
    if (handle) {
      try {
        const buffer = Buffer.alloc(2048), size = Buffer.alloc(4);
        size.writeUInt32LE(1024);
        if (processImage(handle, 0, buffer, size)) name = buffer.toString('utf16le', 0, size.readUInt32LE() * 2).split('\\').pop().toLowerCase();
      } finally { closeHandle(handle); }
    }
    if (processNames.size >= 64) processNames.clear();
    processNames.set(id, name);
    return name;
  };
  const describe = (hwnd) => {
    if (!hwnd || !valid(hwnd)) return null;
    const name = Buffer.alloc(512), cloaked = Buffer.alloc(4);
    getClass(hwnd, name, 256);
    return {
      hwnd, className: name.toString('utf16le').split('\0')[0], processName: processName(hwnd),
      visible: visible(hwnd), minimized: iconic(hwnd), maximized: zoomed(hwnd), style: style(hwnd, -16),
      cloaked: dwm(hwnd, 14, cloaked, 4) === 0 && cloaked.readUInt32LE() !== 0,
      rect: rect(hwnd, true),
    };
  };
  return {
    createWindow(factory) {
      const tray = find('Shell_TrayWnd', null);
      if (!tray) return null;
      // Avoid a process-wide DPI reset when using cross-process SetParent.
      const old = threadContext(context(tray));
      if (!old) throw new Error('Unable to match taskbar DPI context');
      try { return factory(); } finally { threadContext(old); }
    },
    bind(handle, onChange) {
      const hwnd = koffi.decode(handle, 'void *');
      const originalStyle = style(hwnd, -16);
      const originalExStyle = style(hwnd, -20);
      const surface = createSurface({ koffi, user32, hwnd });
      let active = true, attached = false, callback = null, warned = false;
      const hooks = [], fullscreen = createFullscreenTracker();
      const warn = (error) => {
        if (!warned) { warned = true; log.warn('任务栏嵌入异常，窗口将保持隐藏。', String(error)); }
      };
      const hide = () => { if (valid(hwnd) && (style(hwnd, -16) & 0x10000000)) show(hwnd, 0); };
      const releaseHooks = () => {
        while (hooks.length) { try { unhook(hooks.pop()); } catch {} }
        if (callback) { try { koffi.unregister(callback); } catch {} callback = null; }
      };
      try {
        callback = koffi.register((_hook, event, source, objectId, childId) => {
          if (!active || source === hwnd) return;
          if (event >= 0x8000 && (childId !== 0 || (objectId !== 0 && objectId !== -4))) return;
          try { onChange(); } catch {}
        }, koffi.pointer(callbackType));
        for (const [first, last] of [[3, 7], [0x8000, 0x8004], [0x800b, 0x800b]]) {
          const token = hook(first, last, null, callback, 0, 0, 0);
          if (!token) throw new Error('SetWinEventHook failed');
          hooks.push(token);
        }
      } catch (error) {
        releaseHooks();
        log.warn('任务栏事件监听不可用，将每 250ms 检查显示状态。', String(error));
      }
      return {
        setFrame(frame) { if (active) surface.setFrame(frame); },
        trackMouseLeave() {
          if (!active) return;
          const bytes = handle.length === 4 ? 16 : 24;
          const track = Buffer.alloc(bytes);
          track.writeUInt32LE(bytes, 0); track.writeUInt32LE(2, 4);
          handle.copy(track, 8);
          trackMouse(track);
        },
        present(bounds, monitor) {
          if (!active) return { visible: false };
          if (!valid(hwnd)) return { visible: false, recreate: true };
          try {
            const tray = find('Shell_TrayWnd', null);
            if (!tray) { hide(); return { visible: false, reason: 'no-taskbar' }; }
            let fresh = false;
            if (getParent(hwnd) !== tray || !(style(hwnd, -16) & 0x40000000)) {
              hide();
              if (!sameContext(context(hwnd), context(tray))) throw new Error('DPI contexts differ; unsafe SetParent refused');
              setStyle(hwnd, -16, (style(hwnd, -16) & ~0x80c40000) | 0x40000000);
              setParent(hwnd, tray);
              if (getParent(hwnd) !== tray) {
                setStyle(hwnd, -16, originalStyle & ~0x10000000);
                throw new Error('SetParent did not attach the mod window');
              }
              attached = true;
              fresh = true;
            }
            const front = foreground();
            const isFull = fullscreen.update(front === hwnd ? null : describe(front), monitor, describe);
            if (!bounds || !visible(tray) || isFull) {
              hide();
              return { visible: false, attached: true, fullscreen: isFull };
            }
            const point = Buffer.alloc(8);
            point.writeInt32LE(bounds.x, 0); point.writeInt32LE(bounds.y, 4);
            map(null, tray, point, 1);
            if (!surface.ready(bounds)) {
              // The renderer is a different, permanently hidden window.
              // Keep the display hidden until its bitmap is ready.
              hide();
              const old = rect(hwnd);
              if (fresh || !old || Object.keys(bounds).some(key => old[key] !== bounds[key])) {
                if (!position(hwnd, 0, point.readInt32LE(0), point.readInt32LE(4), bounds.width, bounds.height, 0x0230)) throw new Error('Display resize failed');
              }
              return { visible: false, attached: true, waitingFrame: true };
            }
            const hidden = !(style(hwnd, -16) & 0x10000000);
            const old = rect(hwnd);
            const moved = !old || Object.keys(bounds).some(key => old[key] !== bounds[key]);
            let obscured = false, cursor = hwnd;
            const visited = new Set([hwnd]);
            for (let count = 0; count < 128; count++) {
              cursor = previous(cursor, 3);
              if (!cursor || visited.has(cursor)) break;
              visited.add(cursor);
              if (!visible(cursor)) continue;
              const box = rect(cursor);
              if (box && box.x < bounds.x + bounds.width && box.x + box.width > bounds.x
                && box.y < bounds.y + bounds.height && box.y + box.height > bounds.y) { obscured = true; break; }
            }
            if (fresh || moved || hidden || obscured) {
              // HWND_TOP orders taskbar siblings only. Never HWND_TOPMOST.
              const flags = 0x0210 | (fresh ? 0x0020 : 0);
              if (!position(hwnd, 0, point.readInt32LE(0), point.readInt32LE(4), bounds.width, bounds.height, flags)) throw new Error('SetWindowPos failed');
            }
            if (!surface.draw(bounds, fresh || hidden)) throw new Error('No display bitmap available');
            // This is our plain Win32 HWND, with no Electron placeholder view.
            // Paint first, then show without activation.
            if (hidden) show(hwnd, 8);
            return { visible: true, attached: true, fullscreen: false };
          } catch (error) { hide(); warn(error); return { visible: false, reason: 'native-error' }; }
        },
        dispose() {
          if (!active) return;
          active = false;
          releaseHooks();
          surface.dispose();
          if (valid(hwnd)) {
            hide();
            if (attached) {
              setParent(hwnd, null);
              setStyle(hwnd, -16, originalStyle & ~0x10000000);
              setStyle(hwnd, -20, originalExStyle);
            }
          }
        },
      };
    },
  };
}
module.exports = { createTaskbarHost };
