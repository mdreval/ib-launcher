/**
 * Igrobar Skins — сервер скинов и статистики для Igrobar Launcher (Cloudflare Worker).
 *
 * Лаунчер загружает сюда скин и плащ игрока, а CustomSkinLoader в игре
 * берёт их отсюда по нику — так все игроки лаунчера видят скины друг друга.
 *
 * Нужно в настройках Worker'а:
 *   - Binding  KV namespace, имя переменной: SKINS
 *   - Binding  D1 database, имя переменной: DB   (статистика лаунчера)
 *   - Secret   ADMIN_KEY — длинный секретный ключ админа (сброс ников)
 *
 * Для игры (формат CustomSkinAPI, источник в CustomSkinLoader.json):
 *   GET  /<ник>.json              — профиль: { username, skins: { default|slim: hash }, cape: hash }
 *   GET  /textures/<hash>         — сама картинка (PNG)
 * Для просмотра в браузере:
 *   GET  /skins/<ник>.png, /capes/<ник>.png
 * Для лаунчера:
 *   PUT    /api/skin/<ник>        — загрузить скин/плащ. Тело JSON:
 *            { "skin": "<base64 png>" | null, "model": "default" | "slim", "cape": "<base64 png>" | null }
 *          Заголовок: Authorization: Bearer <ключ игрока>.
 *          Первый, кто загрузил скин для ника, становится его владельцем:
 *          дальше менять скин этого ника можно только с тем же ключом.
 *   DELETE /api/skin/<ник>        — удалить скин (владелец или админ).
 *          Админ с ?reset_owner=1 — ещё и «освобождает» ник (игрок потерял ключ).
 *
 * Статистика лаунчера (D1, таблица создаётся сама):
 *   POST /api/usage/ping   — { "id": "<32 hex>", "version": "2.0.6", "os": "win"|"mac"|"linux" }
 *                            лаунчер отмечается при запуске; в ответ — статистика
 *   POST /api/usage/launch — { "id": "<32 hex>", "mc": "1.21.1", "loader": "neoforge", "igrobar": true }
 *                            лаунчер сообщает о запуске игры (без названий сборок)
 *   GET  /api/usage/stats  — {
 *          installs, today, week,           — лаунчер: установки и сколько людей открывали
 *                                             его сегодня (по Москве/Киеву, UTC+3) и за 7 дней;
 *          versions: [{ version, count }],  — версии лаунчера у тех, кто открывал его за 30 дней;
 *          games: { today, week, total },   — сколько раз запускали игру;
 *          top: [{ mc, loader, igrobar, count }], top_total — топ-5 версий игры за 30 дней
 *        }
 *   Хранится только случайный номер установки, версия и система — без ников и IP.
 *
 * Таблица лидеров (D1, таблица playtime создаётся сама):
 *   PUT    /api/playtime/<ник>  — { "minutes": 1234 }, Authorization: Bearer <ключ игрока>
 *          (тот же ключ, что у скина: ник принадлежит первому, кто его занял).
 *          Время не уменьшается, а прибавка не больше, чем прошло времени с прошлой
 *          отправки (+5 минут) — накрутить нельзя. Первая отправка — не больше 500 часов.
 *   DELETE /api/playtime/<ник>  — убрать из таблицы (владелец или админ)
 *   GET    /api/playtime/top    — { players: [{ name, minutes }], total } — первые 50
 *
 * Сборки по коду (KV, записи сами удаляются через 30 дней):
 *   POST /api/pack              — тело: zip (лёгкий .ibpack, до 20 МБ);
 *                                 X-Pack-Info: base64(JSON { name, mc_version, loader_type, loader_version, mods })
 *                                 Authorization: Bearer <ключ игрока>; не больше 10 загрузок в час с одного адреса.
 *                                 Ответ: { code: "K7F2QX", expires }
 *   GET  /api/pack/<КОД>        — сам архив
 *   GET  /api/pack/<КОД>/info   — что за сборка (имя, версия, загрузчик, размер)
 *
 * Ссылки для Discord/Telegram (там не кликаются ссылки igrobar://):
 *   GET /join        — страница «Зайти на IGROBAR»: открывает лаунчер ссылкой igrobar://join
 *   GET /p/<КОД>     — страница сборки по коду: открывает igrobar://pack/<КОД>
 */

const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_PNG_BYTES = 512 * 1024;
const MAX_SIDE = 1024;
const MIN_PLAYER_KEY = 32;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

// ---------- помощники ----------

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function fail(status, message) {
  return json({ error: message }, status, { "Cache-Control": "no-store" });
}

function png(bytes, cacheControl) {
  return new Response(bytes, {
    headers: { "Content-Type": "image/png", "Cache-Control": cacheControl, ...CORS },
  });
}

async function sha256Hex(data) {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function base64ToBytes(value) {
  const clean = String(value).replace(/^data:image\/png;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Проверяет, что это PNG разумного размера; для скина — пропорции 1:1 или 2:1. */
function checkPng(bytes, kind) {
  if (bytes.length < 33 || bytes.length > MAX_PNG_BYTES) throw new Error(`${kind}: неверный размер файла`);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error(`${kind}: это не PNG`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) throw new Error(`${kind}: неверные размеры картинки`);
  if (kind === "skin" && !(width % 64 === 0 && (height === width || height * 2 === width))) {
    throw new Error("skin: размер должен быть 64x64 или 64x32 (или HD, кратный 64)");
  }
  if (kind === "cape" && height > width) throw new Error("cape: неверные пропорции");
}

const lower = (name) => name.toLowerCase();
const profileKey = (name) => `profile:${lower(name)}`;
const ownerKey = (name) => `owner:${lower(name)}`;
const textureKey = (hash) => `tex:${hash}`;

async function getProfile(env, name) {
  return env.SKINS.get(profileKey(name), "json");
}

/** Сохраняет картинку под её хешем (одинаковые скины хранятся один раз). */
async function saveTexture(env, bytes) {
  const hash = await sha256Hex(bytes);
  const exists = await env.SKINS.get(textureKey(hash), "arrayBuffer");
  if (!exists) await env.SKINS.put(textureKey(hash), bytes);
  return hash;
}

function bearer(request) {
  const auth = request.headers.get("Authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

function isAdmin(env, key) {
  return Boolean(env.ADMIN_KEY && key && safeEqual(key, env.ADMIN_KEY));
}

/** Кто может менять ник: админ, владелец или первый загрузивший (ник свободен). */
async function checkOwner(env, name, key) {
  if (isAdmin(env, key)) return { ok: true, admin: true, claim: false };
  if (!key || key.length < MIN_PLAYER_KEY) return { ok: false };
  const keyHash = await sha256Hex(key);
  const owner = await env.SKINS.get(ownerKey(name));
  if (!owner) return { ok: true, admin: false, claim: true, keyHash };
  return { ok: safeEqual(owner, keyHash), admin: false, claim: false };
}

// ---------- обработчики ----------

async function handleProfileJson(env, name) {
  const profile = await getProfile(env, name);
  if (!profile || (!profile.skin && !profile.cape)) return fail(404, "Not found");
  const out = { username: profile.username || name };
  if (profile.skin) out.skins = { [profile.model === "slim" ? "slim" : "default"]: profile.skin };
  if (profile.cape) out.cape = profile.cape;
  return json(out, 200, { "Cache-Control": "public, max-age=30" });
}

async function handleTexture(env, hash) {
  const bytes = await env.SKINS.get(textureKey(hash), "arrayBuffer");
  if (!bytes) return fail(404, "Not found");
  return png(bytes, "public, max-age=31536000, immutable");
}

async function handleNamedPng(env, name, field) {
  const profile = await getProfile(env, name);
  const hash = profile && profile[field];
  if (!hash) return fail(404, "Not found");
  const bytes = await env.SKINS.get(textureKey(hash), "arrayBuffer");
  if (!bytes) return fail(404, "Not found");
  return png(bytes, "public, max-age=30");
}

async function handleUpload(env, request, name) {
  const access = await checkOwner(env, name, bearer(request));
  if (!access.ok) return fail(403, "Этот ник уже занят другим игроком (нет ключа владельца)");

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return fail(400, "Тело запроса должно быть JSON");
  }

  let skinBytes = null;
  let capeBytes = null;
  try {
    if (body.skin) {
      skinBytes = base64ToBytes(body.skin);
      checkPng(skinBytes, "skin");
    }
    if (body.cape) {
      capeBytes = base64ToBytes(body.cape);
      checkPng(capeBytes, "cape");
    }
  } catch (err) {
    return fail(400, err.message || "Неверная картинка");
  }

  if (access.claim) await env.SKINS.put(ownerKey(name), access.keyHash);

  if (!skinBytes && !capeBytes) {
    await env.SKINS.delete(profileKey(name));
    return json({ ok: true, removed: true }, 200, { "Cache-Control": "no-store" });
  }

  const profile = {
    username: name,
    skin: skinBytes ? await saveTexture(env, skinBytes) : null,
    model: body.model === "slim" ? "slim" : "default",
    cape: capeBytes ? await saveTexture(env, capeBytes) : null,
    updated: Date.now(),
  };
  await env.SKINS.put(profileKey(name), JSON.stringify(profile));
  return json({ ok: true, claimed: access.claim, skin: profile.skin, cape: profile.cape }, 200, { "Cache-Control": "no-store" });
}

async function handleDelete(env, request, name, url) {
  const key = bearer(request);
  const access = await checkOwner(env, name, key);
  if (!access.ok || access.claim) return fail(403, "Нет доступа");
  await env.SKINS.delete(profileKey(name));
  const resetOwner = access.admin && url.searchParams.get("reset_owner") === "1";
  if (resetOwner) await env.SKINS.delete(ownerKey(name));
  return json({ ok: true, owner_reset: resetOwner }, 200, { "Cache-Control": "no-store" });
}

// ---------- статистика лаунчера ----------

const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const TZ_OFFSET_MS = 3 * 60 * 60 * 1000; // «сегодня» считаем по UTC+3
const STATS_TTL_MS = 60 * 1000;

let schemaReady = false;

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}
let statsCache = null; // { at, data } — в памяти Worker'а, чтобы не считать на каждый запрос

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS installs (id TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, version TEXT, os TEXT)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS installs_last_seen ON installs (last_seen)"),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS launches (n INTEGER PRIMARY KEY AUTOINCREMENT, install_id TEXT NOT NULL, ts INTEGER NOT NULL, mc TEXT NOT NULL, loader TEXT NOT NULL, igrobar INTEGER NOT NULL DEFAULT 0)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS launches_ts ON launches (ts)"),
    // Общие счётчики — чтобы «запусков всего» не пересчитывать по всей таблице.
    env.DB.prepare("CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)"),
  ]);
  schemaReady = true;
}

async function readStats(env, fresh = false) {
  const now = Date.now();
  if (!fresh && statsCache && now - statsCache.at < STATS_TTL_MS) return statsCache.data;
  const dayStart = Math.floor((now + TZ_OFFSET_MS) / DAY_MS) * DAY_MS - TZ_OFFSET_MS;
  const weekStart = now - 7 * DAY_MS;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS installs, COALESCE(SUM(last_seen >= ?1), 0) AS today, COALESCE(SUM(last_seen >= ?2), 0) AS week FROM installs"
  )
    .bind(dayStart, weekStart)
    .first();
  const { results } = await env.DB.prepare(
    "SELECT COALESCE(version, '?') AS version, COUNT(*) AS count FROM installs WHERE last_seen >= ?1 GROUP BY version"
  )
    .bind(now - 30 * DAY_MS)
    .all();
  const versions = (results || [])
    .map((r) => ({ version: r.version, count: r.count }))
    .sort((a, b) => compareVersions(b.version, a.version));
  const games = await env.DB.prepare(
    "SELECT COALESCE(SUM(ts >= ?1), 0) AS today, COUNT(*) AS week FROM launches WHERE ts >= ?2"
  )
    .bind(dayStart, weekStart)
    .first();
  const total = await env.DB.prepare("SELECT value FROM counters WHERE name = 'launches'").first();
  const monthStart = now - 30 * DAY_MS;
  const topRows = await env.DB.prepare(
    "SELECT mc, loader, igrobar, COUNT(*) AS count FROM launches WHERE ts >= ?1 GROUP BY mc, loader, igrobar ORDER BY count DESC LIMIT 5"
  )
    .bind(monthStart)
    .all();
  const topTotal = await env.DB.prepare("SELECT COUNT(*) AS c FROM launches WHERE ts >= ?1").bind(monthStart).first();
  const data = {
    installs: row.installs || 0,
    today: row.today || 0,
    week: row.week || 0,
    versions,
    games: { today: games.today || 0, week: games.week || 0, total: (total && total.value) || 0 },
    top: (topRows.results || []).map((r) => ({ mc: r.mc, loader: r.loader, igrobar: Boolean(r.igrobar), count: r.count })),
    top_total: (topTotal && topTotal.c) || 0,
    updated: now,
  };
  statsCache = { at: now, data };
  return data;
}

async function handleUsagePing(env, request) {
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return fail(400, "Тело запроса должно быть JSON");
  }
  const id = String(body.id || "").toLowerCase();
  if (!INSTALL_ID_RE.test(id)) return fail(400, "Неверный номер установки");
  const version = /^[0-9A-Za-z.\-]{1,20}$/.test(String(body.version || "")) ? String(body.version) : null;
  const os = ["win", "mac", "linux"].includes(body.os) ? body.os : "other";
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO installs (id, first_seen, last_seen, version, os) VALUES (?1, ?2, ?2, ?3, ?4) " +
      "ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version, os = excluded.os"
  )
    .bind(id, now, version, os)
    .run();
  return json(await readStats(env, true), 200, { "Cache-Control": "no-store" });
}

const LOADERS = ["vanilla", "fabric", "forge", "neoforge", "quilt"];

async function handleUsageLaunch(env, request) {
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return fail(400, "Тело запроса должно быть JSON");
  }
  const id = String(body.id || "").toLowerCase();
  if (!INSTALL_ID_RE.test(id)) return fail(400, "Неверный номер установки");
  const mc = String(body.mc || "");
  if (!/^[0-9A-Za-z.\-_]{1,24}$/.test(mc)) return fail(400, "Неверная версия Minecraft");
  const loader = LOADERS.includes(body.loader) ? body.loader : "other";
  // Запуск засчитываем только от известной установки — чтобы цифры нельзя было накрутить пустыми запросами.
  const known = await env.DB.prepare("SELECT 1 AS ok FROM installs WHERE id = ?1").bind(id).first();
  if (!known) return fail(403, "Неизвестная установка");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO launches (install_id, ts, mc, loader, igrobar) VALUES (?1, ?2, ?3, ?4, ?5)").bind(id, now, mc, loader, body.igrobar ? 1 : 0),
    env.DB.prepare("INSERT INTO counters (name, value) VALUES ('launches', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1"),
    env.DB.prepare("UPDATE installs SET last_seen = ?2 WHERE id = ?1").bind(id, now),
  ]);
  statsCache = null;
  return json({ ok: true }, 200, { "Cache-Control": "no-store" });
}

async function handleUsage(env, request, path) {
  if (!env.DB) return fail(503, "Не подключена база статистики: добавьте D1 binding с именем DB");
  await ensureSchema(env);
  if (path === "/api/usage/ping" && request.method === "POST") return handleUsagePing(env, request);
  if (path === "/api/usage/launch" && request.method === "POST") return handleUsageLaunch(env, request);
  if (path === "/api/usage/stats" && request.method === "GET") {
    return json(await readStats(env), 200, { "Cache-Control": "public, max-age=60" });
  }
  return fail(404, "Not found");
}


// ---------- таблица лидеров ----------

const FIRST_SUBMIT_MAX_MIN = 500 * 60; // первая отправка — не больше 500 часов
const MAX_MINUTES = 10_000_000;
let playtimeSchemaReady = false;

async function ensurePlaytimeSchema(env) {
  if (playtimeSchemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS playtime (name_lower TEXT PRIMARY KEY, name TEXT NOT NULL, minutes INTEGER NOT NULL, updated INTEGER NOT NULL, created INTEGER NOT NULL)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS playtime_minutes ON playtime (minutes)"),
  ]);
  playtimeSchemaReady = true;
}

async function handlePlaytimePut(env, request, name) {
  const access = await checkOwner(env, name, bearer(request));
  if (!access.ok) return fail(403, "Этот ник уже занят другим игроком (нет ключа владельца)");
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return fail(400, "Тело запроса должно быть JSON");
  }
  const minutes = Math.floor(Number(body.minutes));
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_MINUTES) return fail(400, "Неверное время");
  if (access.claim) await env.SKINS.put(ownerKey(name), access.keyHash);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT minutes, updated FROM playtime WHERE name_lower = ?1").bind(lower(name)).first();
  let value;
  if (row) {
    const allowed = row.minutes + Math.ceil((now - row.updated) / 60000) + 5;
    value = Math.max(row.minutes, Math.min(minutes, allowed));
  } else {
    value = Math.min(minutes, FIRST_SUBMIT_MAX_MIN);
  }
  await env.DB.prepare(
    "INSERT INTO playtime (name_lower, name, minutes, updated, created) VALUES (?1, ?2, ?3, ?4, ?4) " +
      "ON CONFLICT(name_lower) DO UPDATE SET name = excluded.name, minutes = excluded.minutes, updated = excluded.updated"
  )
    .bind(lower(name), name, value, now)
    .run();
  return json({ ok: true, minutes: value }, 200, { "Cache-Control": "no-store" });
}

async function handlePlaytimeDelete(env, request, name) {
  const access = await checkOwner(env, name, bearer(request));
  if (!access.ok || access.claim) return fail(403, "Нет доступа");
  await env.DB.prepare("DELETE FROM playtime WHERE name_lower = ?1").bind(lower(name)).run();
  return json({ ok: true }, 200, { "Cache-Control": "no-store" });
}

async function handlePlaytimeTop(env) {
  const { results } = await env.DB.prepare("SELECT name, minutes FROM playtime WHERE minutes > 0 ORDER BY minutes DESC, updated ASC LIMIT 50").all();
  const total = await env.DB.prepare("SELECT COUNT(*) AS c FROM playtime WHERE minutes > 0").first();
  return json(
    { players: (results || []).map((r) => ({ name: r.name, minutes: r.minutes })), total: (total && total.c) || 0, updated: Date.now() },
    200,
    { "Cache-Control": "public, max-age=60" }
  );
}

async function handlePlaytime(env, request, path) {
  if (!env.DB) return fail(503, "Не подключена база: добавьте D1 binding с именем DB");
  if (!env.SKINS) return fail(500, "Не подключено хранилище: добавьте KV binding с именем SKINS");
  await ensurePlaytimeSchema(env);
  if (path === "/api/playtime/top" && request.method === "GET") return handlePlaytimeTop(env);
  const m = /^\/api\/playtime\/([^/]+)$/.exec(path);
  if (!m || !NAME_RE.test(m[1])) return fail(400, "Неверный ник");
  if (request.method === "PUT") return handlePlaytimePut(env, request, m[1]);
  if (request.method === "DELETE") return handlePlaytimeDelete(env, request, m[1]);
  return fail(404, "Not found");
}

// ---------- сборки по коду ----------

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // без 0/O, 1/I/L — их легко перепутать
const PACK_CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;
const PACK_MAX_BYTES = 20 * 1024 * 1024 + 64 * 1024;
const PACK_TTL_S = 30 * 24 * 60 * 60;
const PACK_UPLOADS_PER_HOUR = 10;
const packKey = (code) => `pack:${code}`;
const LOADER_TYPES = ["vanilla", "fabric", "forge", "neoforge", "quilt"];
let packSchemaReady = false;

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function cleanPackInfo(header) {
  let raw = {};
  try {
    raw = JSON.parse(new TextDecoder().decode(base64ToBytes(header || "")));
  } catch (err) {
    raw = {};
  }
  const str = (v, max, re) => {
    const s = String(v == null ? "" : v).slice(0, max);
    return re && !re.test(s) ? null : s;
  };
  return {
    name: str(raw.name, 60) || "Сборка",
    mc_version: str(raw.mc_version, 24, /^[0-9A-Za-z.\-_]+$/),
    loader_type: LOADER_TYPES.includes(raw.loader_type) ? raw.loader_type : "vanilla",
    loader_version: str(raw.loader_version, 40, /^[0-9A-Za-z.\-_+]*$/),
    mods: Math.max(0, Math.min(100000, Math.floor(Number(raw.mods) || 0))),
  };
}

async function packRateLimited(env, request) {
  if (!env.DB) return false;
  if (!packSchemaReady) {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS pack_uploads (who TEXT NOT NULL, ts INTEGER NOT NULL)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS pack_uploads_who ON pack_uploads (who, ts)"),
    ]);
    packSchemaReady = true;
  }
  const who = await sha256Hex(`ip:${request.headers.get("CF-Connecting-IP") || "?"}`);
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM pack_uploads WHERE who = ?1 AND ts >= ?2").bind(who, hourAgo).first();
  if (row && row.c >= PACK_UPLOADS_PER_HOUR) return true;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO pack_uploads (who, ts) VALUES (?1, ?2)").bind(who, Date.now()),
    env.DB.prepare("DELETE FROM pack_uploads WHERE ts < ?1").bind(Date.now() - 24 * 60 * 60 * 1000),
  ]);
  return false;
}

async function handlePackUpload(env, request) {
  const key = bearer(request);
  if (!key || key.length < MIN_PLAYER_KEY) return fail(403, "Нужен ключ лаунчера");
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > PACK_MAX_BYTES) return fail(413, "Сборка больше 20 МБ — отправьте файл .ibpack");
  if (await packRateLimited(env, request)) return fail(429, "Слишком много сборок за час — попробуйте позже");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > PACK_MAX_BYTES) return fail(413, "Сборка больше 20 МБ — отправьте файл .ibpack");
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return fail(400, "Это не архив сборки");
  const info = cleanPackInfo(request.headers.get("X-Pack-Info"));
  let code = null;
  for (let i = 0; i < 6 && !code; i += 1) {
    const candidate = randomCode();
    if (!(await env.SKINS.get(packKey(candidate), "arrayBuffer"))) code = candidate;
  }
  if (!code) return fail(503, "Не удалось выдать код — попробуйте ещё раз");
  const created = Date.now();
  const expires = created + PACK_TTL_S * 1000;
  await env.SKINS.put(packKey(code), bytes, { expirationTtl: PACK_TTL_S, metadata: { ...info, size: bytes.length, created, expires } });
  return json({ ok: true, code, expires }, 200, { "Cache-Control": "no-store" });
}

async function packWithMeta(env, code, type) {
  return env.SKINS.getWithMetadata(packKey(code), type);
}

async function handlePack(env, request, path) {
  if (!env.SKINS) return fail(500, "Не подключено хранилище: добавьте KV binding с именем SKINS");
  if (path === "/api/pack" && request.method === "POST") return handlePackUpload(env, request);
  let m;
  if (request.method === "GET" && (m = /^\/api\/pack\/([0-9A-Za-z]{6})(\/info)?$/.exec(path))) {
    const code = m[1].toUpperCase();
    if (!PACK_CODE_RE.test(code)) return fail(404, "Not found");
    const { value, metadata } = await packWithMeta(env, code, m[2] ? "stream" : "arrayBuffer");
    if (!value) return fail(404, "Сборки с таким кодом нет");
    if (m[2]) {
      if (value.cancel) value.cancel();
      return json(metadata || {}, 200, { "Cache-Control": "public, max-age=60" });
    }
    return new Response(value, {
      headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${code}.ibpack"`, "Cache-Control": "public, max-age=300", ...CORS },
    });
  }
  return fail(404, "Not found");
}

// ---------- страницы-ссылки для Discord и Telegram ----------

const RELEASES_URL = "https://github.com/mdreval/ib-launcher/releases/latest";

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function linkPage({ title, text, deepLink, button }) {
  const t = escapeHtml(title);
  const d = escapeHtml(text);
  const link = escapeHtml(deepLink);
  const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title>
<meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:site_name" content="Igrobar Launcher">
<meta name="theme-color" content="#e2262c">
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f0e;color:#e9f1ee;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  main{max-width:440px;padding:32px 28px;text-align:center}
  .logo{font-weight:900;letter-spacing:.08em;font-size:28px;color:#e2262c}
  h1{font-size:22px;margin:14px 0 6px}
  p{color:#a9b8b2;margin:0 0 22px}
  a.btn{display:block;padding:13px 18px;border-radius:12px;text-decoration:none;font-weight:700;margin-top:10px}
  .primary{background:#e2262c;color:#fff}
  .ghost{background:#18201e;color:#e9f1ee;border:1px solid #26302d}
  small{display:block;margin-top:18px;color:#6f7f79}
</style></head>
<body><main>
  <div class="logo">IGROBAR</div>
  <h1>${t}</h1>
  <p>${d}</p>
  <a class="btn primary" href="${link}">${escapeHtml(button)}</a>
  <a class="btn ghost" href="${RELEASES_URL}">Скачать Igrobar Launcher</a>
  <small>Если ничего не открылось — установите лаунчер и нажмите кнопку ещё раз.</small>
</main>
<script>setTimeout(function(){location.href=${JSON.stringify(deepLink)}},300)</script>
</body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } });
}

async function handleLinkPage(env, path) {
  if (path === "/join" || path === "/join/") {
    return linkPage({ title: "Зайти на IGROBAR", text: "Igrobar Launcher откроется, поставит всё нужное и сразу зайдёт на сервер.", deepLink: "igrobar://join", button: "Открыть лаунчер и зайти" });
  }
  const m = /^\/p\/([0-9A-Za-z-]{6,7})\/?$/.exec(path);
  if (m) {
    const code = m[1].replace(/-/g, "").toUpperCase();
    if (!PACK_CODE_RE.test(code)) return fail(404, "Not found");
    let meta = null;
    if (env.SKINS) {
      const { value, metadata } = await env.SKINS.getWithMetadata(packKey(code), "stream");
      if (value && value.cancel) value.cancel();
      meta = value ? metadata || {} : null;
    }
    if (!meta) return linkPage({ title: "Сборка не найдена", text: `Кода ${code} нет — возможно, он устарел (коды живут 30 дней).`, deepLink: "igrobar://", button: "Открыть лаунчер" });
    const loader = meta.loader_type && meta.loader_type !== "vanilla" ? `${meta.loader_type} · ` : "";
    return linkPage({
      title: `Сборка «${meta.name || "Сборка"}»`,
      text: `${loader}Minecraft ${meta.mc_version || "?"}${meta.mods ? ` · модов: ${meta.mods}` : ""}. Код: ${code.slice(0, 3)}-${code.slice(3)}`,
      deepLink: `igrobar://pack/${code}`,
      button: "Установить в Igrobar Launcher",
    });
  }
  return null;
}

// ---------- маршруты ----------

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    let m;

    try {
      if (path.startsWith("/api/usage/")) return await handleUsage(env, request, path);
      if (path.startsWith("/api/playtime/")) return await handlePlaytime(env, request, path);
      if (path === "/api/pack" || path.startsWith("/api/pack/")) return await handlePack(env, request, path);
      if (request.method === "GET" && (path.startsWith("/join") || path.startsWith("/p/"))) {
        const page = await handleLinkPage(env, path);
        if (page) return page;
      }
      if (!env.SKINS) return fail(500, "Не подключено хранилище: добавьте KV binding с именем SKINS");

      if (request.method === "GET") {
        if (path === "/" || path === "") return json({ name: "Igrobar Skins", ok: true, stats: Boolean(env.DB) });
        if ((m = /^\/textures\/([0-9a-f]{64})$/.exec(path)) && HASH_RE.test(m[1])) return handleTexture(env, m[1]);
        if ((m = /^\/skins\/([^/]+)\.png$/.exec(path)) && NAME_RE.test(m[1])) return handleNamedPng(env, m[1], "skin");
        if ((m = /^\/capes\/([^/]+)\.png$/.exec(path)) && NAME_RE.test(m[1])) return handleNamedPng(env, m[1], "cape");
        if ((m = /^\/([^/]+)\.json$/.exec(path)) && NAME_RE.test(m[1])) return handleProfileJson(env, m[1]);
        return fail(404, "Not found");
      }

      if ((m = /^\/api\/skin\/([^/]+)$/.exec(path))) {
        if (!NAME_RE.test(m[1])) return fail(400, "Неверный ник");
        if (request.method === "PUT") return handleUpload(env, request, m[1]);
        if (request.method === "DELETE") return handleDelete(env, request, m[1], url);
      }

      return fail(404, "Not found");
    } catch (err) {
      return fail(500, "Внутренняя ошибка");
    }
  },
};
