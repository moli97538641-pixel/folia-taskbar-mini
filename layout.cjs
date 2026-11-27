'use strict';

// All values here are Electron DIPs. The reserved gap is never consumed
// by a minimum-width clamp: an unusably small area hides the bar instead.
const DEFAULT_MAX_WIDTH = 600;
function normalizeMaxWidth(value) {
  return Number.isFinite(value) ? Math.max(220, Math.min(1600, Math.round(value))) : DEFAULT_MAX_WIDTH;
}
function capLayout(layout, maxWidth) {
  return layout ? { ...layout, width: Math.min(layout.width, normalizeMaxWidth(maxWidth)) } : null;
}
function calculateAvailableLayout(display, nativeGeometry) {
  const b = display.bounds;
  const w = display.workArea;
  let bar = nativeGeometry?.bar;
  if (!bar) {
    if (w.y > b.y) {
      bar = { x: b.x, y: b.y, width: b.width, height: w.y - b.y };
    } else if (w.y + w.height < b.y + b.height) {
      bar = { x: b.x, y: w.y + w.height, width: b.width, height: b.y + b.height - w.y - w.height };
    } else {
      // Auto-hidden/vertical taskbars cannot be located safely without Win32.
      return null;
    }
  }
  const visibleHeight = Math.min(b.y + b.height, bar.y + bar.height) - Math.max(b.y, bar.y);
  if (nativeGeometry?.visible === false || visibleHeight < 24 || bar.height > 120 || bar.width < bar.height) return null;
  const freeWidth = Number.isFinite(nativeGeometry?.freeLeft)
    ? Math.max(0, nativeGeometry.freeLeft)
    : b.width * 0.4;
  const known = Number.isFinite(nativeGeometry?.freeLeft);
  const usable = Math.min(freeWidth, bar.width);
  // Expand only when Explorer reports the actual free space. Keep at least
  // 64 DIPs between the player and the Start/task list, and 8% on large bars.
  const rightGap = known ? Math.max(64, Math.ceil(usable * .08)) : Math.ceil(usable * .25);
  const width = Math.floor(usable - rightGap) - 8;
  if (width < 220) return null;
  return {
    x: Math.round(bar.x + 8),
    y: Math.round(bar.y),
    width,
    height: Math.round(bar.height),
  };
}

function calculateLayout(display, nativeGeometry, maxWidth = DEFAULT_MAX_WIDTH) {
  return capLayout(calculateAvailableLayout(display, nativeGeometry), maxWidth);
}

// Explorer can briefly report a missing Start button or an unavailable tray
// during flyout animations. Unknown data must not hide or resize a good bar.
function createLayoutTracker({ settleMs = 700 } = {}) {
  let last = null;
  let displayKey = null;
  let freeLeft = null;
  let barKey = null;
  let invalidSince = null;
  let hidden = false;
  return {
    update(display, geometry, now = Date.now(), maxWidth = DEFAULT_MAX_WIDTH) {
      const key = JSON.stringify([display.bounds, display.workArea, display.scaleFactor]);
      if (key !== displayKey) {
        displayKey = key;
        last = null;
        freeLeft = null;
        barKey = null;
        invalidSince = null;
        hidden = false;
      }
      if (!geometry && last) {
        invalidSince = null;
        return hidden ? null : capLayout(last, maxWidth);
      }
      const currentBarKey = geometry?.bar ? JSON.stringify(geometry.bar) : null;
      const stable = geometry && !Number.isFinite(geometry.freeLeft) && currentBarKey === barKey && freeLeft !== null
        ? { ...geometry, freeLeft }
        : geometry;
      const next = calculateAvailableLayout(display, stable);
      if (next) {
        last = next;
        invalidSince = null;
        hidden = false;
        if (Number.isFinite(stable?.freeLeft)) {
          freeLeft = stable.freeLeft;
          barKey = currentBarKey;
        }
        return capLayout(next, maxWidth);
      }
      if (invalidSince === null) invalidSince = now;
      if (!last || now - invalidSince >= settleMs) hidden = true;
      return hidden ? null : capLayout(last, maxWidth);
    },
  };
}

module.exports = { calculateLayout, createLayoutTracker, normalizeMaxWidth, DEFAULT_MAX_WIDTH };
