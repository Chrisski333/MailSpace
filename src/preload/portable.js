'use strict';
/**
 * Preload of the portable start window (main/portable-window.js): only the
 * two channels that window needs, nothing of the main window's API.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('portableStart', {
  state: () => ipcRenderer.invoke('portable:state'),
  submit: (req) => ipcRenderer.invoke('portable:submit', req)
});
