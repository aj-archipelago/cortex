const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('approval', {
    onPrompt(fn) {
        ipcRenderer.on('approval:prompt', (_event, payload) => fn(payload));
    },
    decide(decision) {
        ipcRenderer.send('approval:decision', decision);
    },
});
