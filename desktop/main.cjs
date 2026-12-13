const { app, BrowserWindow, session, dialog } = require('electron');
const smokeTest = process.argv.includes('--smoke-test');
let server;
let win;

app
  .whenReady()
  .then(async () => {
    const { startServer } = await import('../web/server.mjs');
    server = await startServer({ port: 0, databasePath: smokeTest ? ':memory:' : undefined });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 860,
      minWidth: 680,
      minHeight: 520,
      title: 'AIBBS',
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== server.url) event.preventDefault();
    });
    await win.loadURL(server.url);
    if (smokeTest) {
      const count = await win.webContents.executeJavaScript(
        "window.workbench.request('board.snapshot').then(data=>data.projects.length)",
      );
      if (count !== 1) throw new Error('Unexpected project count');
      console.log('AIBBS desktop OK');
      win.close();
    } else {
      win.show();
    }
  })
  .catch(async (error) => {
    if (smokeTest) console.error(error);
    else dialog.showErrorBox('AIBBS 启动失败', error.message);
    await server?.close();
    app.exit(1);
  });

app.on('window-all-closed', async () => {
  await server?.close();
  app.quit();
});
