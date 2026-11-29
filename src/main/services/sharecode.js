/**
 * Сборка по короткому коду: «K7F-2QX» вместо файла.
 *
 * Как работает:
 *  - «Поделиться кодом» собирает лёгкий .ibpack (format_version 2): моды,
 *    ресурспаки и шейдеры, которые есть на Modrinth, кладутся ссылками
 *    (remote_files), а в архив идут только свои файлы, конфиги и настройки.
 *    Архив загружается на сервер IGROBAR (Cloudflare Worker), в ответ — код.
 *  - «Установить по коду» скачивает этот архив и импортирует его как обычный
 *    .ibpack: моды докачиваются с Modrinth, конфиги раскладываются.
 *  - Код живёт 30 дней. Файл .ibpack по-прежнему работает как раньше.
 *
 * Worker: POST /api/pack, GET /api/pack/<КОД>, GET /api/pack/<КОД>/info.
 * Ссылка для Discord/Telegram: https://<worker>/p/<КОД> (откроет лаунчер).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const AdmZip = require("adm-zip");

const paths = require("../paths");
const builds = require("./builds");
const modrinth = require("./modrinth");
const skinCloud = require("./skinCloud");
const instanceData = require("./instanceData");
const { CODE_RE, normalizeCode } = require("./deeplink");
const { request, fetchJson, fetchBuffer } = require("../core/http");

const MAX_BYTES = 20 * 1024 * 1024; // KV хранит до 25 МБ на запись — с запасом
const REMOTE_DIRS = ["mods", "resourcepacks", "shaderpacks"];
const LOCAL_DIRS = ["config", "defaultconfigs", "kubejs"];
const LOCAL_FILES = ["options.txt", "servers.dat"];
const EXTS = { mods: [".jar"], resourcepacks: [".zip"], shaderpacks: [".zip"] };

function requireBuild(buildId) {
  const build = builds.get(buildId);
  if (!build) throw new Error("Сборка не найдена");
  return build;
}

function sha1Of(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha1");
    fs.createReadStream(file)
      .on("data", (c) => hash.update(c))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

/** Файлы папки (без подпапок) с нужными расширениями, включая выключенные (.disabled). */
function topFiles(dir, exts) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((n) => exts.some((x) => n.toLowerCase().endsWith(x) || n.toLowerCase().endsWith(`${x}.disabled`)));
  } catch (err) {
    return [];
  }
}

function formatCode(code) {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** Собрать лёгкий .ibpack в память. onProgress(percent, text). */
async function buildLightPack(build, onProgress) {
  const report = (p, t) => onProgress && onProgress(p, t);
  const dir = builds.instanceDir(build);
  const zip = new AdmZip();
  const remote = [];
  let localCount = 0;

  // 1) моды/ресурспаки/шейдеры: что знает Modrinth — ссылкой
  const candidates = [];
  for (const d of REMOTE_DIRS) {
    for (const name of topFiles(path.join(dir, d), EXTS[d])) candidates.push({ rel: `${d}/${name}`, full: path.join(dir, d, name) });
  }
  report(5, "Считаю файлы сборки…");
  for (let i = 0; i < candidates.length; i += 1) {
    candidates[i].sha1 = await sha1Of(candidates[i].full);
    if (i % 10 === 0) report(5 + Math.round((i / Math.max(1, candidates.length)) * 35), "Считаю файлы сборки…");
  }
  report(40, "Ищу моды на Modrinth…");
  let known = {};
  const hashes = candidates.map((c) => c.sha1);
  for (let i = 0; i < hashes.length; i += 300) {
    try {
      Object.assign(known, await modrinth.versionsByHashes(hashes.slice(i, i + 300)));
    } catch (err) {
      /* Modrinth недоступен — эти файлы просто положим в архив */
    }
  }
  for (const c of candidates) {
    const version = known[c.sha1];
    const file = version && (version.files || []).find((f) => f.hashes && f.hashes.sha1 === c.sha1);
    if (file && /^https:\/\/cdn\.modrinth\.com\//.test(file.url)) {
      remote.push({ path: c.rel, sha1: c.sha1, url: file.url, size: file.size || null });
    } else {
      zip.addLocalFile(c.full, `files/${path.posix.dirname(c.rel)}`);
      localCount += 1;
    }
  }

  // 2) конфиги и настройки — в архив
  report(70, "Упаковываю конфиги…");
  for (const d of LOCAL_DIRS) {
    const full = path.join(dir, d);
    if (fs.existsSync(full)) zip.addLocalFolder(full, `files/${d}`);
  }
  for (const f of LOCAL_FILES) {
    const full = path.join(dir, f);
    if (fs.existsSync(full)) zip.addLocalFile(full, "files");
  }

  const meta = {
    format: "ibpack",
    format_version: 2,
    name: build.name,
    mc_version: build.mc_version,
    loader_type: build.loader_type,
    loader_version: build.loader_version || null,
    ram_mb: build.ram_mb || null,
    jvm_args: build.jvm_args || "",
    exported_at: new Date().toISOString(),
    remote_files: remote,
  };
  zip.addFile("ibpack.json", Buffer.from(JSON.stringify(meta, null, 2)));
  const buffer = zip.toBuffer();
  return { buffer, remote: remote.length, local: localCount };
}

/** «Поделиться кодом». Возвращает { code, pretty, link, expires, size, remote, local }. */
async function create(buildId, { onProgress } = {}) {
  const build = requireBuild(buildId);
  if (!build.installed) throw new Error("Сначала установите сборку");
  const pack = await buildLightPack(build, onProgress);
  if (pack.buffer.length > MAX_BYTES) {
    const mb = Math.ceil(pack.buffer.length / 1048576);
    throw new Error(`Своих файлов в сборке слишком много для кода (${mb} МБ, можно до 20 МБ) — отправьте другу файл .ibpack через «Экспорт»`);
  }
  if (onProgress) onProgress(85, "Загружаю на сервер IGROBAR…");
  const info = { name: build.name, mc_version: build.mc_version, loader_type: build.loader_type, loader_version: build.loader_version || null, mods: pack.remote + pack.local };
  const res = await request(`${skinCloud.baseUrl()}/api/pack`, {
    method: "POST",
    body: pack.buffer,
    headers: {
      "Content-Type": "application/zip",
      "X-Pack-Info": Buffer.from(JSON.stringify(info)).toString("base64"),
      Authorization: `Bearer ${skinCloud.playerKey()}`,
    },
    timeout: 120000,
    allowError: true,
  });
  let body = null;
  try {
    body = await res.json();
  } catch (err) {
    body = null;
  }
  if (res.status === 404) throw new Error("Сборки по коду пока не включены на сервере IGROBAR — отправьте другу файл .ibpack через «Экспорт»");
  if (!res.ok || !body || !CODE_RE.test(String(body.code || ""))) {
    throw new Error(`Сервер IGROBAR не принял сборку${body && body.error ? `: ${body.error}` : ` (код ${res.status})`}`);
  }
  if (onProgress) onProgress(100, "Готово");
  return {
    code: body.code,
    pretty: formatCode(body.code),
    link: `${skinCloud.baseUrl()}/p/${body.code}`,
    expires: body.expires || null,
    size: pack.buffer.length,
    remote: pack.remote,
    local: pack.local,
  };
}

/** Что за сборка под кодом (без скачивания). */
async function info(rawCode) {
  const code = normalizeCode(rawCode);
  if (!code) throw new Error("Код — это 6 букв и цифр, например K7F-2QX");
  const res = await request(`${skinCloud.baseUrl()}/api/pack/${code}/info`, { timeout: 10000, allowError: true });
  if (res.status === 404) throw new Error("Сборки с таким кодом нет — проверьте код (коды живут 30 дней)");
  if (!res.ok) throw new Error(`Сервер IGROBAR ответил ошибкой ${res.status}`);
  const data = await res.json();
  return { ...data, code, pretty: formatCode(code) };
}

/** «Установить по коду»: скачать и импортировать как .ibpack. */
async function install(rawCode, { onProgress } = {}) {
  const code = normalizeCode(rawCode);
  if (!code) throw new Error("Код — это 6 букв и цифр, например K7F-2QX");
  if (onProgress) onProgress(2, "Скачиваю сборку по коду…");
  let buffer;
  try {
    buffer = await fetchBuffer(`${skinCloud.baseUrl()}/api/pack/${code}`, { timeout: 120000 });
  } catch (err) {
    if (err && err.status === 404) throw new Error("Сборки с таким кодом нет — проверьте код (коды живут 30 дней)");
    throw err;
  }
  const file = path.join(paths.CACHE_DIR, `pack-${code}.ibpack`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  try {
    return await instanceData.importBuild(file, { onProgress });
  } finally {
    fs.rmSync(file, { force: true });
  }
}

module.exports = { create, info, install, formatCode, _test: { buildLightPack } };
