'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const prefix = 'folia-taskbar-mini';
contextBridge.exposeInMainWorld('taskbarMini', Object.freeze({
  onState(callback) {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on(`${prefix}:state`, listener);
    return () => ipcRenderer.removeListener(`${prefix}:state`, listener);
  },
  onPointer(callback) {
    const listener = (_event, pointer) => callback(pointer);
    ipcRenderer.on(`${prefix}:pointer`, listener);
    return () => ipcRenderer.removeListener(`${prefix}:pointer`, listener);
  },
  geometry(value) { ipcRenderer.send(`${prefix}:geometry`, value); },
  ready: () => ipcRenderer.send(`${prefix}:ready`),
  control(action) {
    if (['previous', 'toggle', 'next', 'wake'].includes(action)) ipcRenderer.send(`${prefix}:control`, action);
  },
  seek(position, songKey) {
    if (Number.isFinite(position) && typeof songKey === 'string') ipcRenderer.send(`${prefix}:seek`, { position, songKey });
  },
}));
