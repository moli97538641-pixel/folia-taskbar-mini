'use strict';

// Chromium supplies premultiplied BGRA frames offscreen; Win32 owns the actual
// taskbar surface. The display HWND contains no Chromium view or swap chain.
function createBitmapSurface({ koffi, user32, hwnd, pointerBytes = process.arch === 'ia32' ? 4 : 8 }) {
  const gdi = koffi.load('gdi32.dll');
  const createDC = gdi.func('void * __stdcall CreateCompatibleDC(void *)');
  const deleteDC = gdi.func('bool __stdcall DeleteDC(void *)');
  const createDIB = gdi.func('void * __stdcall CreateDIBSection(void *, const void *, uint32_t, void *, void *, uint32_t)');
  const select = gdi.func('void * __stdcall SelectObject(void *, void *)');
  const remove = gdi.func('bool __stdcall DeleteObject(void *)');
  const flush = gdi.func('bool __stdcall GdiFlush()');
  // Electron disallows external ArrayBuffers; copy into our own DIB through C.
  const copy = koffi.load('msvcrt.dll').func('void * __cdecl memcpy(void *, const void *, size_t)');
  const getStyle = user32.func('long __stdcall GetWindowLongW(void *, int)');
  const setStyle = user32.func('long __stdcall SetWindowLongW(void *, int, long)');
  const update = user32.func('bool __stdcall UpdateLayeredWindow(void *, void *, const void *, const void *, void *, const void *, uint32_t, const void *, uint32_t)');
  const lastError = koffi.load('kernel32.dll').func('uint32_t __stdcall GetLastError()');
  let dc = null, dib = null, oldBitmap = null, bits = null, frame = null;
  let width = 0, height = 0, revision = 0, drawn = -1, stopped = false;
  const clearBitmap = () => {
    if (dc && oldBitmap) select(dc, oldBitmap);
    if (dib) remove(dib);
    dib = oldBitmap = bits = null;
    width = height = 0;
  };
  const allocate = (w, h) => {
    if (dib && width === w && height === h) return;
    clearBitmap();
    if (!dc) dc = createDC(null);
    if (!dc) throw new Error(`CreateCompatibleDC: ${lastError()}`);
    const info = Buffer.alloc(40), pointer = Buffer.alloc(pointerBytes);
    info.writeUInt32LE(40, 0);
    info.writeInt32LE(w, 4); info.writeInt32LE(-h, 8); // top-down BGRA
    info.writeUInt16LE(1, 12); info.writeUInt16LE(32, 14);
    info.writeUInt32LE(w * h * 4, 20);
    dib = createDIB(dc, info, 0, pointer, null, 0);
    bits = koffi.decode(pointer, 'void *');
    if (!dib || !bits) { clearBitmap(); throw new Error(`CreateDIBSection: ${lastError()}`); }
    oldBitmap = select(dc, dib);
    if (!oldBitmap || oldBitmap === -1n || oldBitmap === 0xffffffffffffffffn) {
      oldBitmap = null; clearBitmap(); throw new Error(`SelectObject: ${lastError()}`);
    }
    width = w; height = h;
  };
  return {
    setFrame(next) {
      if (stopped || !next || !Buffer.isBuffer(next.pixels)
        || next.pixels.length !== next.width * next.height * 4) return;
      frame = next; revision++;
    },
    ready(bounds) { return Boolean(!stopped && frame && bounds && frame.width === bounds.width && frame.height === bounds.height); },
    draw(bounds, reset = false) {
      if (!this.ready(bounds)) return false;
      if (!reset && drawn === revision) return true;
      const current = getStyle(hwnd, -20);
      // Remove the no-redirection swap-chain flag and use per-pixel alpha.
      // Clear/reapply LAYERED on a fresh surface to discard any constant-alpha
      // state; per-pixel uploads use UpdateLayeredWindow exclusively.
      const next = (current & ~0x00200020) | 0x00080000;
      if (reset && (current & 0x00080000)) setStyle(hwnd, -20, current & ~0x00080000);
      if (reset || current !== next) setStyle(hwnd, -20, next);
      allocate(frame.width, frame.height);
      flush();
      copy(bits, frame.pixels, frame.pixels.length);
      const size = Buffer.alloc(8), origin = Buffer.alloc(8);
      size.writeInt32LE(width, 0); size.writeInt32LE(height, 4);
      const blend = Buffer.from([0, 0, 255, 1]); // AC_SRC_OVER, per-pixel alpha
      // Position is already set in taskbar-client coordinates; NULL preserves it.
      if (!update(hwnd, null, null, size, dc, origin, 0, blend, 2)) throw new Error(`UpdateLayeredWindow: ${lastError()}`);
      drawn = revision;
      return true;
    },
    dispose() {
      if (stopped) return;
      stopped = true; frame = null;
      clearBitmap();
      if (dc) deleteDC(dc);
      dc = null;
    },
  };
}
module.exports = { createBitmapSurface };
