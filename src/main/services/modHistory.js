/**
 * Откат модов до последнего рабочего запуска.
 *
 *  - После удачной игры (игрок побывал в мире, игра не вылетела) лаунчер
 *    запоминает «рабочий набор» модов сборки: какие файлы, их версии и
 *    включены ли они (markWorking).
 *  - Когда лаунчер обновляет, заменяет или удаляет мод, старый файл не
 *    стирается, а убирается в скрытую папку сборки .ib-rollback/files
 *    (discard) — чтобы его можно было вернуть.
 *  - changes() показывает, что поменялось с рабочего запуска: обновлено,
 *    добавлено, удалено, включено/выключено — самое свежее первым (скорее
 *    всего, оно и сломало запуск).
 *  - rollback() возвращает выбранное (или всё) как было. Если старого файла
 *    нет в копиях (удалили вручную), он скачивается заново с Modrinth по
 *    контрольной сумме.
 *
 * Сборки, где моды задаёт модпак сервера IGROBAR, не трогаем — там их
 * восстанавливает модпак.
 * Копии старше 30 дней удаляются, всего копий — не больше 1,5 ГБ на сборку.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const builds = require("./builds");
const modcheck = require("./modcheck");
const modrinth = require("./modrinth");
const { readJson, writeJson } = require("../core/jsonFile");
const { downloadFile } = require("../core/http");

const DIR = ".ib-rollback";
const DISABLED = ".disabled";
const KEEP_MS = 30 * 24 * 3600 * 1000;
const MAX_BACKUP_BYTES = 1.5 * 1024 * 1024 * 1024;

function applies(build) {
  if (!build || build.loader_type === "vanilla") return false;
  return !(builds.isModpackCapable(build) && builds.modpackEnabled(build));
}

function dirs(build) {
  const inst = builds.instanceDir(build);
  const root = path.join(inst, DIR);
  return { mods: path.join(inst, "mods"), root, files: path.join(root, "files"), state: path.join(root, "state.json") };
}

function load(build) {
  const s = readJson(dirs(build).state, null) || {};
  return { v: 1, working: s.working || null, backups: s.backups || {}, hashes: s.hashes || {} };
}

function save(build, state) {
  const d = dirs(build);
  fs.mkdirSync(d.root, { recursive: true });
  writeJson(d.state, state);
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

/** sha1 с кэшем по имени/размеру/времени файла. */
async function hashCached(state, full, stat) {
  const key = `${path.basename(full)}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  if (state.hashes[key]) return state.hashes[key];
  const sha1 = await sha1Of(full);
  state.hashes[key] = sha1;
  return sha1;
}

const plainName = (file) => (file.endsWith(DISABLED) ? file.slice(0, -DISABLED.length) : file);

/** Моды в папке сейчас: { "имя.jar": { sha1, size, enabled, id, name, version, mtime } }. */
async function scan(build, state) {
  const d = dirs(build);
  const out = {};
  let names = [];
  try {
    names = fs.readdirSync(d.mods).filter((f) => /\.jar(\.disabled)?$/i.test(f));
  } catch (err) {
    return out;
  }
  const liveKeys = new Set();
  for (const file of names) {
    const full = path.join(d.mods, file);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch (err) {
      continue;
    }
    if (!stat.isFile()) continue;
    liveKeys.add(`${file}|${stat.size}|${Math.round(stat.mtimeMs)}`);
    const sha1 = await hashCached(state, full, stat);
    let info = null;
    try {
      info = await modcheck.modInfo(full);
    } catch (err) {
      info = null;
    }
    out[plainName(file)] = {
      sha1,
      size: stat.size,
      enabled: !file.endsWith(DISABLED),
      id: (info && info.id) || null,
      name: (info && info.name) || plainName(file).replace(/\.jar$/i, ""),
      version: (info && info.version) || null,
      mtime: stat.mtimeMs,
    };
  }
  // кэш хэшей — только для файлов, которые есть
  for (const k of Object.keys(state.hashes)) if (!liveKeys.has(k)) delete state.hashes[k];
  return out;
}

function backupPath(build, sha1) {
  return path.join(dirs(build).files, `${sha1}.jar`);
}

function pruneBackups(build, state) {
  const now = Date.now();
  const list = Object.entries(state.backups).sort((a, b) => b[1].at - a[1].at); // новые первыми
  let total = 0;
  for (const [sha1, b] of list) {
    const file = backupPath(build, sha1);
    const old = now - b.at > KEEP_MS;
    total += b.size || 0;
    if (old || total > MAX_BACKUP_BYTES || !fs.existsSync(file)) {
      try {
        fs.rmSync(file, { force: true });
      } catch (err) {
        /* занят — в следующий раз */
      }
      delete state.backups[sha1];
    }
  }
}

/** Игра прошла хорошо — запомнить текущие моды как рабочие. */
async function markWorking(buildId) {
  const build = builds.get(buildId);
  if (!applies(build)) return false;
  const state = load(build);
  const files = await scan(build, state);
  state.working = { at: Date.now(), files };
  pruneBackups(build, state);
  save(build, state);
  return true;
}

/**
 * Лаунчер убирает мод (обновление, замена, удаление): вместо удаления —
 * в копии, чтобы можно было откатить. Не мод или сборка модпака — просто удалить.
 */
async function discard(build, full) {
  const inMods = path.dirname(full) === dirs(build).mods && /\.jar(\.disabled)?$/i.test(full);
  if (!inMods || !applies(build) || !fs.existsSync(full)) {
    fs.rmSync(full, { force: true });
    return;
  }
  const state = load(build);
  let sha1;
  let info = null;
  try {
    sha1 = await sha1Of(full);
    info = await modcheck.modInfo(full).catch(() => null);
  } catch (err) {
    fs.rmSync(full, { force: true });
    return;
  }
  const dest = backupPath(build, sha1);
  const size = fs.statSync(full).size;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) fs.rmSync(full, { force: true });
  else {
    try {
      fs.renameSync(full, dest);
    } catch (err) {
      if (err && (err.code === "EBUSY" || err.code === "EPERM")) throw err; // файл держит игра
      fs.copyFileSync(full, dest);
      fs.rmSync(full, { force: true });
    }
  }
  state.backups[sha1] = { file: plainName(path.basename(full)), name: (info && info.name) || null, version: (info && info.version) || null, size, at: Date.now() };
  save(build, state);
}

/** Ключ, по которому старая и новая версия — «один и тот же мод». */
const keyOf = (file, e) => (e.id ? `id:${e.id}` : `file:${file.toLowerCase()}`);

function groupByKey(files) {
  const map = new Map();
  for (const [file, e] of Object.entries(files)) {
    const k = keyOf(file, e);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ file, ...e });
  }
  return map;
}

/** Что поменялось с последнего рабочего запуска. */
async function changes(buildId) {
  const build = builds.get(buildId);
  if (!applies(build)) return { available: false, reason: "modpack", changes: [] };
  const state = load(build);
  if (!state.working) return { available: false, reason: "never", changes: [] };
  const current = await scan(build, state);
  save(build, state);
  const was = groupByKey(state.working.files);
  const now = groupByKey(current);
  const out = [];
  for (const k of new Set([...was.keys(), ...now.keys()])) {
    const w = was.get(k) || [];
    const c = now.get(k) || [];
    const wSha = new Set(w.map((x) => x.sha1));
    const cSha = new Set(c.map((x) => x.sha1));
    const same = w.length === c.length && [...wSha].every((s) => cSha.has(s));
    const name = (c[0] && c[0].name) || (w[0] && w[0].name) || k;
    if (same) {
      // те же файлы — может, включили/выключили
      for (const x of c) {
        const old = w.find((y) => y.sha1 === x.sha1);
        if (old && old.enabled !== x.enabled) out.push({ id: `toggle:${k}`, type: x.enabled ? "enabled" : "disabled", name, key: k, when: x.mtime });
      }
      continue;
    }
    if (w.length && c.length) {
      out.push({ id: `update:${k}`, type: "updated", name, key: k, from: w[0].version || w[0].file, to: c[0].version || c[0].file, when: Math.max(...c.map((x) => x.mtime)) });
    } else if (c.length) {
      out.push({ id: `add:${k}`, type: "added", name, key: k, to: c[0].version || c[0].file, when: Math.max(...c.map((x) => x.mtime)) });
    } else {
      const backupAt = Math.max(0, ...w.map((x) => (state.backups[x.sha1] && state.backups[x.sha1].at) || 0));
      out.push({ id: `remove:${k}`, type: "removed", name, key: k, from: w[0].version || w[0].file, when: backupAt || state.working.at });
    }
  }
  out.sort((a, b) => b.when - a.when);
  if (out.length) out[0].latest = true; // самое свежее — первый подозреваемый
  return { available: true, workingAt: state.working.at, changes: out };
}

/** Вернуть старый файл: из копии или заново с Modrinth. */
async function restore(build, state, entry) {
  const d = dirs(build);
  const target = path.join(d.mods, entry.enabled ? entry.file : entry.file + DISABLED);
  const copy = backupPath(build, entry.sha1);
  if (fs.existsSync(copy)) {
    fs.copyFileSync(copy, target);
    return true;
  }
  let versions = {};
  try {
    versions = await modrinth.versionsByHashes([entry.sha1]);
  } catch (err) {
    versions = {};
  }
  const v = versions[entry.sha1];
  const file = v && (v.files || []).find((f) => f.hashes && f.hashes.sha1 === entry.sha1);
  if (!file) return false;
  await downloadFile(file.url, target, { sha1: entry.sha1 });
  return true;
}

/** Откатить выбранные изменения (ids) или все (ids = null). */
async function rollback(buildId, ids = null) {
  const build = builds.get(buildId);
  if (!applies(build)) throw new Error("В этой сборке моды задаёт модпак сервера — откат не нужен");
  const state = load(build);
  if (!state.working) throw new Error("Ещё не было удачного запуска — откатывать не к чему");
  const { changes: list } = await changes(buildId);
  const wanted = list.filter((c) => !ids || ids.includes(c.id));
  const current = await scan(build, state);
  const was = groupByKey(state.working.files);
  const now = groupByKey(current);
  const d = dirs(build);
  const done = [];
  const failed = [];

  for (const ch of wanted) {
    const w = was.get(ch.key) || [];
    const c = now.get(ch.key) || [];
    try {
      if (ch.type === "enabled" || ch.type === "disabled") {
        for (const x of c) {
          const old = w.find((y) => y.sha1 === x.sha1);
          if (!old || old.enabled === x.enabled) continue;
          const from = path.join(d.mods, x.enabled ? x.file : x.file + DISABLED);
          const to = path.join(d.mods, old.enabled ? x.file : x.file + DISABLED);
          fs.renameSync(from, to);
        }
        done.push(ch.name);
        continue;
      }
      // убрать то, чего не было (новая версия, добавленный мод)
      for (const x of c) {
        if (w.some((y) => y.sha1 === x.sha1)) continue;
        await discard(build, path.join(d.mods, x.enabled ? x.file : x.file + DISABLED));
      }
      // вернуть то, что было
      const back = load(build); // discard мог дописать копии
      let ok = true;
      for (const x of w) {
        if (c.some((y) => y.sha1 === x.sha1)) continue;
        if (!(await restore(build, back, x))) ok = false;
      }
      if (ok) done.push(ch.name);
      else failed.push(`${ch.name}: старой версии нет ни в копиях, ни на Modrinth — установите её заново`);
    } catch (err) {
      failed.push(`${ch.name}: ${err && err.code === "EBUSY" ? "файл занят — закройте игру" : err.message}`);
    }
  }
  return { done, failed };
}

module.exports = { applies, markWorking, discard, changes, rollback };
