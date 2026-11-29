/**
 * Фоновые дела, пока открыт лаунчер (в том числе свёрнутый в трей):
 *
 *  - раз в минуту проверяет сервер IGROBAR: онлайн, кто играет —
 *    и рассылает это в интерфейс (главная показывает список игроков);
 *  - если зашёл кто-то из друзей (settings.friends) — системное уведомление;
 *  - раз в 30 минут тихо обновляет модпак сервера, если на GitHub вышел новый
 *    (только когда игра не запущена и сборка уже установлена);
 *  - сервер лежал и снова поднялся — уведомление «IGROBAR снова в сети»
 *    (settings.server_back_notifications);
 *  - за 10 минут до ежедневного рестарта (restart_time в server_profiles.json),
 *    если игра запущена, — напоминание (settings.restart_notifications).
 *
 * Список игроков сервер отдаёт не целиком: обычно до 12 ников (так устроен
 * протокол Minecraft), а некоторые серверы скрывают его совсем. Поэтому при
 * большом онлайне друга можно и не увидеть.
 */

const { Notification } = require("electron");

const builds = require("./builds");
const settings = require("./settings");
const serverStatus = require("../core/serverStatus");
const restart = require("../../shared/restart");
const stats = require("./stats");
const dynmap = require("./dynmap");
const { broadcast } = require("../core/broadcast");
const { tr } = require("../core/i18n");

const STATUS_EVERY = 60 * 1000;
const MODPACK_EVERY = 30 * 60 * 1000;

let last = null; // последний статус
let lastNames = null; // Set ников прошлой проверки
let statusTimer = null;
let modpackTimer = null;
let deps = {}; // { game, modpack, showWindow }
let offlineStreak = 0; // сколько проверок подряд сервер не отвечал
let restartTimer = null;
let restartNotified = 0; // о каком рестарте (время) уже напомнили

// «Снова в сети» — только если сервер не отвечал хотя бы 2 проверки подряд
// (около двух минут): одна неудачная проверка — ещё не падение сервера.
const BACK_AFTER_FAILS = 2;
const RESTART_WARN_MS = 10 * 60 * 1000;

function serverBuild() {
  return builds.list().find((b) => b.kind === "server") || null;
}

async function checkStatus() {
  const server = serverBuild();
  const address = server && (server.status_address || server.server_address);
  if (!address) return null;
  let st;
  try {
    st = await serverStatus.ping(address);
  } catch (err) {
    st = { online: false };
  }
  st.checked_at = Date.now();
  last = st;
  broadcast("server:status", st);

  confirmInWorld(st).catch(() => {});

  if (!st.online) offlineStreak += 1;
  else {
    if (offlineStreak >= BACK_AFTER_FAILS) serverBack(server, offlineStreak);
    offlineStreak = 0;
  }

  const names = new Set((st.names || []).map((n) => n.toLowerCase()));
  if (lastNames && st.online) {
    const s = settings.get();
    if (s.friend_notifications !== false && Notification.isSupported()) {
      for (const friend of s.friends || []) {
        const key = friend.toLowerCase();
        if (names.has(key) && !lastNames.has(key)) notify(friend, server);
      }
    }
  }
  if (st.online) lastNames = names;
  return st;
}

function notify(friend, server) {
  try {
    const n = new Notification({
      title: tr(`${friend} зашёл на ${server ? server.name : "сервер"}`),
      body: tr("Нажмите, чтобы открыть лаунчер"),
      silent: false,
    });
    n.on("click", () => deps.showWindow && deps.showWindow());
    n.show();
  } catch (err) {
    /* уведомления недоступны */
  }
}

/**
 * Игра на сервере IGROBAR запущена — а игрок правда на сервере, а не в меню?
 * Сервер видит его онлайн (Dynmap или список статуса) — время идёт; точно не
 * видит — игрок в меню, время стоит. Не уверены — решает журнал игры (game.js).
 */
async function confirmInWorld(st) {
  const list = deps.game && deps.game.serverSessions ? deps.game.serverSessions() : [];
  if (!list.length) return;
  let dyn = null;
  try {
    dyn = await dynmap.players();
  } catch (err) {
    dyn = null;
  }
  const online = !!(st && st.online);
  const dynNames = dyn ? new Set(dyn.players.map((p) => p.name.toLowerCase())) : null;
  const statusNames = online ? new Set((st.names || []).map((n) => n.toLowerCase())) : null;
  const sampleFull = online && st.players <= (st.names || []).length; // в статусе перечислены все
  const dynFull = !!(dyn && online && dyn.players.length >= st.players); // Dynmap показывает всех
  for (const { buildId, nick } of list) {
    const n = String(nick).toLowerCase();
    if ((dynNames && dynNames.has(n)) || (statusNames && statusNames.has(n))) stats.setInWorld(buildId, true);
    else if ((st && !st.online) || sampleFull || dynFull) stats.setInWorld(buildId, false);
  }
}

function showNotification(title, body) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: false });
    n.on("click", () => deps.showWindow && deps.showWindow());
    n.show();
  } catch (err) {
    /* уведомления недоступны */
  }
}

/** Сервер снова отвечает после падения/рестарта. */
function serverBack(server, fails) {
  const name = server ? server.name : "Сервер";
  broadcast("server:back", { name, downFor: fails * STATUS_EVERY });
  if (settings.get().server_back_notifications === false) return;
  showNotification(tr(`${name} снова в сети`), tr("Можно заходить — нажмите, чтобы открыть лаунчер"));
}

/** Напоминание о ежедневном рестарте, пока идёт игра. */
function checkRestart() {
  const server = serverBuild();
  if (!server || !server.restart_time) return;
  const next = restart.nextRestart(server.restart_time, server.restart_timezone);
  if (!next) return;
  const left = next - Date.now();
  if (left > RESTART_WARN_MS || left <= 0 || restartNotified === next) return;
  restartNotified = next;
  broadcast("server:restart-soon", { name: server.name, at: next });
  if (settings.get().restart_notifications === false) return;
  if (!deps.game || !deps.game.anyRunning || !deps.game.anyRunning()) return;
  const minutes = Math.max(1, Math.round(left / 60000));
  showNotification(tr(`Рестарт ${server.name} через ${minutes} мин`), tr("Сервер перезапускается каждый день в это время — успейте сохраниться"));
}

async function silentModpack() {
  const s = settings.get();
  if (s.silent_modpack === false || !deps.modpack || !deps.game) return;
  const server = serverBuild();
  if (!server || !server.installed || !builds.isModpackCapable(server) || !builds.modpackEnabled(server)) return;
  if (deps.game.isBusy()) return;
  try {
    const res = await deps.modpack.sync(server.id, {});
    if (res && res.updated) broadcast("modpack:background", { buildId: server.id, release: res.release, reason: res.reason });
  } catch (err) {
    /* не получилось — попробуем при запуске игры */
  }
}

function start(options) {
  deps = options || {};
  if (statusTimer) return;
  setTimeout(checkStatus, 3000);
  statusTimer = setInterval(checkStatus, STATUS_EVERY);
  setTimeout(silentModpack, 2 * 60 * 1000);
  modpackTimer = setInterval(silentModpack, MODPACK_EVERY);
  restartTimer = setInterval(checkRestart, 30 * 1000);
}

function stop() {
  clearInterval(statusTimer);
  clearInterval(modpackTimer);
  clearInterval(restartTimer);
  statusTimer = null;
  modpackTimer = null;
  restartTimer = null;
}

/** Последний статус (или проверка сейчас). */
async function status({ force = false } = {}) {
  if (!force && last && Date.now() - last.checked_at < 30000) return last;
  return checkStatus();
}

module.exports = { start, stop, status };
