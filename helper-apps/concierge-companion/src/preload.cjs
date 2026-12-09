const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('companion', {
    state: () => ipcRenderer.invoke('companion:state'),
    approve: (desktop = false) => ipcRenderer.invoke('companion:approve', desktop),
    cancel: () => ipcRenderer.invoke('companion:cancel'),
    files: () => ipcRenderer.invoke('companion:files'),
    open: () => ipcRenderer.invoke('companion:open'),
    pause: () => ipcRenderer.invoke('companion:pause'),
    update: () => ipcRenderer.invoke('companion:update'),
    pair: (value) => ipcRenderer.invoke('companion:pair', value),
    add: (value) => ipcRenderer.invoke('companion:add', value),
    remove: (id) => ipcRenderer.invoke('companion:remove', id),
    setAccess: (id, access) =>
        ipcRenderer.invoke('companion:set-access', id, access),
    testScreenshot: () => ipcRenderer.invoke('companion:test-screenshot'),
    desktopSetup: (action, step) => ipcRenderer.invoke('companion:desktop-setup', action, step),
    setShell: (options) => ipcRenderer.invoke('companion:set-shell', options),
    clearSessionApprovals: () =>
        ipcRenderer.invoke('companion:clear-session-approvals'),
    import: () => ipcRenderer.invoke('companion:import'),
    onState: (listener) => {
        ipcRenderer.on('companion:state', (_event, value) => listener(value));
    },
});
