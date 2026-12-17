const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("kanbanPopout", {
  rpc: (method, input) => ipcRenderer.invoke("kanban:popout:rpc", method, input),
  getContext: () => ipcRenderer.invoke("kanban:popout:context"),
  openSession: (sessionID) => ipcRenderer.send("kanban:popout:open-session", sessionID),
  viewGet: () => ipcRenderer.invoke("kanban:popout:view-get"),
  viewSet: (value) => ipcRenderer.invoke("kanban:popout:view-set", value),
  reveal: (targetPath) => ipcRenderer.invoke("kanban:popout:reveal", targetPath),
  close: () => ipcRenderer.send("kanban:popout:close"),
})
