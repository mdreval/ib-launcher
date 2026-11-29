/**
 * Таблица лидеров: сколько наиграно через Igrobar Launcher (по аккаунтам).
 *
 * Время берётся из статистики профиля (services/stats.js → accounts[id].ms —
 * только время в мире/на сервере, без загрузки и меню) и
 * отправляется на сервер IGROBAR (тот же Cloudflare Worker, что и скины):
 *   PUT    /api/playtime/<ник>   { minutes }   — Authorization: Bearer <ключ установки>
 *   DELETE /api/playtime/<ник>                 — убрать себя из таблицы
 *   GET    /api/playtime/top                   — первые 50
 * Ник защищён тем же ключом, что и скин: занять чужой ник нельзя.
 * Сервер не даёт «накрутить» время: прибавка не больше, чем прошло времени.
 *
 * Выключается настройкой leaderboard: false — тогда лаунчер убирает игрока
 * из таблицы и больше ничего не отправляет (саму таблицу смотреть можно).
 */

const accounts = require("./accounts");
const settings = require("./settings");
const stats = require("./stats");
const skinCloud = require("./skinCloud");
const { request, fetchJson } = require("../core/http");

const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
const TOP_TTL = 60 * 1000;

let topCache = null; // { at, data }
const timers = new Map();

function enabled() {
  return settings.get().leaderboard !== false;
}

function minutesOf(accountId) {
  const a = stats.get().accounts[accountId];
  return a ? Math.floor(a.ms / 60000) : 0;
}

async function send(method, name, body) {
  return request(`${skinCloud.baseUrl()}/api/playtime/${encodeURIComponent(name)}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${skinCloud.playerKey()}` },
    timeout: 10000,
    allowError: true,
  });
}

/** Отправить время одного аккаунта. */
async function submit(accountId) {
  if (!enabled()) return false;
  const account = accounts.list().find((a) => a.id === accountId);
  if (!account || !NAME_RE.test(String(account.name || ""))) return false;
  const minutes = minutesOf(accountId);
  if (minutes < 1) return false;
  const res = await send("PUT", account.name, { minutes });
  if (res.ok) topCache = null;
  return res.ok;
}

/** После игры — через пару секунд, в фоне. */
function submitSoon(accountId) {
  if (!accountId || !enabled()) return;
  clearTimeout(timers.get(accountId));
  timers.set(
    accountId,
    setTimeout(() => {
      timers.delete(accountId);
      submit(accountId).catch(() => {});
    }, 3000)
  );
}

/** При запуске лаунчера — все аккаунты, у которых есть наигранное время. */
async function syncAll() {
  if (!enabled()) return;
  for (const a of accounts.list()) {
    try {
      await submit(a.id);
    } catch (err) {
      /* нет сети — в следующий раз */
    }
  }
}

/** Игрок выключил участие — убираем его ники из таблицы. */
async function removeAll() {
  for (const a of accounts.list()) {
    if (!NAME_RE.test(String(a.name || ""))) continue;
    try {
      await send("DELETE", a.name);
    } catch (err) {
      /* не получилось — не страшно */
    }
  }
  topCache = null;
}

/** Таблица: [{ name, minutes, place }] + где в ней мои аккаунты. */
async function top(force = false) {
  if (!force && topCache && Date.now() - topCache.at < TOP_TTL) return topCache.data;
  let raw;
  try {
    raw = await fetchJson(`${skinCloud.baseUrl()}/api/playtime/top`, { timeout: 10000 });
  } catch (err) {
    // 404 — на Cloudflare ещё старый Worker без таблицы лидеров
    if (err && err.status === 404) throw new Error("Таблица лидеров пока не включена на сервере IGROBAR — скоро заработает");
    throw err;
  }
  const mine = new Set(accounts.list().map((a) => String(a.name || "").toLowerCase()));
  const players = (raw.players || []).map((p, i) => ({
    place: i + 1,
    name: String(p.name),
    minutes: Number(p.minutes) || 0,
    mine: mine.has(String(p.name).toLowerCase()),
  }));
  const data = { players, total: raw.total || players.length, updated: raw.updated || Date.now(), enabled: enabled() };
  topCache = { at: Date.now(), data };
  return data;
}

function start() {
  setTimeout(() => syncAll().catch(() => {}), 20 * 1000);
}

module.exports = { start, submit, submitSoon, syncAll, removeAll, top };
