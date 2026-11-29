/**
 * Ссылки igrobar:// — открыть лаунчер и сразу что-то сделать.
 *
 *   igrobar://join            — зайти на сервер IGROBAR (поставит сборку, если её нет);
 *   igrobar://join/<id>       — то же для другого сервера из server_profiles.json;
 *   igrobar://pack/<КОД>      — установить сборку по короткому коду.
 *
 * Discord и Telegram не делают такие ссылки кликабельными, поэтому для
 * анонсов есть обычные https-адреса на Worker'е, которые перекидывают сюда:
 *   https://<worker>/join      и   https://<worker>/p/<КОД>
 * (см. server/igrobar-skins-worker.js).
 *
 * Windows передаёт ссылку в командной строке запуска (первый запуск или
 * second-instance), macOS — событием open-url.
 */

const path = require("path");
const { app } = require("electron");

const { broadcast } = require("../core/broadcast");

const SCHEME = "igrobar";
const CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

let pending = [];
let rendererReady = false;

/** Регистрирует лаунчер как программу для ссылок igrobar:// (в Windows — в реестре пользователя). */
function register() {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      // npm start: electron.exe + путь к проекту
      app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(SCHEME);
    }
  } catch (err) {
    /* не получилось — ссылки просто не будут открывать лаунчер */
  }
}

/** "k7f-2qx" → "K7F2QX" (или null). */
function normalizeCode(value) {
  const code = String(value || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "");
  return CODE_RE.test(code) ? code : null;
}

function parse(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch (err) {
    return null;
  }
  if (u.protocol !== `${SCHEME}:`) return null;
  const parts = [u.hostname, ...u.pathname.split("/")]
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch (err) {
        return p;
      }
    });
  const action = String(parts[0] || "").toLowerCase();
  if (action === "join") {
    const server = parts[1] && /^[A-Za-z0-9_-]{1,40}$/.test(parts[1]) ? parts[1] : null;
    return { type: "join", server };
  }
  if (action === "pack" || action === "code") {
    const code = normalizeCode(parts[1]);
    return code ? { type: "pack", code } : null;
  }
  return null;
}

/** Ссылка из аргументов командной строки (Windows). */
function fromArgv(argv) {
  return (argv || []).find((a) => typeof a === "string" && a.toLowerCase().startsWith(`${SCHEME}://`)) || null;
}

function handle(url) {
  const link = parse(url);
  if (!link) return false;
  if (rendererReady) broadcast("deeplink", link);
  else pending.push(link);
  return true;
}

/** Интерфейс загрузился: забирает ссылки, пришедшие до этого, дальше — событием. */
function take() {
  rendererReady = true;
  const list = pending;
  pending = [];
  return list;
}

/** Окно перезагрузилось/пересоздаётся — пока интерфейс не готов, копим ссылки. */
function rendererGone() {
  rendererReady = false;
}

module.exports = { register, parse, fromArgv, handle, take, rendererGone, normalizeCode, CODE_RE };
