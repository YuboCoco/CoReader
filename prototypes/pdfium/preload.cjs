const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pdfiumPrototype', {
  setMode: (slots, generation) => ipcRenderer.invoke('prototype:mode', { slots, generation }),
  render: (bounds, generation) => ipcRenderer.invoke('prototype:render', { bounds, generation }),
  interrupt: () => ipcRenderer.invoke('prototype:interrupt'),
});
