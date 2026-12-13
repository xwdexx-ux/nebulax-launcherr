const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nebulaxLauncher', {
  launchClient: (profileName) => ipcRenderer.invoke('nebulax:launch', profileName),
  getStatus: () => ipcRenderer.invoke('nebulax:status'),
  onProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('nebulax:progress', listener);
    return () => ipcRenderer.removeListener('nebulax:progress', listener);
  }
});
