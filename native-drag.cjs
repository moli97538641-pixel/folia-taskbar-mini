'use strict';

// Only used during a drag that began on our slider. Never moves the cursor,
// activates a window, installs an input hook, or changes the input desktop.
function createMouseCapture(user32, hwnd) {
  const capture = user32.func('void * __stdcall SetCapture(void *)');
  const captured = user32.func('void * __stdcall GetCapture()');
  const release = user32.func('bool __stdcall ReleaseCapture()');
  const cursor = user32.func('bool __stdcall GetCursorPos(void *)');
  const toClient = user32.func('bool __stdcall ScreenToClient(void *, void *)');
  const keyState = user32.func('int16_t __stdcall GetAsyncKeyState(int)');
  const metrics = user32.func('int __stdcall GetSystemMetrics(int)');
  const dpi = user32.func('void * __stdcall GetWindowDpiAwarenessContext(void *)');
  const setDpi = user32.func('void * __stdcall SetThreadDpiAwarenessContext(void *)');
  let active = false, button = 1;
  return {
    begin() { button = metrics(23) ? 2 : 1; active = true; capture(hwnd); },
    end() { const owned = active; active = false; if (owned && captured() === hwnd) release(); },
    read() {
      if (!active) return null;
      const previous = setDpi(dpi(hwnd));
      if (!previous) return null;
      try {
        const point = Buffer.alloc(8);
        if (!cursor(point) || !toClient(hwnd, point)) return null;
        return { point: { x: point.readInt32LE(0), y: point.readInt32LE(4) },
          down: Boolean(keyState(button) & 0x8000), cancel: Boolean(keyState(0x1b) & 0x8000) };
      } finally { setDpi(previous); }
    },
  };
}
module.exports = { createMouseCapture };
