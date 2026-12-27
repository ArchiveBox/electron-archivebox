const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('archivebox', Object.freeze({
    setArchiveTop: top => ipcRenderer.send('archive-top', top),
    navigate: route => ipcRenderer.send('archive-navigate', route),
    setArchiveVisible: visible => ipcRenderer.send('archive-visible', visible),
    getState: () => ipcRenderer.invoke('service-state'),
    action: (action, credentials) => ipcRenderer.invoke('service-action', action, credentials),
    onConnect: callback => ipcRenderer.on('connect', (_event, link) => callback(link)),
    onServerError: callback => ipcRenderer.on('server-error', () => callback()),
    onState: callback => ipcRenderer.on('service-state', (_event, state) => callback(state)),
    onNavigate: callback => ipcRenderer.on('navigate', (_event, route) => callback(route)),
    openMenu: label => ipcRenderer.send('menu-open', label),
    window: Object.freeze({
        close: () => ipcRenderer.send('window-close'),
        maximize: () => ipcRenderer.send('window-maximize'),
        minimize: () => ipcRenderer.send('window-minimize'),
    }),
}))
