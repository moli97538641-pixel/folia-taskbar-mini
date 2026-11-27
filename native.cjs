'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');
const { createTaskbarHost } = require('./taskbar-host.cjs');
const { createNativeWindow } = require('./native-window.cjs');

function createTaskbarReader({ appPath, resourcesPath, arch = process.arch, log }) {
  let koffi;
  // Resolve from Folia, not the user's mods folder. The fallback also works
  // with the host's unpacked, architecture-specific N-API package.
  try {
    koffi = createRequire(path.join(appPath, 'package.json'))('koffi');
  } catch {
    try {
      koffi = require(path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', '@koromix', `koffi-win32-${arch}`));
    } catch (error) {
      log.warn('无法加载 Windows 任务栏接口，模组窗口不会显示。', String(error));
      return null;
    }
  }
  try {
    const user32 = koffi.load('user32.dll');
    const find = user32.func('void * __stdcall FindWindowW(const char16_t *name, const char16_t *title)');
    const child = user32.func('void * __stdcall FindWindowExW(void *parent, void *after, const char16_t *name, const char16_t *title)');
    const getRect = user32.func('bool __stdcall GetWindowRect(void *hwnd, void *output)');
    const isVisible = user32.func('bool __stdcall IsWindowVisible(void *hwnd)');
    let host = null;
    try { host = createTaskbarHost({ koffi, user32, log }); }
    catch (error) { log.warn('原生任务栏嵌入接口不可用。', String(error)); }
    const rect = (hwnd) => {
      if (!hwnd) return null;
      const buffer = Buffer.alloc(16);
      if (!getRect(hwnd, buffer)) return null;
      const x = buffer.readInt32LE(0);
      const y = buffer.readInt32LE(4);
      const width = buffer.readInt32LE(8) - x;
      const height = buffer.readInt32LE(12) - y;
      return width > 0 && height > 0 ? { x, y, width, height } : null;
    };
    return {
      host,
      createDisplay: (onInput) => createNativeWindow({ koffi, user32, onInput, log }),
      read(toDip) {
        try {
          const tray = find('Shell_TrayWnd', null);
          const physicalBar = rect(tray);
          if (!physicalBar) return null;
          const bar = toDip(physicalBar);
          const candidates = [];
          // On Windows 11 Start is left of MSTaskSwWClass. Using only the task
          // list would wrongly count the Start button as unused space.
          const start = child(tray, null, 'Start', null);
          const rebar = child(tray, null, 'ReBarWindow32', null);
          const tasks = (rebar && child(rebar, null, 'MSTaskSwWClass', null))
            || child(tray, null, 'MSTaskSwWClass', null);
          for (const handle of [start, tasks]) {
            // Windows 11 can paint Start in the composition bridge while its
            // legacy Start HWND is hidden; its rectangle still reserves space.
            const box = handle && (handle === start || isVisible(handle)) ? rect(handle) : null;
            if (!box) continue;
            const dip = toDip(box);
            if (dip.x >= bar.x && dip.x < bar.x + bar.width) candidates.push(dip.x);
          }
          return {
            bar,
            visible: isVisible(tray),
            freeLeft: candidates.length ? Math.min(...candidates) - bar.x : null,
          };
        } catch {
          return null;
        }
      },
    };
  } catch (error) {
    log.warn('任务栏位置接口不可用。', String(error));
    return null;
  }
}

module.exports = { createTaskbarReader };
