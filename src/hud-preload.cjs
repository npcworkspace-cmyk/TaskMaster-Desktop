'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('taskMasterHud', {
  action: (name, payload) => ipcRenderer.invoke('taskmaster:hud-action', name, payload),
  setExpanded: expanded => ipcRenderer.send('taskmaster:hud-expand', expanded),
  onState: cb => {
    const handler = (_ev, state) => cb(state);
    ipcRenderer.on('taskmaster:hud-state', handler);
    return () => ipcRenderer.off('taskmaster:hud-state', handler);
  },
});
