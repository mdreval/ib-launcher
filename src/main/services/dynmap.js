/**
 * Кто сейчас на сервере (по Dynmap) — им presence.js подтверждает, что игрок
 * правда играет на IGROBAR, а не сидит в меню (для времени в игре).
 *
 * Dynmap сам отдаёт это в JSON (то же, чем пользуется его веб-карта):
 *   <dynmap_url>/up/configuration          — миры и карты;
 *   <dynmap_url>/up/world/<мир>/<время>    — players: [{ account, world, x, y, z }].
 * Игроки в мирах, которые Dynmap не рисует (или скрытые), приходят с
 * «чужим» миром — для них координат нет, пишем «в мире без карты».
 */

const builds = require("./builds");
const { fetchJson } = require("../core/http");

const CONFIG_TTL = 10 * 60 * 1000;
const PLAYERS_TTL = 5 * 1000;

let configCache = null; // { base, at, data }
let playersCache = null; // { base, at, data }

function baseUrl() {
  const server = builds.list().find((b) => b.kind === "server");
  const url = server && server.dynmap_url;
  if (!url) return null;
  return url.endsWith("/") ? url : `${url}/`;
}

async function config(base) {
  if (configCache && configCache.base === base && Date.now() - configCache.at < CONFIG_TTL) return configCache.data;
  const raw = await fetchJson(`${base}up/configuration`, { timeout: 8000 });
  const worlds = (raw.worlds || []).map((w) => ({
    name: String(w.name),
    title: String(w.title || w.name),
    maps: (w.maps || []).map((m) => ({ name: String(m.name), title: String(m.title || m.name) })),
  }));
  const data = {
    worlds,
    defaultWorld: raw.defaultworld || (worlds[0] && worlds[0].name) || null,
    defaultMap: raw.defaultmap || null,
  };
  configCache = { base, at: Date.now(), data };
  return data;
}

/** Игроки онлайн с координатами. */
async function players() {
  const base = baseUrl();
  if (!base) return { base: null, players: [] };
  if (playersCache && playersCache.base === base && Date.now() - playersCache.at < PLAYERS_TTL) return playersCache.data;
  const cfg = await config(base);
  if (!cfg.defaultWorld) return { base, players: [] };
  const raw = await fetchJson(`${base}up/world/${encodeURIComponent(cfg.defaultWorld)}/0`, { timeout: 8000 });
  const byName = new Map(cfg.worlds.map((w) => [w.name, w]));
  const list = (raw.players || [])
    .map((p) => {
      const name = String(p.account || p.name || "").replace(/<[^>]*>/g, "").trim();
      const world = byName.get(String(p.world || ""));
      return {
        name,
        onMap: !!world,
        world: world ? world.name : null,
        worldTitle: world ? world.title : null,
        map: world && world.maps[0] ? world.maps[0].name : null,
        x: world ? Math.round(p.x) : null,
        y: world ? Math.round(p.y) : null,
        z: world ? Math.round(p.z) : null,
      };
    })
    .filter((p) => /^[A-Za-z0-9_]{1,16}$/.test(p.name));
  const data = { base, players: list, at: Date.now() };
  playersCache = { base, at: Date.now(), data };
  return data;
}

module.exports = { players };
