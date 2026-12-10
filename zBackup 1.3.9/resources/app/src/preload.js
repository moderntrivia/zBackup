const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qbackup', {
  getState: () => ipcRenderer.invoke('state:get'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  addFolder: () => ipcRenderer.invoke('folder:add'),
  removeFolder: (folder) => ipcRenderer.invoke('folder:remove', folder),
  selectDrive: (root) => ipcRenderer.invoke('drive:select', root),
  startBackup: () => ipcRenderer.invoke('backup:start'),
  cancelBackup: () => ipcRenderer.invoke('backup:cancel'),
  showError: (message) => ipcRenderer.invoke('dialog:error', message),
  showBackupErrors: (errors) => ipcRenderer.invoke('backup:errors', errors),
  closeErrorWindow: () => ipcRenderer.send('error-window:close'),
  onBackupProgress: (callback) => ipcRenderer.on('backup-progress', (_event, data) => callback(data))
});
