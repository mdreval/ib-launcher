/**
 * Быстрая проверка файлов игры (подключается в фоновом процессе установки,
 * src/main/installWorker.js).
 *
 * 1) Кэш контрольных сумм. minecraft-java-core при КАЖДОМ запуске заново
 *    считает SHA-1 каждого файла игры (тысячи ресурсов, библиотеки, Java —
 *    сотни мегабайт). Здесь сумма запоминается вместе с размером и временем
 *    изменения файла: файл не менялся — сумма берётся из кэша мгновенно.
 *    Изменился (повреждён, подменён, перекачан) — считается заново, как раньше.
 *
 * 2) Кэш описаний игры. Перед проверкой библиотека скачивает JSON/XML-описания:
 *    список версий, описание версии, список ресурсов, описание Java, версии
 *    загрузчиков. При плохом интернете каждый запрос ждал до 30 с и
 *    повторялся — минуты на ровном месте.
 *     - описания с контрольной суммой в адресе (piston-meta …/v1/packages/<sha1>/…)
 *       никогда не меняются — берутся из кэша без сети;
 *     - остальные (список версий, maven-metadata.xml, meta.fabricmc.net…) —
 *       одна попытка за 6 с; не вышло — сохранённая копия.
 *    Сами файлы игры (jar, ресурсы) через этот кэш не идут.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const NETWORK_TIMEOUT_MS = 6000;
const MAX_META_BYTES = 8 * 1024 * 1024;

// ---------- 1) кэш контрольных сумм ----------

function installHashCache(utils, file) {
  if (!utils || typeof utils.getFileHash !== "function" || utils.__igrobarHashCache) return null;
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch (err) {
    cache = {};
  }
  let dirty = false;
  let hits = 0;
  let misses = 0;
  const original = utils.getFileHash;

  utils.getFileHash = async function cachedFileHash(filePath, algorithm = "sha1") {
    if (algorithm !== "sha1") return original(filePath, algorithm);
    let st;
    try {
      st = await fs.promises.stat(filePath);
    } catch (err) {
      return original(filePath, algorithm); // пусть библиотека сама сообщит ошибку
    }
    const key = path.resolve(filePath);
    const c = cache[key];
    if (c && c[0] === st.size && c[1] === Math.round(st.mtimeMs)) {
      hits += 1;
      return c[2];
    }
    const sha1 = await original(filePath, algorithm);
    cache[key] = [st.size, Math.round(st.mtimeMs), sha1];
    dirty = true;
    misses += 1;
    return sha1;
  };
  utils.__igrobarHashCache = true;

  return {
    save() {
      if (!dirty) return;
      try {
        // записи о файлах, которых больше нет, — вон
        for (const k of Object.keys(cache)) if (!fs.existsSync(k)) delete cache[k];
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(cache));
        fs.renameSync(`${file}.tmp`, file);
        dirty = false;
      } catch (err) {
        /* кэш не важен */
      }
    },
    stats: () => ({ hits, misses }),
  };
}

// ---------- 2) кэш описаний игры ----------

const META_HOSTS = /^(meta\.fabricmc\.net|meta\.quiltmc\.org|meta\.legacyfabric\.net)$/i;

/** Неизменяемое: адрес содержит контрольную сумму содержимого. */
function isImmutable(u) {
  return /^(piston-meta|launchermeta)\.mojang\.com$/i.test(u.hostname) && /\/v1\/(packages|objects)\/[0-9a-f]{40}\//i.test(u.pathname);
}

function isMetadata(u) {
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (META_HOSTS.test(u.hostname)) return true;
  return /\.(json|xml)$/i.test(u.pathname);
}

function installMetaCache(dir) {
  if (typeof globalThis.fetch !== "function" || globalThis.__igrobarMetaCache) return;
  globalThis.__igrobarMetaCache = true;
  const inner = globalThis.fetch.bind(globalThis); // уже с повторами из netPatch

  const fileFor = (url) => path.join(dir, crypto.createHash("sha1").update(url).digest("hex"));
  const read = (url) => {
    try {
      const f = fileFor(url);
      const body = fs.readFileSync(`${f}.body`);
      const meta = JSON.parse(fs.readFileSync(`${f}.json`, "utf8"));
      return { body, type: meta.type || "application/json" };
    } catch (err) {
      return null;
    }
  };
  const write = (url, body, type) => {
    try {
      if (body.length > MAX_META_BYTES) return;
      fs.mkdirSync(dir, { recursive: true });
      const f = fileFor(url);
      fs.writeFileSync(`${f}.body`, body);
      fs.writeFileSync(`${f}.json`, JSON.stringify({ url, type, at: Date.now() }));
    } catch (err) {
      /* кэш не важен */
    }
  };
  const respond = (hit) => new Response(hit.body, { status: 200, headers: { "content-type": hit.type, "x-igrobar-cache": "1" } });

  async function fetchAndStore(url, init) {
    const res = await inner(url, init);
    if (!res.ok) return res;
    const body = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get("content-type") || "application/json";
    write(url, body, type);
    return new Response(body, { status: res.status, headers: { "content-type": type } });
  }

  globalThis.fetch = async function metaCachedFetch(input, init) {
    const isPlainUrl = typeof input === "string" || input instanceof URL;
    const method = String((init && init.method) || "GET").toUpperCase();
    let u = null;
    if (isPlainUrl && method === "GET") {
      try {
        u = new URL(String(input));
      } catch (err) {
        u = null;
      }
    }
    if (!u || !isMetadata(u)) return inner(input, init);
    const url = u.toString();
    const hit = read(url);

    // неизменяемое и уже есть — без сети
    if (hit && isImmutable(u)) return respond(hit);
    // нет копии — как обычно (с повторами), и сохранить
    if (!hit) return fetchAndStore(url, init);

    // есть копия: одна быстрая попытка обновить, не вышло — копия
    const controller = new AbortController();
    const outer = init && init.signal;
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener("abort", () => controller.abort(outer.reason), { once: true });
    }
    const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
    try {
      const raw = globalThis.__igrobarRawFetch || inner; // без повторов netPatch — одна попытка
      const res = await raw(url, { ...(init || {}), signal: controller.signal });
      if (!res.ok) return respond(hit);
      const body = Buffer.from(await res.arrayBuffer());
      const type = res.headers.get("content-type") || hit.type;
      write(url, body, type);
      return new Response(body, { status: 200, headers: { "content-type": type } });
    } catch (err) {
      if (outer && outer.aborted) throw err;
      return respond(hit);
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { installHashCache, installMetaCache, _test: { isImmutable, isMetadata } };
