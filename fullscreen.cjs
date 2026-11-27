'use strict';

const SHELL_CLASSES = new Set([
  'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Progman', 'WorkerW',
  'TopLevelWindowForOverflowXamlIsland', 'XamlExplorerHostIslandWindow',
  'ControlCenterWindow', 'TaskSwitcherWnd', 'MultitaskingViewFrame',
]);
const SHELL_PROCESSES = new Set([
  'shellexperiencehost.exe', 'startmenuexperiencehost.exe', 'searchhost.exe',
  'searchapp.exe', 'textinputhost.exe',
]);
const isShellWindow = (info) => info && (SHELL_CLASSES.has(info.className) || SHELL_PROCESSES.has(info.processName));
function coversMonitor(rect, monitor) {
  return Boolean(rect && monitor && rect.x <= monitor.x + 2 && rect.y <= monitor.y + 2
    && rect.x + rect.width >= monitor.x + monitor.width - 2
    && rect.y + rect.height >= monitor.y + monitor.height - 2);
}
function isFullscreen(info, monitor) {
  if (!info || !info.visible || info.minimized || info.cloaked || isShellWindow(info)) return false;
  if (info.maximized && (info.style & 0x00c00000) === 0x00c00000) return false;
  return coversMonitor(info.rect, monitor);
}
function createFullscreenTracker() {
  let last = null;
  return {
    update(foreground, monitor, read) {
      // Shell flyouts can take foreground focus without ending fullscreen.
      if (!foreground || isShellWindow(foreground)) {
        if (last && isFullscreen(read(last), monitor)) return true;
        last = null;
        return false;
      }
      last = isFullscreen(foreground, monitor) ? foreground.hwnd : null;
      return last !== null;
    },
  };
}
module.exports = { coversMonitor, isFullscreen, createFullscreenTracker };
