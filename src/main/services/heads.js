/**
 * Лица игроков (для списка «Онлайн», друзей и таблицы лидеров).
 *
 * Скин по нику ищется по порядку:
 *   1) свой аккаунт в этом лаунчере — скин, выбранный во вкладке «Скин»;
 *   2) сервер скинов IGROBAR (Cloudflare Worker) — скин, который игрок
 *      поставил в своём Igrobar Launcher (из редактора, с сайта, с Ely.by…);
 *   3) Ely.by;
 *   4) Microsoft (Mojang);
 *   ничего не нашлось — null (в интерфейсе стандартный Стив).
 * Скачивает main-процесс: окно лаунчера грузит картинки только по https,
 * а Ely.by отдаёт скины по http — из окна они не показывались.
 *
 * Кэш: в памяти и на диске (cache/heads), на 1 час; «нет скина» — на 30 минут.
 * Свой аккаунт кэш не использует — смена своего скина видна сразу.
 */

const fs = require("fs");
const path = require("path");

const paths = require("../paths");
const accounts = require("./accounts");
const skins = require("./skins");
const skinCloud = require("./skinCloud");
const { fetchJson, fetchBuffer } = require("../core/http");

const DIR = path.join(paths.CACHE_DIR, "heads");
const TTL = 3600 * 1000;
const MISS_TTL = 30 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;

const memory = new Map(); // ник (lower) -> { at, dataUrl|null }
const inflight = new Map();

const toDataUrl = (buf) => `data:image/png;base64,${buf.toString("base64")}`;

function isPng(buf) {
  try {
    skins.validatePng(buf);
    return true;
  } catch (err) {
    return false;
  }
}

async function tryBuffer(url) {
  try {
    const buf = await fetchBuffer(url, { timeout: 8000 });
    return isPng(buf) ? buf : null;
  } catch (err) {
    return null;
  }
}

async function fromAccount(name) {
  const account = accounts.list().find((a) => String(a.name).toLowerCase() === name.toLowerCase());
  if (!account) return null;
  const stored = skins.get(account.id);
  if (!stored || !stored.custom) return null;
  try {
    return skins.dataUrlToBuffer(stored.dataUrl);
  } catch (err) {
    return null;
  }
}

async function fromLauncherCloud(name) {
  return tryBuffer(`${skinCloud.baseUrl()}/skins/${encodeURIComponent(name)}.png`);
}

async function fromEly(name) {
  try {
    const t = await fetchJson(`https://skinsystem.ely.by/textures/${encodeURIComponent(name)}`, { timeout: 8000 });
    if (t && t.SKIN && t.SKIN.url) return tryBuffer(t.SKIN.url.replace(/^http:/, "https:"));
  } catch (err) {
    /* нет на Ely.by */
  }
  return null;
}

async function fromMojang(name) {
  try {
    const profile = await fetchJson(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`, { timeout: 8000 });
    if (!profile || !profile.id) return null;
    const session = await fetchJson(`https://sessionserver.mojang.com/session/minecraft/profile/${profile.id}`, { timeout: 8000 });
    const prop = (session.properties || []).find((p) => p.name === "textures");
    if (!prop) return null;
    const textures = JSON.parse(Buffer.from(prop.value, "base64").toString("utf8")).textures || {};
    if (textures.SKIN && textures.SKIN.url) return tryBuffer(textures.SKIN.url.replace(/^http:/, "https:"));
  } catch (err) {
    /* не лицензионный ник */
  }
  return null;
}

function diskFile(name) {
  return path.join(DIR, `${name.toLowerCase()}.png`);
}

function readDisk(name) {
  try {
    const file = diskFile(name);
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > TTL) return null;
    const buf = fs.readFileSync(file);
    return isPng(buf) ? buf : null;
  } catch (err) {
    return null;
  }
}

function writeDisk(name, buf) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(diskFile(name), buf);
  } catch (err) {
    /* кэш не важен */
  }
}

async function resolve(name) {
  // свой аккаунт — всегда свежий (игрок мог только что сменить скин)
  const own = await fromAccount(name);
  if (own) return toDataUrl(own);
  const cached = readDisk(name);
  if (cached) return toDataUrl(cached);
  for (const source of [fromLauncherCloud, fromEly, fromMojang]) {
    const buf = await source(name);
    if (buf) {
      writeDisk(name, buf);
      return toDataUrl(buf);
    }
  }
  return null;
}

/** Скин игрока (data:image/png) или null — тогда показываем Стива. */
async function get(name) {
  name = String(name || "");
  if (!NAME_RE.test(name)) return null;
  const key = name.toLowerCase();
  const hit = memory.get(key);
  if (hit && Date.now() - hit.at < (hit.dataUrl ? TTL : MISS_TTL)) return hit.dataUrl;
  if (inflight.has(key)) return inflight.get(key);
  const p = resolve(name)
    .catch(() => null)
    .then((dataUrl) => {
      memory.set(key, { at: Date.now(), dataUrl });
      inflight.delete(key);
      return dataUrl;
    });
  inflight.set(key, p);
  return p;
}

/** Свой скин сменился — забыть кэш этого ника. */
function forget(name) {
  const key = String(name || "").toLowerCase();
  memory.delete(key);
  try {
    fs.rmSync(diskFile(key), { force: true });
  } catch (err) {
    /* нет файла */
  }
}

module.exports = { get, forget };
