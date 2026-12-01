const { contextBridge, ipcRenderer, webFrame } = require("electron");

// The Client owns its persistent header. The Scheduler also serves this page to browsers.
void webFrame.insertCSS(
  ".remote-content > .remote-welcome { display: none !important; } .remote-body .remote-content { padding-top: 0 !important; }",
).catch(() => {});

contextBridge.exposeInMainWorld("localSpotify", {
  status: () => ipcRenderer.invoke("remote:local-spotify-status"),
  open: () => ipcRenderer.invoke("remote:open-local-spotify"),
});

contextBridge.exposeInMainWorld("clientSettings", {
  open: () => ipcRenderer.invoke("remote:open-connection-settings"),
});
