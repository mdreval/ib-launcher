/**
 * Установка и запуск сборок через minecraft-java-core.
 *
 * Папки: версии/библиотеки/ассеты/Java — общие (папка игры), а у каждой
 * сборки своя instances/<id> (это встроенный режим библиотеки «instance»).
 *
 * «Установить» отдельно от «Играть»: используется тот же Launch, но после
 * загрузки файлов процесс игры не запускается (переопределён start()).
 *
 * Чтобы работали кнопка «Остановить» и строка «Игра завершилась с кодом N»,
 * лаунчер перехватывает запуск java-процесса библиотекой (child_process.spawn)
 * и запоминает именно процесс этой сборки.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");
const { app, utilityProcess } = require("electron");

const paths = require("../paths");
const settings = require("./settings");
const builds = require("./builds");
const accounts = require("./accounts");
const modpack = require("./modpack");
const versions = require("./versions");
const serverList = require("./serverList");
const skinMod = require("./skinMod");
const serverStatus = require("../core/serverStatus");
const cancelCtl = require("../core/cancel");
const stats = require("./stats");
const usage = require("./usage");
const crash = require("./crash");
const discordRpc = require("./discordRpc");
const leaderboard = require("./leaderboard");
const modHistory = require("./modHistory");
const { broadcast } = require("../core/broadcast");
const { tr } = require("../core/i18n");

// ---------- переменные Java из системы ----------
//
// Некоторые программы прописывают в Windows переменные _JAVA_OPTIONS,
// JAVA_TOOL_OPTIONS или JDK_JAVA_OPTIONS (например, «-Xmx8G»). Java берёт их
// ПОВЕРХ аргументов запуска, и тогда игре всегда достаётся эта память,
// что бы ни было выставлено в лаунчере. Убираем из них только -Xmx/-Xms —
// остальное (если там что-то нужное) оставляем.

const JAVA_ENV_VARS = ["_JAVA_OPTIONS", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS"];
const ENV_MEMORY_ARG = /^-Xm[sx]\d+[kKmMgGtT]?$/;
const javaEnvNotes = [];

for (const name of JAVA_ENV_VARS) {
  const value = process.env[name];
  if (!value) continue;
  const parts = value.split(/\s+/).filter(Boolean);
  const kept = parts.filter((a) => !ENV_MEMORY_ARG.test(a));
  if (kept.length === parts.length) continue;
  const dropped = parts.filter((a) => ENV_MEMORY_ARG.test(a));
  javaEnvNotes.push(`В Windows задана переменная ${name} с ${dropped.join(" ")} — она перебивала память игры, лаунчер её не учитывает`);
  if (kept.length) process.env[name] = kept.join(" ");
  else delete process.env[name];
}

// ---------- перехват запуска процесса ----------

const originalSpawn = childProcess.spawn;
const spawnWatchers = new Set();

childProcess.spawn = function patchedSpawn(...args) {
  const child = originalSpawn.apply(this, args);
  // Процессы установки (например, патчер Forge) убиваются при отмене.
  cancelCtl.trackChild(child);
  for (const watcher of spawnWatchers) {
    try {
      watcher(child, args);
    } catch (err) {
      /* наблюдатель не должен ломать запуск */
    }
  }
  return child;
};

function normalizeDir(p) {
  return path.resolve(String(p || "")).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
}

let LaunchClass = null;
function loadLibrary() {
  if (!LaunchClass) LaunchClass = require("minecraft-java-core").Launch;
  return LaunchClass;
}

// ---------- состояние сборок ----------

const MAX_LOG_LINES = 5000;
const sessions = new Map(); // buildId -> { status, progress, child, lines, logFile, startedAt }

function session(buildId) {
  if (!sessions.has(buildId)) {
    sessions.set(buildId, { status: "idle", progress: null, child: null, lines: [], logStream: null, exitCode: null, crash: [], token: null });
  }
  return sessions.get(buildId);
}

function publicState(buildId) {
  const s = session(buildId);
  return { buildId, status: s.status, progress: s.progress, exitCode: s.exitCode, pid: s.child ? s.child.pid : null, cancelable: !!s.token && !s.token.cancelled };
}

function allStates() {
  const out = {};
  for (const id of sessions.keys()) out[id] = publicState(id);
  return out;
}

function emitState(buildId) {
  broadcast("game:state", publicState(buildId));
}

function setStatus(buildId, status, progress = null) {
  const s = session(buildId);
  s.status = status;
  s.progress = progress;
  emitState(buildId);
}

let lastProgressEmit = 0;
function setProgress(buildId, percent, text) {
  const s = session(buildId);
  if (s.status === "cancelling") return; // после «Отмена» прогресс уже не показываем
  s.progress = { percent: Math.max(0, Math.min(100, Math.round(percent))), text: text || "" };
  const now = Date.now();
  if (now - lastProgressEmit > 120 || percent >= 100) {
    lastProgressEmit = now;
    emitState(buildId);
  }
}

function classify(line) {
  if (/^\[(Лаунчер|Launcher)\]|^---/.test(line)) return "launcher";
  if (/\/(ERROR|FATAL)\]|\bERROR\b|Exception|^\s+at /.test(line)) return "error";
  if (/\/WARN\]|\bWARN(ING)?\b/.test(line)) return "warn";
  return "info";
}

// ---------- «в мире или в меню» по журналу игры ----------
// Время в статистике, значки и таблица лидеров считают только игру в мире:
// загрузка и главное меню не в счёт. Сборку сервера IGROBAR дополнительно
// подтверждает сам сервер (presence.js): игрок виден онлайн — значит, играет.
const ENTER_WORLD = [
  /Connecting to [^,\s]+, ?\d+/, // зашёл на сервер
  /Starting integrated minecraft server/i, // открыл одиночный мир
  /\[CHAT\]/, // чат бывает только в мире
];
const LEAVE_WORLD = [
  /Stopping singleplayer server/i,
  /Couldn't connect to server|Failed to connect to/i,
  /Client disconnected with reason|Disconnected from server|Lost connection to server|Connection lost/i,
  /\]: Stopping!$/,
];

function trackWorld(buildId, text) {
  if (ENTER_WORLD.some((re) => re.test(text))) stats.setInWorld(buildId, true);
  else if (LEAVE_WORLD.some((re) => re.test(text))) stats.setInWorld(buildId, false);
}

function pushLines(buildId, text, fromGame = false) {
  const s = session(buildId);
  const lines = String(text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => ({ text: l, level: classify(l) }));
  if (!lines.length) return;
  if (fromGame && s.status === "running") for (const l of lines) trackWorld(buildId, l.text);
  s.lines.push(...lines);
  if (s.lines.length > MAX_LOG_LINES) s.lines.splice(0, s.lines.length - MAX_LOG_LINES);
  if (s.logStream) s.logStream.write(lines.map((l) => l.text).join("\n") + "\n");
  broadcast("game:log", { buildId, lines });
}

function launcherLine(buildId, text) {
  pushLines(buildId, `[${tr("Лаунчер")}] ${tr(text)}`);
}

function openLogFile(buildId) {
  const s = session(buildId);
  if (s.logStream) s.logStream.end();
  fs.mkdirSync(paths.GAME_LOGS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  s.logStream = fs.createWriteStream(path.join(paths.GAME_LOGS_DIR, `${buildId}-${stamp}.log`), { flags: "a" });
  // Храним только последние 30 журналов.
  try {
    const files = fs.readdirSync(paths.GAME_LOGS_DIR).filter((f) => f.endsWith(".log")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.rmSync(path.join(paths.GAME_LOGS_DIR, f), { force: true });
  } catch (err) {
    /* не важно */
  }
}

// ---------- параметры запуска ----------

function splitArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || ""))) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function loaderOption(build) {
  if (build.loader_type === "vanilla") return { enable: false };
  let buildValue = build.loader_version || "latest";
  if (build.loader_type === "forge" && buildValue !== "latest" && !buildValue.startsWith(`${build.mc_version}-`)) {
    buildValue = `${build.mc_version}-${buildValue}`;
  }
  return { type: build.loader_type, build: buildValue, enable: true, path: "./loader" };
}

/** Сколько памяти дать игре: своя память сборки важнее общей из «Настроек». */
function ramFor(build) {
  const own = parseInt(build && build.ram_mb, 10);
  if (Number.isFinite(own) && own >= 512) return { mb: own, own: true };
  return { mb: parseInt(settings.get().ram_mb, 10) || 4096, own: false };
}

/** -Xmx/-Xms из общих аргументов JVM перебивали бы память, выбранную для
 * сборки (Java берёт последнее значение), поэтому их убираем. -Xmx в
 * аргументах самой сборки оставляем — это её собственный выбор. */
const MEMORY_ARG = /^-Xm[sx]\d+[kKmMgGtT]?$/;

function baseOptions(build, authenticator, extraJvm = [], extraGame = []) {
  const s = settings.get();
  const ramMb = ramFor(build).mb;
  const gameArgs = [...extraGame];
  if (build.fullscreen) gameArgs.push("--fullscreen");
  return {
    path: settings.gameDir(),
    instance: builds.instanceName(build),
    version: build.mc_version,
    authenticator,
    loader: loaderOption(build),
    java: { path: null, version: null, type: "jre" },
    memory: { min: `${Math.min(1024, ramMb)}M`, max: `${ramMb}M` },
    JVM_ARGS: [...splitArgs(s.jvm_args).filter((a) => !MEMORY_ARG.test(a)), ...splitArgs(build.jvm_args), ...extraJvm],
    GAME_ARGS: gameArgs,
    screen: build.window && build.window.width ? { width: build.window.width, height: build.window.height } : {},
    verify: false,
    detached: false,
    downloadFileMultiple: 6,
    timeout: 30000,
  };
}

/**
 * «Сразу на сервер»: аргументы, с которыми игра после загрузки сама
 * подключается к серверу. 1.20+ — --quickPlayMultiplayer (понимает SRV);
 * старые версии — --server/--port, туда передаём уже найденный адрес из SRV.
 */
async function quickConnectArgs(build, force = false) {
  if (build.kind !== "server" || !build.server_address) return [];
  if (!force && settings.get().auto_connect === false) return [];
  const m = /^1\.(\d+)/.exec(build.mc_version || "");
  const minor = m ? parseInt(m[1], 10) : 99;
  if (minor >= 20) return ["--quickPlayMultiplayer", build.server_address];
  try {
    const target = await serverStatus.resolve(build.server_address);
    return ["--server", target.host, "--port", String(target.port)];
  } catch (err) {
    return [];
  }
}

function errorText(err) {
  if (!err) return "Неизвестная ошибка";
  if (typeof err === "string") return err;
  if (err.cause && err.cause.code && /fetch failed/.test(err.message || "")) return `${err.message} (${err.cause.code})`;
  if (err.message && typeof err.message === "string") return err.message;
  if (err.error && typeof err.error === "string") return err.error;
  if (err.error && err.error.message) return err.error.message;
  try {
    return JSON.stringify(err);
  } catch (e) {
    return String(err);
  }
}

function isNetworkError(err) {
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket|network|abort|terminated|timeout|HTTP 5\d\d|UND_ERR/i.test(errorText(err));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PASSES = 4;
const cancelledError = () => new cancelCtl.CancelledError(tr("Установка отменена"));

function wireProgress(launcher, buildId) {
  launcher.on("progress", (done, total) => {
    const percent = total > 0 ? (done / total) * 100 : 0;
    const pass = launcher.igrobarPass || 1;
    const mb = total > 0 ? ` ${Math.round(done / 1048576)} / ${Math.round(total / 1048576)} МБ` : "";
    setProgress(buildId, percent, pass > 1 ? `Докачка файлов (попытка ${pass}/${MAX_PASSES})${mb}` : `Загрузка файлов игры${mb}`);
  });
  launcher.on("check", (done, total) => {
    setProgress(buildId, total > 0 ? (done / total) * 100 : 0, "Проверка файлов…");
  });
  launcher.on("extract", () => setProgress(buildId, session(buildId).progress?.percent || 0, "Распаковка…"));
  launcher.on("patch", () => setProgress(buildId, session(buildId).progress?.percent || 0, "Установка загрузчика…"));
}

// ---------- установка файлов в фоновом процессе ----------
//
// minecraft-java-core проверяет и распаковывает файлы синхронно, и пока это
// шло в главном процессе, окно лаунчера «висело» всю установку. Поэтому
// DownloadGame() выполняется в отдельном процессе (src/main/installWorker.js),
// а сюда приходят только события прогресса и готовый результат.

const WORKER_PATH = path.join(__dirname, "..", "installWorker.js");
const activeWorkers = new Set();
let workerUnavailable = false;

app.on("will-quit", () => {
  for (const worker of activeWorkers) {
    try {
      worker.kill();
    } catch (err) {
      /* уже завершился */
    }
  }
});

/** Ошибка из фонового процесса → снова Error (или исходный объект {error}). */
function reviveError(e) {
  if (!e || typeof e !== "object" || !("isError" in e)) return e;
  if (!e.isError) return e.value;
  const err = new Error(e.message);
  if (e.name) err.name = e.name;
  if (e.code) err.code = e.code;
  if (e.cause) err.cause = e.cause;
  return err;
}

function killPidTree(pid) {
  try {
    if (process.platform === "win32") childProcess.execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    else process.kill(pid, "SIGKILL");
  } catch (err) {
    /* уже завершился */
  }
}

/**
 * Выполняет DownloadGame() библиотеки в фоновом процессе. События (progress,
 * check, extract, patch, error) пересылаются в launcher, как будто их
 * испустила сама библиотека здесь.
 * Возвращает { data } или { fallback: true }, если фоновый процесс
 * недоступен (тогда установка идёт по-старому, в главном процессе).
 */
function downloadInWorker(launcher, token) {
  if (workerUnavailable || !utilityProcess || typeof utilityProcess.fork !== "function") {
    return Promise.resolve({ fallback: true });
  }
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = utilityProcess.fork(WORKER_PATH, [], { serviceName: "Igrobar Launcher Installer" });
    } catch (err) {
      workerUnavailable = true;
      resolve({ fallback: true });
      return;
    }
    activeWorkers.add(worker);
    const pids = new Set();
    let ready = false;
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      activeWorkers.delete(worker);
      fn(value);
    };

    if (token) {
      token.whenCancelled.then(() => {
        if (settled) return;
        try {
          worker.postMessage({ type: "cancel" });
        } catch (err) {
          /* уже завершился */
        }
        // Патчер Forge/NeoForge — убиваем сами, не дожидаясь процесса установки.
        for (const pid of pids) killPidTree(pid);
        setTimeout(() => {
          try {
            worker.kill();
          } catch (err) {
            /* уже завершился */
          }
        }, 1500);
      });
    }

    worker.on("message", (msg) => {
      if (!msg || settled) return;
      switch (msg.type) {
        case "ready": {
          ready = true;
          // Аккаунт для загрузки файлов не нужен — токены в фоновый процесс не передаём.
          const options = { ...launcher.options, authenticator: null };
          worker.postMessage({ type: "run", options, cacheDir: paths.CACHE_DIR });
          break;
        }
        case "event":
          launcher.emit(msg.name, ...(msg.name === "error" ? (msg.args || []).map(reviveError) : msg.args || []));
          break;
        case "child":
          if (msg.pid) pids.add(msg.pid);
          break;
        case "done":
          done(resolve, { data: msg.data || undefined });
          break;
        case "crash":
          done(reject, reviveError(msg.error));
          break;
        default:
          break;
      }
    });

    worker.on("exit", (code) => {
      if (settled) return;
      if (token && token.cancelled) {
        done(resolve, { data: undefined });
      } else if (!ready) {
        // Не поднялся вовсе (например, старый Electron) — больше не пробуем.
        workerUnavailable = true;
        done(resolve, { fallback: true });
      } else {
        done(reject, new Error(`Процесс установки неожиданно завершился (код ${code})`));
      }
    });
  });
}

/**
 * Обёртка над Launch из minecraft-java-core:
 *  - ошибки отдельных файлов не обрывают установку: после прохода
 *    недостающие файлы докачиваются ещё раз (до MAX_PASSES проходов);
 *  - «тихие» падения библиотеки (исключение без события error, из-за
 *    которого раньше всё висело на «Подготовка 0%») превращаются в ошибку;
 *  - mode "install" — только скачать файлы, без запуска игры.
 */
function makeLauncher(mode, buildId, token = null) {
  const Launch = loadLibrary();
  class IgrobarLaunch extends Launch {
    emit(event, ...args) {
      if (event === "error") {
        const err = args[0];
        if (err instanceof Error && this.igrobarDownloading) this.igrobarFileErrors.push(err);
        else if (err) this.igrobarFatal = err;
        return true;
      }
      return super.emit(event, ...args);
    }

    async DownloadGame() {
      for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
        this.igrobarPass = pass;
        this.igrobarFileErrors = [];
        this.igrobarFatal = null;
        this.igrobarDownloading = true;
        let data = null;
        try {
          // Проверка/загрузка/распаковка — в фоновом процессе, чтобы окно
          // лаунчера не замерзало. Если он не поднялся — по-старому, здесь.
          const remote = await downloadInWorker(this, token);
          data = remote.fallback ? await super.DownloadGame() : remote.data;
        } catch (err) {
          this.igrobarFatal = err;
        }
        this.igrobarDownloading = false;
        if (token && token.cancelled) {
          this.igrobarFailure = cancelledError();
          return undefined;
        }
        if (data && !this.igrobarFileErrors.length && !this.igrobarFatal) return data;
        const reason = this.igrobarFatal
          ? errorText(this.igrobarFatal)
          : `не скачалось файлов: ${this.igrobarFileErrors.length} (${errorText(this.igrobarFileErrors[0])})`;
        const retryable = !this.igrobarFatal || isNetworkError(this.igrobarFatal);
        if (!retryable) {
          this.igrobarFailure = new Error(reason);
          return undefined;
        }
        if (pass === MAX_PASSES) {
          this.igrobarFailure = new Error(`Не удалось загрузить файлы игры: ${reason}. Проверьте интернет и нажмите ещё раз — уже скачанное не потеряется`);
          return undefined;
        }
        launcherLine(buildId, `Сбой загрузки (${reason}) — пробую ещё раз (${pass + 1}/${MAX_PASSES})…`);
        await cancelCtl.sleep(2500 * pass, token);
        if (token && token.cancelled) {
          this.igrobarFailure = cancelledError();
          return undefined;
        }
      }
      return undefined;
    }

    async start() {
      try {
        if (mode === "install") {
          const data = await this.DownloadGame();
          if (data) super.emit("igrobar:installed");
          else super.emit("igrobar:failed", this.igrobarFailure || new Error(errorText(this.igrobarFatal)));
          return;
        }
        await super.start();
        if (this.igrobarFailure || (this.igrobarFatal && !this.igrobarSpawned)) {
          super.emit("igrobar:failed", this.igrobarFailure || new Error(errorText(this.igrobarFatal)));
        }
      } catch (err) {
        super.emit("igrobar:failed", err);
      }
    }
  }
  const launcher = new IgrobarLaunch();
  wireProgress(launcher, buildId);
  return launcher;
}

// ---------- Java ----------

/**
 * Какая Java нужна версии Minecraft. Скачивает её сама библиотека
 * minecraft-java-core (официальные сборки Java от Mojang, папка
 * runtime/<имя> в папке игры) — по полю javaVersion из файла версии.
 * У игрока Java может вообще не быть установлена: лаунчер всегда
 * использует свою, системная Java не нужна. Эта функция нужна только
 * чтобы написать в журнал, какая Java будет использоваться.
 */
function requiredJava(mcVersion) {
  const m = /^1\.(\d+)(?:\.(\d+))?/.exec(String(mcVersion || ""));
  if (!m) return 21; // снапшоты и новые версии
  const minor = parseInt(m[1], 10);
  const patch = parseInt(m[2] || "0", 10);
  if (minor <= 16) return 8;
  if (minor === 17) return 16;
  if (minor < 20 || (minor === 20 && patch < 5)) return 17;
  return 21;
}

function javaLine(build) {
  launcherLine(build.id, `Java ${requiredJava(build.mc_version)} для Minecraft ${build.mc_version} — своя у лаунчера, скачивается автоматически при первом запуске`);
}

// ---------- сервер IGROBAR ----------

/** Перед установкой/запуском сборки сервера подтягиваем свежие параметры
 * (версия, NeoForge, адрес) с GitHub. Ждём не больше 6 секунд — без
 * интернета играем с последними известными параметрами. */
async function freshBuild(buildId) {
  const build = builds.get(buildId);
  if (!build || build.kind !== "server") return build;
  try {
    const changed = await Promise.race([builds.refreshServerProfiles(), sleep(6000).then(() => false)]);
    const fresh = builds.get(buildId);
    if (changed && fresh && builds.signature(fresh) !== builds.signature(build)) {
      launcherLine(buildId, `Сервер ${fresh.name} перешёл на Minecraft ${fresh.mc_version}, ${fresh.loader_type} ${fresh.loader_version} — сборка обновится`);
    }
    return fresh || build;
  } catch (err) {
    return build;
  }
}

function addServerToList(build) {
  try {
    const res = serverList.ensure(build);
    if (res.changed) launcherLine(build.id, `Сервер ${res.address} добавлен в «Сетевую игру»`);
  } catch (err) {
    launcherLine(build.id, `Не удалось добавить сервер в список: ${errorText(err)}`);
  }
}

// ---------- установка ----------

function placeholderAuth() {
  // Для загрузки файлов аккаунт не нужен — подставляем технический офлайн.
  return {
    access_token: "0",
    client_token: "0",
    uuid: "00000000000000000000000000000000",
    name: "Player",
    user_properties: "{}",
    meta: { online: false, type: "legacy" },
  };
}

function installFiles(build, token) {
  const launcher = makeLauncher("install", build.id, token);
  return new Promise((resolve, reject) => {
    launcher.on("igrobar:installed", resolve);
    launcher.on("igrobar:failed", (err) => reject(err instanceof Error ? err : new Error(errorText(err))));
    launcher.Launch(baseOptions(build, placeholderAuth())).catch(reject);
  });
}

async function syncModpackFor(build, { strict }) {
  if (!builds.isModpackCapable(build)) return;
  if (!builds.modpackEnabled(build)) {
    launcherLine(build.id, "Автообновление модпака выключено в настройках");
    return;
  }
  try {
    const result = await modpack.sync(build.id, { onProgress: (p, t) => setProgress(build.id, p, t) });
    if (result.updated && (result.reason === "missing" || result.reason === "changed")) {
      launcherLine(build.id, `Моды модпака не совпадали с сервером (${result.restored}) — модпак поставлен заново`);
    } else if (result.updated) {
      launcherLine(build.id, `Модпак обновлён до ${result.release}: ${result.added} файлов`);
    } else if (!result.skipped) launcherLine(build.id, "Модпак актуален");
    if (result.enabled) launcherLine(build.id, `Включены выключенные моды модпака: ${result.enabled}`);
    if (result.moved) launcherLine(build.id, `Моды не из модпака (${result.moved}) перенесены в папку «${result.extraDir}» — с ними сервер не пустит`);
  } catch (err) {
    if (cancelCtl.isCancelled(err)) throw err;
    // Без полного модпака на сервер не зайти — игру не запускаем.
    // Если все файлы на месте и не получилось только проверить обновление
    // (например, нет интернета) — можно играть с текущими модами.
    if (strict || !modpack.isComplete(build)) {
      throw new Error(`Модпак сервера не установлен: ${errorText(err)}. Проверьте интернет и нажмите ещё раз — без модпака игра не запустится`);
    }
    launcherLine(build.id, `Не удалось проверить обновление модпака: ${errorText(err)} — запускаю с текущими модами`);
    // без сети всё равно убираем то, с чем сервер точно не пустит
    try {
      const tidy = modpack.tidyLocal(build.id);
      if (tidy.enabled) launcherLine(build.id, `Включены выключенные моды модпака: ${tidy.enabled}`);
      if (tidy.moved) launcherLine(build.id, `Моды не из модпака (${tidy.moved}) перенесены в папку «${tidy.extraDir}» — с ними сервер не пустит`);
    } catch (e) {
      /* не мешаем запуску */
    }
  }
}

// ---------- отмена установки и уборка ----------

function otherBusy(buildId) {
  return [...sessions.entries()].some(([id, st]) => id !== buildId && st.status !== "idle");
}

const CACHE_ARCHIVE = /^modpack-.*\.zip(?:\.part)?$/;
function cacheArchives() {
  try {
    return fs.readdirSync(paths.CACHE_DIR).filter((f) => CACHE_ARCHIVE.test(f));
  } catch (err) {
    return [];
  }
}

async function walkFiles(root, rel, out, skip) {
  let entries;
  try {
    entries = await fs.promises.readdir(rel ? path.join(root, rel) : root, { withFileTypes: true });
  } catch (err) {
    return;
  }
  for (const entry of entries) {
    const r = rel ? path.join(rel, entry.name) : entry.name;
    if (skip(r)) continue;
    if (entry.isDirectory()) {
      out.dirs.add(r);
      await walkFiles(root, r, out, skip);
    } else out.files.add(r);
  }
}

/** Какие файлы уже были до установки. Смотрим папку самой сборки и общие
 * папки игры (версии, библиотеки, ассеты, Java). Папки других сборок не
 * трогаем никогда. Если параллельно ставится/запущена другая сборка —
 * общие файлы тоже не трогаем: они могут быть нужны ей. */
function installSkipper(build, withShared) {
  const own = builds.instanceName(build).toLowerCase();
  return (rel) => {
    const parts = rel.split(path.sep);
    if (parts[0].toLowerCase() === "instances") return parts.length >= 2 && parts[1].toLowerCase() !== own;
    return !withShared;
  };
}

async function snapshotInstall(build) {
  const root = settings.gameDir();
  const snap = { root, build, files: new Set(), dirs: new Set(), cache: new Set(cacheArchives()) };
  await walkFiles(root, "", snap, installSkipper(build, true));
  return snap;
}

/** Удаляет всё, что появилось за время отменённой установки. */
async function cleanupInstall(snap) {
  if (!snap) return 0;
  const withShared = !otherBusy(snap.build.id);
  const now = { files: new Set(), dirs: new Set() };
  await walkFiles(snap.root, "", now, installSkipper(snap.build, withShared));
  let removed = 0;
  const rm = async (target, opts = {}) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.promises.rm(target, { force: true, ...opts });
        return true;
      } catch (err) {
        await sleep(400); // файл ещё держит антивирус
      }
    }
    return false;
  };
  for (const rel of now.files) {
    if (snap.files.has(rel)) continue;
    if (await rm(path.join(snap.root, rel))) removed += 1;
  }
  // Новые пустые папки — от самых глубоких к верхним.
  const depth = (r) => r.split(path.sep).length;
  const newDirs = [...now.dirs].filter((d) => !snap.dirs.has(d)).sort((a, b) => depth(b) - depth(a));
  for (const rel of newDirs) {
    try {
      fs.rmdirSync(path.join(snap.root, rel));
    } catch (err) {
      /* в папке остались чужие/занятые файлы */
    }
  }
  // Скачанный за это время архив модпака (и его недокачанная часть).
  for (const f of cacheArchives()) {
    if (!snap.cache.has(f) && (await rm(path.join(paths.CACHE_DIR, f)))) removed += 1;
  }
  return removed;
}

/** Кнопка «Отмена» во время установки или подготовки запуска. */
function cancel(buildId) {
  const s = session(buildId);
  if (!s.token || s.token.cancelled) return false;
  launcherLine(buildId, "Отмена…");
  setStatus(buildId, "cancelling", { percent: null, text: "Отмена…" });
  cancelCtl.cancel(s.token);
  return true;
}

/** Ждёт либо окончания работы, либо нажатия «Отмена» (что раньше). */
function untilDoneOrCancelled(work, token) {
  return Promise.race([
    work,
    token.whenCancelled.then(() => {
      throw cancelledError();
    }),
  ]);
}

// ---------- установка сборки ----------

async function install(buildId) {
  const before = builds.get(buildId);
  if (!before) throw new Error("Сборка не найдена");
  // Новая сборка, которая ни разу не ставилась: при отмене убираем её
  // целиком (и из списка «Установленные»). Сборку сервера и уже
  // ставившиеся сборки (переустановка) не удаляем — только скачанное.
  const removeOnCancel = before.kind !== "server" && !before.installed && !before.installed_signature;
  const s = session(buildId);
  if (s.status !== "idle") throw new Error("Сборка уже устанавливается или запущена");
  const token = cancelCtl.createToken();
  s.token = token;
  setStatus(buildId, "installing", { percent: 0, text: "Подготовка…" });
  let snap = null;
  const work = cancelCtl.run(token, async () => {
    const build = await freshBuild(buildId);
    cancelCtl.throwIfCancelled(token);
    snap = await snapshotInstall(build);
    cancelCtl.throwIfCancelled(token);
    launcherLine(buildId, `Установка ${build.name}: Minecraft ${build.mc_version}${build.loader_type !== "vanilla" ? `, ${build.loader_type} ${versions.loaderLabel(build)}` : ""}`);
    javaLine(build);
    await installFiles(build, token);
    cancelCtl.throwIfCancelled(token);
    await syncModpackFor(build, { strict: true });
    cancelCtl.throwIfCancelled(token);
    addServerToList(build);
    await skinMod.prepare(build, accounts.selected(), (line) => launcherLine(buildId, line));
    cancelCtl.throwIfCancelled(token);
  });
  work.then(
    () => cancelCtl.finish(token),
    () => cancelCtl.finish(token)
  );
  try {
    await untilDoneOrCancelled(work, token);
    s.token = null;
    builds.markInstalled(buildId);
    launcherLine(buildId, "Установка завершена");
    setStatus(buildId, "idle");
    return builds.get(buildId);
  } catch (err) {
    s.token = null;
    if (token.cancelled) {
      // Даём загрузкам остановиться (обычно доли секунды), потом убираем
      // всё, что успело скачаться за эту установку.
      let settled = false;
      const settledPromise = work.then(
        () => (settled = true),
        () => (settled = true)
      );
      await Promise.race([settledPromise, sleep(5000)]);
      setStatus(buildId, "cancelling", { percent: null, text: "Удаление скачанного…" });
      let removed = 0;
      try {
        removed = await cleanupInstall(snap);
      } catch (e) {
        /* что не удалилось — не страшно */
      }
      if (removeOnCancel) {
        try {
          builds.remove(buildId);
        } catch (e) {
          /* уже удалена */
        }
      }
      // Если установщик ещё что-то дописывал (например, распаковка Java),
      // уберём и это, когда он остановится.
      if (!settled && snap) settledPromise.then(() => cleanupInstall(snap)).catch(() => {});
      launcherLine(buildId, removed ? `Установка отменена — удалено скачанных файлов: ${removed}` : "Установка отменена");
      setStatus(buildId, "idle");
      const error = cancelledError();
      error.buildRemoved = removeOnCancel;
      throw error;
    }
    launcherLine(buildId, `Ошибка установки: ${errorText(err)}`);
    setStatus(buildId, "idle");
    throw new Error(errorText(err));
  }
}

// ---------- запуск ----------

/**
 * Вылет после того, как менялись моды: причина «моды менялись после
 * последнего удачного запуска» с кнопкой «Откатить моды».
 */
async function rollbackReason(buildId) {
  try {
    const res = await modHistory.changes(buildId);
    if (!res.available || !res.changes.length) return null;
    const what = {
      updated: (c) => `обновлён «${c.name}» (${c.from} → ${c.to})`,
      added: (c) => `добавлен «${c.name}»`,
      removed: (c) => `удалён «${c.name}»`,
      enabled: (c) => `включён «${c.name}»`,
      disabled: (c) => `выключен «${c.name}»`,
    };
    const list = res.changes.slice(0, 3).map((c) => what[c.type](c));
    const more = res.changes.length > 3 ? ` и ещё ${res.changes.length - 3}` : "";
    return {
      title: "После последнего удачного запуска менялись моды",
      text: `С тех пор ${list.join(", ")}${more}. Скорее всего, виновато последнее изменение — его можно откатить.`,
      fix: { action: "rollback", label: "Откатить моды" },
    };
  } catch (err) {
    return null;
  }
}

/** Для кнопок «Исправить» в разборе вылета: память и кто управляет модами. */
function crashContext(buildId) {
  const build = builds.get(buildId);
  if (!build) return null;
  const capable = builds.isModpackCapable(build);
  return {
    build,
    ramMb: ramFor(build).mb,
    totalMb: settings.totalRamMb(),
    modpackCapable: capable,
    modpackManaged: capable && builds.modpackEnabled(build),
  };
}

let windowHooks = { onGameStart: () => {}, onAllGamesClosed: () => {} };

function setWindowHooks(hooks) {
  windowHooks = { ...windowHooks, ...hooks };
}

function anyRunning() {
  return [...sessions.values()].some((s) => s.status === "running");
}

/** Запущенные сборки сервера и ник игрока в них (presence проверяет, онлайн ли он). */
function serverSessions() {
  const out = [];
  for (const [buildId, s] of sessions) {
    if (s.status !== "running" || !s.nick) continue;
    const build = builds.get(buildId);
    if (build && build.kind === "server") out.push({ buildId, nick: s.nick });
  }
  return out;
}

/** Итоги игры: сколько играли, сколько скриншотов, рекорд — в интерфейс. */
function sessionSummary(build, summary) {
  if (!summary || summary.ms < 60 * 1000) return; // запуск на полминуты — не сессия
  let screenshots = 0;
  try {
    const dir = path.join(builds.instanceDir(build), "screenshots");
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(png|jpe?g)$/i.test(f)) continue;
      if (fs.statSync(path.join(dir, f)).mtimeMs >= summary.started - 1000) screenshots += 1;
    }
  } catch (err) {
    /* нет папки скриншотов */
  }
  broadcast("game:session", { ...summary, buildName: build.name, screenshots });
}

async function launch(buildId, opts = {}) {
  let build = builds.get(buildId);
  if (!build) throw new Error("Сборка не найдена");
  const s = session(buildId);
  if (s.status !== "idle") throw new Error(s.status === "running" ? "Эта сборка уже запущена" : "Сборка сейчас устанавливается");

  s.lines = [];
  s.exitCode = null;
  s.crash = [];
  openLogFile(buildId);
  broadcast("game:log-reset", { buildId });
  const token = cancelCtl.createToken();
  s.token = token;
  setStatus(buildId, "preparing", { percent: 0, text: "Подготовка…" });

  const work = cancelCtl.run(token, async () => {
    const auth = await accounts.launchAuth((line) => launcherLine(buildId, line));
    launcherLine(buildId, `Аккаунт: ${auth.account.name} (${auth.account.type})`);
    if (auth.offline) {
      launcherLine(buildId, "Нет интернета — запускаю без проверки аккаунта: одиночные миры и установленные сборки работают, на сервер без интернета не зайти");
    }

    build = await freshBuild(buildId);
    if (!build.installed) javaLine(build);
    await syncModpackFor(build, { strict: false });
    addServerToList(build);
    await skinMod.prepare(build, auth.account, (line) => launcherLine(buildId, line), { offline: !!auth.offline });

    // без интернета сразу на сервер не подключаемся — игра откроет главное меню
    const connectArgs = auth.offline ? [] : await quickConnectArgs(build, !!opts.connect);
    if (connectArgs.length) launcherLine(buildId, `После загрузки игра сразу подключится к ${build.server_address}`);
    const options = baseOptions(build, auth.authenticator, auth.jvmArgs, connectArgs);
    for (const note of javaEnvNotes) launcherLine(buildId, note);
    const ram = ramFor(build);
    launcherLine(buildId, `Память для игры: ${(ram.mb / 1024).toFixed(ram.mb % 1024 ? 1 : 0)} ГБ (${ram.mb} МБ) — ${ram.own ? "своя для этой сборки" : "как в «Настройках»"}`);
    const expectedCwd = normalizeDir(path.join(options.path, "instances", options.instance));
    cancelCtl.throwIfCancelled(token);
    const launcher = makeLauncher("launch", buildId, token);

    setStatus(buildId, "installing", { percent: 0, text: "Проверка файлов игры…" });

    await new Promise((resolve, reject) => {
      let started = false;
      const watcher = (child, args) => {
        const opts = args[2] || {};
        if (started || token.cancelled || normalizeDir(opts.cwd) !== expectedCwd) return;
        started = true;
        s.token = null; // игра запущена — отменять уже нечего, есть «Остановить»
        launcher.igrobarSpawned = true;
        spawnWatchers.delete(watcher);
        s.child = child;
        child.on("exit", (code) => {
          s.exitCode = code;
        });
        builds.markInstalled(buildId);
        builds.update(buildId, { last_played: Date.now() });
        setStatus(buildId, "running");
        launcherLine(buildId, "Игра запущена");
        stats.gameStarted(buildId, auth.account && auth.account.id);
        s.nick = auth.account ? auth.account.name : null;
        usage.gameLaunched(build);
        discordRpc.playing(build);
        windowHooks.onGameStart(buildId);
        resolve();
      };
      spawnWatchers.add(watcher);

      launcher.on("data", (chunk) => pushLines(buildId, chunk, true));
      launcher.on("close", async (code) => {
        if (!started) return; // процесс убит отменой до запуска игры
        const exitCode = typeof code === "number" ? code : s.exitCode;
        s.exitCode = exitCode;
        s.child = null;
        pushLines(buildId, tr(`--- Игра завершилась с кодом ${exitCode ?? "?"} ---`));
        if (s.logStream) {
          s.logStream.end();
          s.logStream = null;
        }
        setStatus(buildId, "idle");
        const summary = stats.gameStopped(buildId);
        const crashed = exitCode !== 0 && exitCode !== null;
        s.crash = crashed ? crash.analyze(s.lines, exitCode, crashContext(buildId)) : [];
        if (crashed) {
          const reason = await rollbackReason(buildId);
          if (reason) s.crash.push(reason);
        } else if (summary && summary.ms >= 60 * 1000) {
          // игрок побывал в мире — этот набор модов рабочий, к нему можно будет откатиться
          modHistory.markWorking(buildId).catch(() => {});
        }
        if (!crashed && settings.get().session_summary !== false) sessionSummary(build, summary);
        if (summary && summary.accountId) leaderboard.submitSoon(summary.accountId);
        for (const reason of s.crash) launcherLine(buildId, `Вероятная причина: ${reason.title}. ${reason.text}`);
        broadcast("game:exited", { buildId, exitCode, crashed, reasons: s.crash });
        if (!anyRunning()) {
          windowHooks.onAllGamesClosed();
          discordRpc.idle();
        }
      });
      launcher.on("igrobar:failed", (err) => {
        spawnWatchers.delete(watcher);
        if (!started) reject(err instanceof Error ? err : new Error(errorText(err)));
        else launcherLine(buildId, `Ошибка: ${errorText(err)}`);
      });
      launcher.Launch(options).catch((err) => {
        spawnWatchers.delete(watcher);
        reject(err);
      });
    });
  });
  work.then(
    () => cancelCtl.finish(token),
    () => cancelCtl.finish(token)
  );

  try {
    await untilDoneOrCancelled(work, token);
    return publicState(buildId);
  } catch (err) {
    s.token = null;
    if (token.cancelled) {
      launcherLine(buildId, "Запуск отменён");
      if (s.logStream) {
        s.logStream.end();
        s.logStream = null;
      }
      setStatus(buildId, "idle");
      const error = new cancelCtl.CancelledError(tr("Запуск отменён"));
      throw error;
    }
    launcherLine(buildId, `Не удалось запустить: ${errorText(err)}`);
    if (s.logStream) {
      s.logStream.end();
      s.logStream = null;
    }
    setStatus(buildId, "idle");
    const error = new Error(errorText(err));
    error.code = err && err.code;
    throw error;
  }
}

function stop(buildId) {
  const s = session(buildId);
  if (!s.child) return false;
  const pid = s.child.pid;
  launcherLine(buildId, "Остановка игры…");
  if (process.platform === "win32" && pid) {
    // Завершаем дерево процессов: java может порождать дочерние.
    childProcess.execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  } else {
    s.child.kill("SIGTERM");
  }
  return true;
}

function logs(buildId) {
  return session(buildId).lines;
}

/** Вероятные причины последнего вылета (для «Журнала игры»). */
function crashInfo(buildId) {
  return session(buildId).crash || [];
}

function clearLogs(buildId) {
  session(buildId).lines = [];
  broadcast("game:log-reset", { buildId });
  return true;
}

function report(buildId) {
  const build = builds.get(buildId);
  const s = session(buildId);
  const total = Math.round(os.totalmem() / 1024 / 1024);
  const head = [
    "=== Отчёт Igrobar Launcher ===",
    `Лаунчер: ${app.getVersion()}`,
    `Система: ${os.type()} ${os.release()} (${os.arch()}), ОЗУ ${total} МБ`,
    build ? `Сборка: ${build.name} — Minecraft ${build.mc_version}, ${build.loader_type} ${versions.loaderLabel(build)}` : "",
    build ? `Память для игры: ${ramFor(build).mb} МБ${ramFor(build).own ? " (своя для сборки)" : ""}` : "",
    `Код выхода: ${s.exitCode ?? "—"}`,
    "",
    "=== Последние строки журнала ===",
  ].filter((l) => l !== null);
  const tail = s.lines.slice(-400).map((l) => l.text);
  return [...head, ...tail].join("\n");
}

function isBusy() {
  return [...sessions.values()].some((s) => s.status !== "idle");
}

module.exports = { install, cancel, launch, stop, logs, crashInfo, clearLogs, report, allStates, publicState, setWindowHooks, anyRunning, serverSessions, isBusy };
