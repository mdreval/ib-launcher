/**
 * Фоновый процесс установки файлов игры.
 *
 * Библиотека minecraft-java-core почти всё делает синхронно: проверяет
 * тысячи файлов (statSync, readFileSync + SHA-1), распаковывает Java,
 * нативные библиотеки и установщик NeoForge/Forge (inflateRawSync,
 * writeFileSync). Пока это шло в главном процессе Electron, окно лаунчера
 * «замерзало» — нельзя было даже переключить вкладку.
 *
 * Теперь DownloadGame() библиотеки выполняется здесь, в отдельном процессе
 * (Electron utilityProcess), а главный процесс только получает события
 * прогресса и готовый результат. Сам запуск игры по-прежнему делает главный
 * процесс — кнопка «Остановить», журнал и код выхода работают как раньше.
 *
 * Обмен сообщениями (process.parentPort):
 *   ← { type: "run", options }      — что ставить (options уже нормализованы Launch())
 *   ← { type: "cancel" }            — «Отмена»: убить процессы установщика и выйти
 *   → { type: "ready" }             — процесс поднялся
 *   → { type: "event", name, args } — события библиотеки (progress, check, extract, patch, error…)
 *   → { type: "child", pid }        — запущен процесс (патчер Forge/NeoForge), чтобы главный мог убить его при отмене
 *   → { type: "done", data }        — результат DownloadGame() (или undefined при ошибке)
 *   → { type: "crash", error }      — исключение внутри библиотеки
 */

// Повторы и запасные адреса для сети — как в главном процессе, до загрузки библиотеки.
const netPatch = require("./core/netPatch");
netPatch.install();
netPatch.tuneLibraryMirrors();

const childProcess = require("child_process");
const path = require("path");
const fastCheck = require("./core/fastCheck");

const port = process.parentPort;
const send = (msg) => {
  try {
    port.postMessage(msg);
  } catch (err) {
    /* главный процесс уже закрылся */
  }
};

// ---------- процессы установщика (патчер Forge/NeoForge) ----------

const children = new Set();
const originalSpawn = childProcess.spawn;
childProcess.spawn = function patchedSpawn(...args) {
  const child = originalSpawn.apply(this, args);
  if (child) {
    children.add(child);
    child.once("exit", () => children.delete(child));
    if (child.pid) send({ type: "child", pid: child.pid });
  }
  return child;
};

function killTree(child) {
  try {
    if (!child || child.exitCode !== null || child.killed) return;
    if (process.platform === "win32" && child.pid) {
      childProcess.execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    } else child.kill("SIGKILL");
  } catch (err) {
    /* уже завершился */
  }
}

// Библиотеку грузим сразу: если не загрузится, процесс упадёт до «ready»,
// и главный процесс спокойно поставит игру по-старому, у себя.
const { Launch } = require("minecraft-java-core");

// ---------- ошибки → в сообщение ----------

function serializeError(err) {
  if (err instanceof Error) {
    return {
      isError: true,
      name: err.name,
      message: err.message,
      code: err.code,
      cause: err.cause ? { code: err.cause.code, name: err.cause.name, message: err.cause.message } : undefined,
    };
  }
  try {
    return { isError: false, value: JSON.parse(JSON.stringify(err)) };
  } catch (e) {
    return { isError: false, value: String(err) };
  }
}

// ---------- события библиотеки ----------

// progress/check приходят на каждый кусок файла — шлём не чаще раза в 100 мс
// (и всегда последнее значение), чтобы не заваливать главный процесс.
const THROTTLED = new Set(["progress", "check"]);
const lastSent = new Map();

function forward(name, args) {
  if (name === "error") {
    send({ type: "event", name, args: [serializeError(args[0])] });
    return;
  }
  if (THROTTLED.has(name)) {
    const [done, total] = args;
    const now = Date.now();
    const finished = typeof done === "number" && typeof total === "number" && done >= total;
    if (!finished && now - (lastSent.get(name) || 0) < 100) return;
    lastSent.set(name, now);
    send({ type: "event", name, args: [done, total] });
    return;
  }
  // extract / patch / speed / estimated — только простые значения
  const safe = args.map((a) => (a === null || ["string", "number", "boolean", "undefined"].includes(typeof a) ? a : String(a)));
  send({ type: "event", name, args: safe });
}

/** Быстрая проверка: кэш контрольных сумм и описаний игры (core/fastCheck.js). */
function speedUp(cacheDir) {
  if (!cacheDir) return null;
  let hashCache = null;
  try {
    const utils = require(path.join(path.dirname(require.resolve("minecraft-java-core")), "utils", "Index.js"));
    hashCache = fastCheck.installHashCache(utils, path.join(cacheDir, "file-hashes.json"));
  } catch (err) {
    hashCache = null; // другая версия библиотеки — проверяем по-старому
  }
  fastCheck.installMetaCache(path.join(cacheDir, "game-meta"));
  return hashCache;
}

async function run(options, cacheDir) {
  const hashCache = speedUp(cacheDir);
  class WorkerLaunch extends Launch {
    emit(event, ...args) {
      forward(event, args);
      return super.listenerCount(event) > 0 ? super.emit(event, ...args) : true;
    }
  }
  const launcher = new WorkerLaunch();
  launcher.options = options;
  try {
    const data = await launcher.DownloadGame();
    if (hashCache) hashCache.save();
    send({ type: "done", data: data || null });
  } catch (err) {
    if (hashCache) hashCache.save();
    send({ type: "crash", error: serializeError(err) });
  }
}

let started = false;
port.on("message", (e) => {
  const msg = e && e.data;
  if (!msg) return;
  if (msg.type === "run" && !started) {
    started = true;
    run(msg.options, msg.cacheDir).finally(() => setTimeout(() => process.exit(0), 50));
  } else if (msg.type === "cancel") {
    for (const child of children) killTree(child);
    children.clear();
    setTimeout(() => process.exit(0), 300);
  }
});

process.on("uncaughtException", (err) => {
  send({ type: "crash", error: serializeError(err) });
  setTimeout(() => process.exit(1), 50);
});
process.on("unhandledRejection", (err) => {
  // Как и в главном процессе (electron-log их только записывает): не падаем.
  console.error("[installWorker] unhandledRejection:", err);
});

send({ type: "ready" });
