// Повторы и запасные адреса для сетевых запросов — до загрузки всего остального.
const netPatch = require("./core/netPatch");
netPatch.install();
netPatch.tuneLibraryMirrors();

const { app } = require("electron");
const log = require("electron-log");

const paths = require("./paths");

paths.ensureDirs();
log.transports.file.resolvePathFn = () => paths.LAUNCHER_LOG_FILE;
log.errorHandler.startCatching({ showDialog: false });

// Одна копия лаунчера: второй запуск просто показывает уже открытое окно.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const windowMod = require("./window");
  const deeplink = require("./services/deeplink");

  // Ссылки igrobar:// (вход на сервер, сборка по коду). Windows передаёт их
  // в командной строке, macOS — событием open-url (может прийти до ready).
  const initialLink = deeplink.fromArgv(process.argv);
  if (initialLink) deeplink.handle(initialLink);
  app.on("open-url", (event, url) => {
    event.preventDefault();
    deeplink.handle(url);
    if (app.isReady()) windowMod.showWindow();
  });

  app.on("second-instance", (_event, argv) => {
    windowMod.showWindow();
    const link = deeplink.fromArgv(argv);
    if (link) deeplink.handle(link);
  });

  app.whenReady().then(() => {
    app.setAppUserModelId("ru.igrobar.launcher");
    deeplink.register();
    require("./ipc").register();
    windowMod.createMainWindow();
    app.on("activate", () => windowMod.showWindow());
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
