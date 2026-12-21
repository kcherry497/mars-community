const { app, BrowserWindow, Menu, session, dialog } = require("electron");
const { origin } = require("./server.json");
if (new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) throw Error("Invalid server address");
app.whenReady().then(() => {
  const window = new BrowserWindow({ title: "MARS", icon: require("node:path").join(__dirname, "mars.png"), width: 1120, height: 800,
    backgroundColor: "#00041f", webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  for (const event of ["will-navigate", "will-redirect"]) {
    window.webContents.on(event, (e, target) => {
      if (new URL(target).origin !== origin) e.preventDefault();
    });
  }
  window.webContents.setWindowOpenHandler(() => ({action:"deny"}));
  const connect = async () => {
    try { await window.loadURL(origin); }
    catch { dialog.showErrorBox("Could not reach MARS", "Check the server address, network connection and certificate trust. Then choose Connection → Reconnect.\n" + origin); }
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:"Connection", submenu:[{label:"Reconnect",click:connect},{role:"quit"}]},
    {role:"editMenu"}, {role:"viewMenu"}
  ]));
  void connect();
});
app.on("window-all-closed", () => app.quit());
