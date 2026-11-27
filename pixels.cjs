'use strict';

const ACTIONS = new Set(['previous', 'toggle', 'next', 'wake', 'open-cover']);
function readGeometry(value) {
  if (!value || !Number.isFinite(value.width) || !Number.isFinite(value.height)
    || value.width <= 0 || value.width > 10000 || value.height <= 0 || value.height > 500
    || !Array.isArray(value.buttons) || ![0, 1, 3, 4].includes(value.buttons.length)) return null;
  const scaleFactor = value.scaleFactor ?? 1;
  if (!Number.isFinite(scaleFactor) || scaleFactor < 0.25 || scaleFactor > 8) return null;
  const seen = new Set(), buttons = [];
  const validBox = box => box && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(box[key]))
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= value.width + 1 && box.y + box.height <= value.height + 1;
  for (const box of value.buttons) {
    if (!validBox(box) || !ACTIONS.has(box.action) || seen.has(box.action)) return null;
    seen.add(box.action);
    buttons.push({ action: box.action, x: box.x, y: box.y, width: box.width, height: box.height });
  }
  if (seen.has('wake') && buttons.length !== 1) return null;
  const playbackCount = buttons.filter(b => ['previous', 'toggle', 'next'].includes(b.action)).length;
  if (playbackCount !== 0 && playbackCount !== 3) return null;
  let seek = null;
  if (value.seek != null) {
    if (!validBox(value.seek) || typeof value.seek.enabled !== 'boolean') return null;
    const { x, y, width, height, enabled } = value.seek;
    seek = { action: 'seek', x, y, width, height, enabled };
  }
  let reveal = null;
  if (value.reveal != null) {
    if (!validBox(value.reveal)) return null;
    const { x, y, width, height } = value.reveal;
    reveal = { x, y, width, height };
  }
  if (buttons.length === 0 && !reveal) return null;
  return { width: value.width, height: value.height, scaleFactor, buttons, seek, reveal };
}
function frameForSurface(image, geometry, bounds) {
  if (!image || !geometry || !bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  const size = image.getSize();
  // NativeImage can represent the offscreen bitmap at device or logical scale.
  // Ignore a frame from the old viewport, then normalize to the HWND's pixels.
  const matches = [1, geometry.scaleFactor ?? 1].some(scale =>
    Math.abs(size.width - geometry.width * scale) <= 1
    && Math.abs(size.height - geometry.height * scale) <= 1);
  if (!matches) return null;
  const target = size.width === bounds.width && size.height === bounds.height ? image
    : image.resize({ width: bounds.width, height: bounds.height, quality: 'best' });
  const actual = target.getSize();
  if (actual.width !== bounds.width || actual.height !== bounds.height) return null;
  return makeFrame(actual.width, actual.height, target.toBitmap(), geometry);
}
function makeFrame(width, height, bitmap, geometry) {
  const size = width * height * 4;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || size > 16 * 1024 * 1024 || !Buffer.isBuffer(bitmap) || bitmap.length !== size) return null;
  const pixels = Buffer.from(bitmap);
  if (geometry) {
    const sx = width / geometry.width, sy = height / geometry.height;
    for (const box of [...geometry.buttons, ...(geometry.seek?.enabled ? [geometry.seek] : []), ...(geometry.reveal ? [geometry.reveal] : [])]) {
      const left = Math.max(0, Math.floor(box.x * sx)), right = Math.min(width, Math.ceil((box.x + box.width) * sx));
      const top = Math.max(0, Math.floor(box.y * sy)), bottom = Math.min(height, Math.ceil((box.y + box.height) * sy));
      // Zero-alpha layered pixels are click-through. A single alpha step keeps
      // the whole button clickable without adding a visible rectangular plate.
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        const i = (y * width + x) * 4;
        if (pixels[i + 3] === 0) { pixels[i] = pixels[i + 1] = pixels[i + 2] = 0; pixels[i + 3] = 1; }
      }
    }
  }
  return { width, height, pixels };
}
function hitAction(point, bounds, geometry) {
  if (!point || !bounds || !geometry || bounds.width <= 0 || bounds.height <= 0) return null;
  const x = point.x * geometry.width / bounds.width, y = point.y * geometry.height / bounds.height;
  return [...geometry.buttons, ...(geometry.seek?.enabled ? [geometry.seek] : [])]
    .find(box => x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height)?.action || null;
}
function hitReveal(point, bounds, geometry) {
  if (!point || !bounds || bounds.width <= 0 || bounds.height <= 0 || !geometry?.reveal) return false;
  const x = point.x * geometry.width / bounds.width, y = point.y * geometry.height / bounds.height;
  const box = geometry.reveal;
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
}
function seekFraction(point, bounds, geometry) {
  if (!point || !Number.isFinite(point.x) || !bounds || bounds.width <= 0 || !geometry?.seek?.enabled) return null;
  const x = point.x * geometry.width / bounds.width;
  return Math.max(0, Math.min(1, (x - geometry.seek.x) / geometry.seek.width));
}
function mousePoint(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  return { x: buffer.readInt16LE(0), y: buffer.readInt16LE(2) };
}
module.exports = { readGeometry, makeFrame, frameForSurface, hitAction, hitReveal, seekFraction, mousePoint };
