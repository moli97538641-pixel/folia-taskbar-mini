'use strict';
const { createMouseCapture } = require('./native-drag.cjs');

let nextClass = 0;

// This HWND has no Chromium view or child controls. It only displays the
// premultiplied bitmap uploaded by bitmap-surface.cjs.
function createNativeWindow({ koffi, user32, onInput, log, pointerBytes = process.arch === 'ia32' ? 4 : 8 }) {
  const kernel = koffi.load('kernel32.dll');
  const instance = kernel.func('void * __stdcall GetModuleHandleW(const char16_t *)')(null);
  const lastError = kernel.func('uint32_t __stdcall GetLastError()');
  const registerClass = user32.func('uint16_t __stdcall RegisterClassExW(const void *)');
  const unregisterClass = user32.func('bool __stdcall UnregisterClassW(const char16_t *, void *)');
  const create = user32.func('void * __stdcall CreateWindowExW(uint32_t, const char16_t *, const char16_t *, uint32_t, int, int, int, int, void *, void *, void *, void *)');
  const destroy = user32.func('bool __stdcall DestroyWindow(void *)');
  const valid = user32.func('bool __stdcall IsWindow(void *)');
  const defaultProc = user32.func('intptr_t __stdcall DefWindowProcW(void *, uint32_t, uintptr_t, intptr_t)');
  const getDoubleClickTime = user32.func('uint32_t __stdcall GetDoubleClickTime()');
  const validate = user32.func('bool __stdcall ValidateRect(void *, const void *)');
  const cursor = user32.func('void * __stdcall LoadCursorW(void *, uintptr_t)')(null, 32512);
  const getStyle = user32.func('long __stdcall GetWindowLongW(void *, int)');
  const setStyle = user32.func('long __stdcall SetWindowLongW(void *, int, long)');
  const getParent = user32.func('void * __stdcall GetParent(void *)');
  const setParent = user32.func('void * __stdcall SetParent(void *, void *)');
  const show = user32.func('bool __stdcall ShowWindow(void *, int)');
  const position = user32.func('bool __stdcall SetWindowPos(void *, intptr_t, int, int, int, int, uint32_t)');
  const getPid = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *, void *)');
  const dpiContext = user32.func('void * __stdcall GetWindowDpiAwarenessContext(void *)');
  const sameDpi = user32.func('bool __stdcall AreDpiAwarenessContextsEqual(void *, void *)');
  const name = `FoliaTaskbarMini_${process.pid}_${Date.now()}_${++nextClass}`;
  const className = Buffer.from(`${name}\0`, 'utf16le');
  const keepAlive = [className];
  const procType = koffi.proto('__stdcall', null, 'intptr_t', ['void *', 'uint32_t', 'uintptr_t', 'intptr_t']);
  let hwnd = null, guard = null, renderer = null, originalParent = null, originalStyle = 0;
  let active = true, atom = 0, scheduled = false;
  let mouseCapture = null;
  const queue = [];
  const callback = koffi.register((source, message, wParam, lParam) => {
    try {
      if (message === 0x0021) return 3; // MA_NOACTIVATE
      if (message === 0x0014) return 1; // no background brush / black fill
      if (message === 0x000f) { validate(source, null); return 0; }
      if (active && source === hwnd && [0x0200, 0x0201, 0x0202, 0x0203, 0x02a3, 0x0215, 0x001f].includes(message)) {
        const packed = Number(BigInt(lParam) & 0xffffffffn);
        const event = { message, point: { x: (packed << 16) >> 16, y: packed >> 16 } };
        if (message === 0x0200 && queue.at(-1)?.message === message) queue[queue.length - 1] = event;
        else queue.push(event);
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            const events = queue.splice(0);
            if (active) for (const input of events) { try { onInput(input); } catch (error) { log.warn('任务栏鼠标消息处理失败。', String(error)); } }
          });
        }
        return 0;
      }
    } catch (error) { log.warn('任务栏窗口消息处理失败。', String(error)); }
    return defaultProc(source, message, wParam, lParam);
  }, koffi.pointer(procType));

  const pointer = (buffer, offset, value) => koffi.encode(buffer.subarray(offset), 'void *', value);
  const wc = Buffer.alloc(pointerBytes === 8 ? 80 : 48);
  wc.writeUInt32LE(wc.length, 0);
  wc.writeUInt32LE(0x0008, 4); // CS_DBLCLKS: use Windows double-click timing and distance.
  pointer(wc, 8, callback);
  pointer(wc, pointerBytes === 8 ? 24 : 20, instance);
  pointer(wc, pointerBytes === 8 ? 40 : 28, cursor);
  pointer(wc, pointerBytes === 8 ? 64 : 40, className);

  const dispose = () => {
    active = false; queue.length = 0;
    mouseCapture?.end();
    // Do not let DestroyWindow(guard) destroy an Electron-owned HWND behind
    // Electron's back. A still-live renderer is detached and kept hidden first.
    if (renderer && valid(renderer)) {
      show(renderer, 0);
      setParent(renderer, originalParent);
      setStyle(renderer, -16, originalStyle & ~0x10000000);
      if (getParent(renderer) === guard) {
        log.warn('无法解除隐藏渲染窗口的父子关系；保留原生回调直到进程退出。');
        if (hwnd && valid(hwnd)) show(hwnd, 0);
        return false;
      }
    }
    renderer = null;
    for (const window of [hwnd, guard]) if (window && valid(window)) {
      show(window, 0);
      if (!destroy(window) && valid(window)) {
        log.warn('原生窗口尚未销毁；保留窗口回调以避免悬空指针。');
        return false;
      }
    }
    hwnd = guard = null;
    if (atom && !unregisterClass(name, instance)) {
      log.warn('原生窗口类尚未释放；保留窗口回调。');
      return false;
    }
    atom = 0;
    keepAlive.length = 0;
    if (!disposed) { koffi.unregister(callback); disposed = true; }
    return true;
  };
  let disposed = false;
  try {
    atom = registerClass(wc);
    if (!atom) throw new Error(`RegisterClassExW: ${lastError()}`);
    // Both start hidden. Only hwnd may ever be shown, after becoming a taskbar
    // child; guard and its offscreen renderer are never attached to the taskbar.
    hwnd = create(0x08080080, name, 'Folia 任务栏迷你播放器', 0x80000000, 0, 0, 1, 1, null, null, instance, null);
    if (!hwnd) throw new Error(`CreateWindowExW(display): ${lastError()}`);
    mouseCapture = createMouseCapture(user32, hwnd);
    guard = create(0x08000080, name, '', 0x80000000, 0, 0, 1, 1, null, null, instance, null);
    if (!guard) throw new Error(`CreateWindowExW(renderer guard): ${lastError()}`);
  } catch (error) { dispose(); throw error; }
  const handle = Buffer.alloc(pointerBytes);
  pointer(handle, 0, hwnd);
  return {
    handle,
    doubleClickTime() { return getDoubleClickTime(); },
    beginDrag() { if (active) mouseCapture.begin(); },
    endDrag() { mouseCapture.end(); },
    readDrag() { return active ? mouseCapture.read() : null; },
    attachRenderer(buffer) {
      if (!active || renderer) throw new Error('Renderer already attached or native window disposed');
      const target = koffi.decode(buffer, 'void *'), pid = Buffer.alloc(4);
      getPid(target, pid);
      if (!target || target === hwnd || pid.readUInt32LE() !== process.pid) throw new Error('Only an own, separate renderer HWND may be attached');
      if (!sameDpi(dpiContext(target), dpiContext(guard))) throw new Error('Renderer DPI context differs from its hidden parent');
      renderer = target;
      originalParent = getParent(renderer); originalStyle = getStyle(renderer, -16);
      show(renderer, 0);
      setStyle(renderer, -16, (originalStyle & ~0x90c40000) | 0x40000000);
      setParent(renderer, guard);
      if (getParent(renderer) !== guard) throw new Error('Unable to isolate the offscreen renderer');
    },
    resizeRenderer(bounds) {
      if (!active || !renderer || !valid(renderer)) throw new Error('Hidden renderer is unavailable');
      for (const window of [guard, renderer]) {
        if (getStyle(window, -16) & 0x10000000) show(window, 0);
        // NOACTIVATE | NOZORDER | NOOWNERZORDER | FRAMECHANGED; never SHOWWINDOW.
        if (!position(window, 0, 0, 0, bounds.width, bounds.height, 0x0234)) throw new Error('Hidden renderer resize failed');
      }
    },
    dispose,
  };
}
module.exports = { createNativeWindow };
