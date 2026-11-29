/**
 * Проверка модов перед запуском — для своих сборок (не для сервера IGROBAR:
 * там моды задаёт модпак сервера, и часть из них нарочно «нестандартная»).
 *
 * Читает метаданные каждого мода (fabric.mod.json, quilt.mod.json,
 * META-INF/neoforge.mods.toml, META-INF/mods.toml, вложенные jar'ы) и ищет то,
 * из-за чего игра почти наверняка не запустится:
 *   - мод для другого загрузчика (Fabric-мод в сборке NeoForge и т.п.);
 *   - мод для другой версии Minecraft (по его собственному требованию);
 *   - один и тот же мод установлен дважды;
 *   - не хватает обязательного мода-зависимости;
 *   - мод сам пишет, что несовместим с другим установленным модом.
 * Всё, в чём проверка не уверена (непонятный диапазон версий, старые моды без
 * метаданных), пропускается — лучше промолчать, чем зря напугать.
 *
 * Результат кэшируется по имени/размеру/времени файла (cache/modcheck-cache.json).
 */

const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");

const paths = require("../paths");
const builds = require("./builds");
const settings = require("./settings");
const { readJson, writeJson } = require("../core/jsonFile");

const CACHE_FILE = path.join(paths.CACHE_DIR, "modcheck-cache.json");
const CACHE_VERSION = 1;
const DISABLED = ".disabled";

// Что всегда «есть» в сборке, даже без отдельного мода.
const BUILTIN = {
  fabric: ["minecraft", "java", "fabricloader", "fabric-loader", "mixinextras"],
  quilt: ["minecraft", "java", "fabricloader", "fabric-loader", "quilt_loader", "mixinextras"],
  forge: ["minecraft", "java", "forge", "javafml", "lowcodefml", "fml", "mcp", "mixinextras"],
  neoforge: ["minecraft", "java", "neoforge", "forge", "javafml", "lowcodefml", "fml", "mixinextras"],
};

// ---------- кэш ----------

let cache = null;
let saveTimer = null;

function loadCache() {
  if (cache) return cache;
  const c = readJson(CACHE_FILE, null);
  cache = c && c.v === CACHE_VERSION && c.files ? c : { v: CACHE_VERSION, files: {} };
  return cache;
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      // забытые записи (файлы, которых больше нет) — не дольше месяца
      const month = Date.now() - 30 * 24 * 3600 * 1000;
      for (const [k, v] of Object.entries(cache.files)) if ((v.used || 0) < month) delete cache.files[k];
      writeJson(CACHE_FILE, cache);
    } catch (err) {
      /* кэш не важен */
    }
  }, 1500);
}

// ---------- чтение метаданных ----------

function parseLooseJson(text) {
  return JSON.parse(String(text).replace(/^﻿/, "").replace(/[\u0000-\u0019]+/g, " "));
}

/** Очень простой разбор TOML модов: таблицы [[mods]] и [[dependencies.<id>]]. */
function parseModsToml(text) {
  const clean = String(text)
    .replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, '""') // многострочные описания
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*#.*$/, ""));
  const tables = [];
  let current = { name: "", items: {} };
  tables.push(current);
  for (const line of clean) {
    const header = /^\s*\[\[\s*([^\]]+?)\s*\]\]\s*$/.exec(line) || /^\s*\[\s*([^\]]+?)\s*\]\s*$/.exec(line);
    if (header) {
      current = { name: header[1].replace(/["']/g, ""), items: {} };
      tables.push(current);
      continue;
    }
    const kv = /^\s*([A-Za-z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(true|false)|(-?\d+))/.exec(line);
    if (!kv) continue;
    const value = kv[2] ?? kv[3] ?? (kv[4] !== undefined ? kv[4] === "true" : kv[5] !== undefined ? Number(kv[5]) : null);
    current.items[kv[1]] = value;
  }
  const mods = tables.filter((t) => t.name === "mods").map((t) => t.items);
  const deps = [];
  for (const t of tables) {
    const m = /^dependencies\.(.+)$/.exec(t.name);
    if (!m || !t.items.modId) continue;
    const it = t.items;
    let type = typeof it.type === "string" ? it.type.toLowerCase() : null;
    if (!type) type = it.mandatory === false ? "optional" : "required";
    deps.push({ owner: m[1], id: String(it.modId).toLowerCase(), type, range: typeof it.versionRange === "string" ? it.versionRange : null, side: String(it.side || "BOTH").toUpperCase() });
  }
  return { mods, deps };
}

/** fabric/quilt depends: { id: "range" | ["range", ...] } → [{ id, ranges }] */
function fabricDeps(obj) {
  const out = [];
  if (!obj || typeof obj !== "object") return out;
  for (const [id, value] of Object.entries(obj)) {
    const ranges = Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : ["*"];
    out.push({ id: id.toLowerCase(), ranges });
  }
  return out;
}

function quiltDeps(list) {
  const out = [];
  for (const d of Array.isArray(list) ? list : []) {
    if (typeof d === "string") out.push({ id: d.toLowerCase(), ranges: ["*"], optional: false });
    else if (d && typeof d === "object" && typeof d.id === "string") {
      const ranges = typeof d.versions === "string" ? [d.versions] : Array.isArray(d.versions) && d.versions.every((v) => typeof v === "string") ? d.versions : null;
      out.push({ id: d.id.replace(/^[^:]+:/, "").toLowerCase(), ranges, optional: !!d.optional });
    }
  }
  return out;
}

/**
 * Метаданные одного jar (Buffer). depth — уровень вложенности (jar в jar).
 * Возвращает { kinds:[…], ids:[…], provides:[…], name, version, deps:[…], breaks:[…], mc:[…] } или null.
 */
function readJar(data, depth = 0) {
  let zip;
  try {
    zip = new AdmZip(data);
  } catch (err) {
    return null;
  }
  const text = (name) => {
    const e = zip.getEntry(name);
    if (!e || e.header.size > 4 * 1024 * 1024) return null;
    try {
      return e.getData().toString("utf8");
    } catch (err) {
      return null;
    }
  };
  const meta = { kinds: [], ids: [], provides: [], name: null, version: null, deps: [], breaks: [], mc: null };
  const nested = [];

  const fabric = text("fabric.mod.json");
  if (fabric) {
    try {
      const j = parseLooseJson(fabric);
      meta.kinds.push("fabric");
      if (j.id) meta.ids.push(String(j.id).toLowerCase());
      for (const p of Array.isArray(j.provides) ? j.provides : []) meta.provides.push(String(p).toLowerCase());
      meta.name = meta.name || j.name || j.id || null;
      meta.version = meta.version || (typeof j.version === "string" ? j.version : null);
      for (const d of fabricDeps(j.depends)) {
        if (d.id === "minecraft") meta.mc = { syntax: "fabric", ranges: d.ranges };
        else meta.deps.push({ id: d.id, required: true });
      }
      for (const d of fabricDeps(j.breaks)) meta.breaks.push(d.id);
      for (const n of Array.isArray(j.jars) ? j.jars : []) if (n && n.file) nested.push(n.file);
    } catch (err) {
      /* битый json — пропускаем */
    }
  }

  const quilt = text("quilt.mod.json");
  if (quilt) {
    try {
      const j = parseLooseJson(quilt).quilt_loader || {};
      meta.kinds.push("quilt");
      if (j.id) meta.ids.push(String(j.id).toLowerCase());
      for (const p of Array.isArray(j.provides) ? j.provides : []) meta.provides.push(String(typeof p === "string" ? p : p && p.id).toLowerCase());
      meta.name = meta.name || (j.metadata && j.metadata.name) || j.id || null;
      meta.version = meta.version || (typeof j.version === "string" ? j.version : null);
      for (const d of quiltDeps(j.depends)) {
        if (d.id === "minecraft") {
          if (d.ranges) meta.mc = { syntax: "fabric", ranges: d.ranges };
        } else if (!d.optional) meta.deps.push({ id: d.id, required: true });
      }
      for (const d of quiltDeps(j.breaks)) meta.breaks.push(d.id);
      for (const n of Array.isArray(j.jars) ? j.jars : []) if (typeof n === "string") nested.push(n);
    } catch (err) {
      /* пропускаем */
    }
  }

  const neoToml = text("META-INF/neoforge.mods.toml");
  const forgeToml = text("META-INF/mods.toml");
  for (const [kind, toml] of [
    ["neoforge", neoToml],
    ["forge", forgeToml],
  ]) {
    if (!toml) continue;
    meta.kinds.push(kind);
    let parsed;
    try {
      parsed = parseModsToml(toml);
    } catch (err) {
      continue;
    }
    const own = new Set();
    for (const m of parsed.mods) {
      if (!m.modId) continue;
      const id = String(m.modId).toLowerCase();
      own.add(id);
      meta.ids.push(id);
      meta.name = meta.name || m.displayName || m.modId;
      if (!meta.version && typeof m.version === "string" && !m.version.includes("${")) meta.version = m.version;
    }
    for (const d of parsed.deps) {
      if (d.side === "SERVER") continue;
      if (!own.has(String(d.owner).toLowerCase()) && own.size) continue;
      if (d.id === "minecraft") {
        if (d.type === "required" && d.range) meta.mc = { syntax: "maven", ranges: [d.range] };
        continue;
      }
      if (d.type === "required") meta.deps.push({ id: d.id, required: true });
      if (d.type === "incompatible") meta.breaks.push(d.id);
    }
  }

  // Forge/NeoForge jar-in-jar
  const jarjar = text("META-INF/jarjar/metadata.json");
  if (jarjar) {
    try {
      for (const j of parseLooseJson(jarjar).jars || []) if (j && j.path) nested.push(j.path);
    } catch (err) {
      /* пропускаем */
    }
  }

  // Вложенные моды тоже «есть» в сборке (Fabric API, библиотеки внутри модов).
  if (depth < 2) {
    for (const p of nested.slice(0, 200)) {
      const e = zip.getEntry(String(p).replace(/^\/+/, ""));
      if (!e || e.header.size > 64 * 1024 * 1024) continue;
      let inner;
      try {
        inner = readJar(e.getData(), depth + 1);
      } catch (err) {
        inner = null;
      }
      if (inner) meta.provides.push(...inner.ids, ...inner.provides);
    }
  }

  if (!meta.kinds.length) return null;
  meta.ids = [...new Set(meta.ids)];
  meta.provides = [...new Set(meta.provides)];
  meta.breaks = [...new Set(meta.breaks)];
  return meta;
}

async function metaFor(full, stat) {
  const c = loadCache();
  const key = `${path.basename(full).replace(/\.disabled$/, "")}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  const hit = c.files[key];
  if (hit) {
    hit.used = Date.now();
    return hit.meta;
  }
  let meta = null;
  try {
    meta = readJar(await fs.promises.readFile(full));
  } catch (err) {
    meta = null;
  }
  c.files[key] = { meta, used: Date.now() };
  saveSoon();
  return meta;
}

// ---------- версии ----------

/** "1.21.1" → [1,21,1]; пре-релизы ("1.21-pre1", "1.21-rc1") чуть меньше релиза. */
function parseVersion(v) {
  const m = /^(\d+(?:\.\d+)*)(-(.+))?$/.exec(String(v).trim());
  if (!m) return null;
  return { nums: m[1].split(".").map(Number), pre: m[3] !== undefined };
}

function cmp(a, b) {
  const pa = typeof a === "string" ? parseVersion(a) : a;
  const pb = typeof b === "string" ? parseVersion(b) : b;
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i += 1) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0);
    if (d) return d;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1;
  return 0;
}

/** Maven-диапазон Forge/NeoForge: "[1.21,1.22)", "[1.20.1]", "(,1.21]"; null — не понял. */
function mavenMatches(spec, version) {
  const s = String(spec).replace(/\s+/g, "");
  if (!s || s === "*") return true;
  if (!/[[(]/.test(s)) return true; // просто «рекомендуемая» версия — подходит любая
  const ranges = s.match(/[[(][^\])]*[\])]/g);
  if (!ranges) return null;
  let understood = false;
  for (const r of ranges) {
    const lowInc = r[0] === "[";
    const highInc = r[r.length - 1] === "]";
    const body = r.slice(1, -1);
    const parts = body.split(",");
    if (parts.length === 1) {
      const c = cmp(version, parts[0]);
      if (c === null) continue;
      understood = true;
      if (c === 0) return true;
      continue;
    }
    const [lo, hi] = parts;
    const cLo = lo ? cmp(version, lo) : 1;
    const cHi = hi ? cmp(version, hi) : -1;
    if (cLo === null || cHi === null) continue;
    understood = true;
    const okLo = lo ? (lowInc ? cLo >= 0 : cLo > 0) : true;
    const okHi = hi ? (highInc ? cHi <= 0 : cHi < 0) : true;
    if (okLo && okHi) return true;
  }
  return understood ? false : null;
}

/** Одно условие Fabric: ">=1.21", "~1.21", "^1.20", "1.21.x", "1.21.1", "*". */
function fabricTermMatches(term, version) {
  const t = term.trim();
  if (!t || t === "*" || t === "x") return true;
  const m = /^(>=|<=|>|<|=|~|\^)?\s*(.+)$/.exec(t);
  if (!m) return null;
  const op = m[1] || "";
  let v = m[2].replace(/-$/, ""); // "1.21-" — «включая пре-релизы»
  if (/[xX*]/.test(v)) {
    const prefix = v.split(/\.?[xX*]/)[0];
    if (!/^\d+(\.\d+)*$/.test(prefix)) return null;
    const want = prefix.split(".").map(Number);
    const have = parseVersion(version);
    if (!have) return null;
    return want.every((n, i) => (have.nums[i] || 0) === n);
  }
  const c = cmp(version, v);
  if (c === null) return null;
  const pv = parseVersion(v);
  switch (op) {
    case ">=":
      return c >= 0;
    case "<=":
      return c <= 0;
    case ">":
      return c > 0;
    case "<":
      return c < 0;
    case "~": {
      const upper = { nums: [pv.nums[0], (pv.nums[1] || 0) + 1], pre: true };
      return c >= 0 && cmp(version, upper) < 0;
    }
    case "^": {
      const upper = { nums: [pv.nums[0] + 1], pre: true };
      return c >= 0 && cmp(version, upper) < 0;
    }
    default:
      return c === 0;
  }
}

function fabricMatches(ranges, version) {
  let understood = false;
  for (const r of ranges) {
    const terms = String(r).trim().split(/\s+/);
    let all = true;
    let known = true;
    for (const term of terms) {
      const ok = fabricTermMatches(term, version);
      if (ok === null) known = false;
      else if (!ok) all = false;
    }
    if (!known) continue;
    understood = true;
    if (all) return true;
  }
  return understood ? false : null;
}

function mcMatches(mc, version) {
  if (!mc || !/^\d+\.\d+(\.\d+)?$/.test(String(version))) return null;
  if (mc.syntax === "maven") return mavenMatches(mc.ranges[0], version);
  return fabricMatches(mc.ranges, version);
}

// ---------- проверка ----------

/** Нужна ли проверка этой сборке. */
function applies(build) {
  if (!build || build.kind === "server" || build.loader_type === "vanilla") return false;
  if (builds.isModpackCapable(build) && builds.modpackEnabled(build)) return false; // моды задаёт модпак сервера
  return settings.get().mod_check !== false;
}

function times(n) {
  const d = n % 10;
  const dd = n % 100;
  return d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? "раза" : "раз";
}

function loaderTitle(kind) {
  return { fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge" }[kind] || kind;
}

/** Подходит ли мод загрузчику сборки. null — нет данных. */
function loaderProblem(meta, build, hasConnector) {
  const k = new Set(meta.kinds);
  const loader = build.loader_type;
  const mcNew = cmp(build.mc_version, "1.20.5");
  if (loader === "fabric") {
    if (k.has("fabric")) return null;
    if (k.has("quilt")) return "Quilt";
    return [...k].map(loaderTitle).join("/");
  }
  if (loader === "quilt") {
    if (k.has("quilt") || k.has("fabric")) return null;
    return [...k].map(loaderTitle).join("/");
  }
  if (loader === "forge") {
    if (k.has("forge")) return null;
    if (k.has("neoforge")) return "NeoForge";
    return [...k].map(loaderTitle).join("/");
  }
  if (loader === "neoforge") {
    if (k.has("neoforge")) return null;
    if (k.has("forge")) return mcNew !== null && mcNew >= 0 ? "Forge" : null;
    if ((k.has("fabric") || k.has("quilt")) && hasConnector) return null; // Sinytra Connector запускает Fabric-моды
    return [...k].map(loaderTitle).join("/");
  }
  return null;
}

/**
 * Проверяет моды сборки. Возвращает { applies, checked, problems: [...] }.
 * problem: { id, type, title, text, files, fix?: { action, label, files?, modId? } }
 */
async function check(buildId, { force = false } = {}) {
  const build = builds.get(buildId);
  if (!build) throw new Error("Сборка не найдена");
  if (!force && !applies(build)) return { applies: false, checked: 0, problems: [] };
  const dir = path.join(builds.instanceDir(build), "mods");
  let names = [];
  try {
    names = (await fs.promises.readdir(dir)).filter((f) => f.toLowerCase().endsWith(".jar"));
  } catch (err) {
    return { applies: true, checked: 0, problems: [] };
  }

  const mods = [];
  for (const file of names) {
    const full = path.join(dir, file);
    let stat;
    try {
      stat = await fs.promises.stat(full);
    } catch (err) {
      continue;
    }
    if (!stat.isFile()) continue;
    const meta = await metaFor(full, stat);
    if (meta) mods.push({ file, mtime: stat.mtimeMs, meta });
  }
  saveSoon();

  const loader = build.loader_type;
  const builtin = new Set(BUILTIN[loader] || ["minecraft", "java"]);
  const provided = new Set(builtin);
  for (const m of mods) for (const id of [...m.meta.ids, ...m.meta.provides]) provided.add(id);
  const hasConnector = provided.has("connector");

  const problems = [];
  const name = (m) => m.meta.name || m.meta.ids[0] || m.file;

  // 1) не тот загрузчик
  const wrongLoader = new Set();
  for (const m of mods) {
    const other = loaderProblem(m.meta, build, hasConnector);
    if (!other) continue;
    wrongLoader.add(m.file);
    problems.push({
      id: `loader:${m.file}`,
      type: "loader",
      title: `«${name(m)}» — мод для ${other}`,
      text: `Эта сборка на ${loaderTitle(loader)}, а мод сделан для ${other}. С ним игра не запустится.`,
      files: [m.file],
      fix: { action: "disable", label: "Выключить мод", files: [m.file] },
    });
  }
  const active = mods.filter((m) => !wrongLoader.has(m.file));

  // 2) не та версия Minecraft
  for (const m of active) {
    if (mcMatches(m.meta.mc, build.mc_version) !== false) continue;
    const want = m.meta.mc.ranges.join(" или ");
    problems.push({
      id: `mc:${m.file}`,
      type: "mc",
      title: `«${name(m)}» — для другой версии Minecraft`,
      text: `Мод требует Minecraft ${want}, а в сборке ${build.mc_version}.`,
      files: [m.file],
      fix: { action: "disable", label: "Выключить мод", files: [m.file] },
    });
  }

  // 3) дубликаты
  const byId = new Map();
  for (const m of active) {
    for (const id of m.meta.ids) {
      if (builtin.has(id)) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(m);
    }
  }
  const dupSeen = new Set();
  for (const [id, list] of byId) {
    const files = [...new Set(list.map((m) => m.file))];
    if (files.length < 2) continue;
    const key = files.sort().join("|");
    if (dupSeen.has(key)) continue;
    dupSeen.add(key);
    const sorted = [...list].sort((a, b) => {
      const c = cmp(String(a.meta.version || "").replace(/^[^\d]*/, "").split(/[+\s]/)[0], String(b.meta.version || "").replace(/^[^\d]*/, "").split(/[+\s]/)[0]);
      return c !== null && c !== 0 ? c : a.mtime - b.mtime;
    });
    const keep = sorted[sorted.length - 1];
    const older = sorted.slice(0, -1).map((m) => m.file);
    problems.push({
      id: `dup:${id}`,
      type: "duplicate",
      title: `«${name(keep)}» установлен ${files.length} ${times(files.length)}`,
      text: `Файлы: ${files.join(", ")}. Нужен один — оставлю самый новый (${keep.file}).`,
      files,
      fix: { action: "disable", label: "Оставить новый", files: older },
    });
  }

  // 4) не хватает зависимостей
  const missing = new Map(); // id -> [mods]
  for (const m of active) {
    for (const d of m.meta.deps) {
      if (!d.required || provided.has(d.id)) continue;
      if (!missing.has(d.id)) missing.set(d.id, []);
      missing.get(d.id).push(name(m));
    }
  }
  for (const [id, who] of missing) {
    const users = [...new Set(who)];
    problems.push({
      id: `missing:${id}`,
      type: "missing",
      title: `Не хватает мода «${id}»`,
      text: `Он нужен для: ${users.slice(0, 4).join(", ")}${users.length > 4 ? ` и ещё ${users.length - 4}` : ""}.`,
      files: [],
      fix: { action: "install", label: "Найти и установить", modId: id },
    });
  }

  // 5) несовместимые моды
  for (const m of active) {
    for (const id of m.meta.breaks) {
      if (builtin.has(id)) continue;
      const other = active.find((o) => o !== m && (o.meta.ids.includes(id) || o.meta.provides.includes(id)));
      if (!other) continue;
      const pair = [m.file, other.file].sort().join("|");
      if (problems.some((p) => p.id === `breaks:${pair}`)) continue;
      problems.push({
        id: `breaks:${pair}`,
        type: "incompatible",
        title: `«${name(m)}» несовместим с «${name(other)}»`,
        text: `Мод «${name(m)}» сам пишет, что не работает вместе с «${name(other)}». Оставьте один из них.`,
        files: [m.file, other.file],
        fix: { action: "disable", label: `Выключить «${name(m)}»`, files: [m.file] },
      });
    }
  }

  return { applies: true, checked: mods.length, problems };
}

/** Выполнить «Исправить» из проверки. */
async function applyFix(buildId, fix) {
  const content = require("./content");
  if (!fix || typeof fix !== "object") throw new Error("Неизвестное исправление");
  if (fix.action === "disable") {
    const files = (Array.isArray(fix.files) ? fix.files : []).map((f) => path.basename(String(f)));
    for (const f of files) content.setEnabled(buildId, "mods", f, false);
    return { done: `Выключено: ${files.length}` };
  }
  if (fix.action === "install") {
    const id = String(fix.modId || "").toLowerCase();
    if (!/^[a-z0-9_.-]{2,64}$/.test(id)) throw new Error("Неверное имя мода");
    const modrinth = require("./modrinth");
    const slugs = [...new Set([id, id.replace(/_/g, "-"), id.replace(/-/g, "_")])];
    let projects = [];
    try {
      projects = await modrinth.projects(slugs);
    } catch (err) {
      throw new Error(`Не удалось спросить Modrinth: ${err.message}`);
    }
    const project = projects.find((p) => p && p.project_type === "mod");
    if (!project) throw new Error(`Мода «${id}» нет на Modrinth под таким именем — найдите его во вкладке «Моды» или на сайте автора`);
    const installed = await content.installProject(buildId, "mods", project.id);
    return { done: `Установлено: ${project.title}`, installed };
  }
  throw new Error("Неизвестное исправление");
}

/** Имя, id и версия мода из его файла (для отката модов). */
async function modInfo(full) {
  const stat = await fs.promises.stat(full);
  const meta = await metaFor(full, stat);
  if (!meta) return null;
  return { id: meta.ids[0] || null, name: meta.name || null, version: meta.version || null };
}

module.exports = { check, applyFix, applies, modInfo, _test: { readJar, mavenMatches, fabricMatches, mcMatches, parseModsToml, cmp } };
