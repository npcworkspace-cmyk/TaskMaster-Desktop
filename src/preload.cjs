const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('taskMaster', {
  droppedFiles(files) {
    return files.map(file => webUtils.getPathForFile(file)).filter(Boolean);
  },
  request(action, args = {}) {
    return ipcRenderer.invoke('taskmaster:shell', action, args);
  },
  subscribe(callback) {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('taskmaster:update', listener);
    return () => ipcRenderer.removeListener('taskmaster:update', listener);
  }
});
