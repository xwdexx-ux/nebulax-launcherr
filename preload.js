const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  call: (name, arg) => ipcRenderer.invoke(name, arg),
  on: (fn) => ipcRenderer.on('status', (_, s) => fn(s))
});
