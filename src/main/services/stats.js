/**
 * Статистика для профиля игрока: сколько наиграно (всего, по сборкам и по
 * аккаунтам), сколько запусков, когда играли первый и последний раз.
 * Файл: .LauncherIB\data\stats.json.
 *
 * «Наиграно» — только время, когда игрок в мире или на сервере: загрузка
 * игры и главное меню не считаются. Когда игрок вошёл/вышел, сообщают
 * game.js (по журналу игры) и presence.js (сервер IGROBAR видит игрока
 * онлайн) через setInWorld(). Из этого времени — значки и таблица лидеров.
 */

const path = require("path");

const paths = require("../paths");
const { readJson, writeJson } = require("../core/jsonFile");

const FILE = path.join(paths.LAUNCHER_DIR, "stats.json");
const running = new Map(); // buildId -> { started, accountId, playMs, playSince }

function load() {
  const s = readJson(FILE, null) || {};
  return {
    total_ms: s.total_ms || 0,
    launches: s.launches || 0,
    first_launch: s.first_launch || null,
    last_launch: s.last_launch || null,
    longest_ms: s.longest_ms || 0,
    builds: s.builds || {},
    accounts: s.accounts || {},
  };
}

/** Сколько уже наиграно в мире за эту сессию. */
function playedMs(r, now = Date.now()) {
  return r.playMs + (r.playSince !== null ? now - r.playSince : 0);
}

/** Игрок вошёл в мир / на сервер (true) или вышел в меню (false). */
function setInWorld(buildId, inWorld) {
  const r = running.get(buildId);
  if (!r) return;
  const now = Date.now();
  if (inWorld && r.playSince === null) r.playSince = now;
  if (!inWorld && r.playSince !== null) {
    r.playMs += now - r.playSince;
    r.playSince = null;
  }
}

function isInWorld(buildId) {
  const r = running.get(buildId);
  return !!(r && r.playSince !== null);
}

function gameStarted(buildId, accountId) {
  running.set(buildId, { started: Date.now(), accountId, playMs: 0, playSince: null });
  const s = load();
  s.launches += 1;
  s.first_launch = s.first_launch || Date.now();
  s.last_launch = Date.now();
  const b = (s.builds[buildId] = s.builds[buildId] || { ms: 0, launches: 0 });
  b.launches += 1;
  if (accountId) {
    const a = (s.accounts[accountId] = s.accounts[accountId] || { ms: 0, launches: 0 });
    a.launches += 1;
  }
  writeJson(FILE, s);
}

/** Игра закрылась. Возвращает итоги сессии (для окна «Итоги игры»). */
function gameStopped(buildId) {
  const r = running.get(buildId);
  if (!r) return null;
  running.delete(buildId);
  const ms = Math.max(0, playedMs(r));
  const s = load();
  const longestBefore = s.longest_ms;
  const accountBefore = r.accountId && s.accounts[r.accountId] ? s.accounts[r.accountId].ms : 0;
  s.total_ms += ms;
  s.longest_ms = Math.max(s.longest_ms, ms);
  const b = (s.builds[buildId] = s.builds[buildId] || { ms: 0, launches: 0 });
  b.ms += ms;
  if (r.accountId) {
    const a = (s.accounts[r.accountId] = s.accounts[r.accountId] || { ms: 0, launches: 0 });
    a.ms += ms;
  }
  writeJson(FILE, s);
  return {
    buildId,
    accountId: r.accountId || null,
    started: r.started,
    ms,
    longestBefore,
    record: ms > longestBefore && longestBefore > 0,
    accountMsBefore: accountBefore,
    accountMsAfter: accountBefore + ms,
    buildMs: b.ms,
  };
}

/** Текущая статистика (вместе с идущей прямо сейчас игрой). */
function get() {
  const s = load();
  const now = Date.now();
  for (const [buildId, r] of running) {
    const ms = playedMs(r, now);
    s.total_ms += ms;
    s.builds[buildId] = s.builds[buildId] || { ms: 0, launches: 0 };
    s.builds[buildId].ms += ms;
    if (r.accountId) {
      s.accounts[r.accountId] = s.accounts[r.accountId] || { ms: 0, launches: 0 };
      s.accounts[r.accountId].ms += ms;
    }
  }
  s.playing = [...running.keys()];
  return s;
}

module.exports = { gameStarted, gameStopped, get, setInWorld, isInWorld };
