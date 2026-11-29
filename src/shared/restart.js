/*
 * Ежедневный рестарт сервера: когда следующий.
 *
 * В data/server_profiles.json у сервера:
 *   "restart_time": "05:00"            — время рестарта (можно несколько: "05:00, 17:00")
 *   "restart_timezone": "Europe/Moscow" — часовой пояс этого времени (IANA)
 * Игроки в других часовых поясах видят правильный отсчёт.
 *
 * Файл используется и интерфейсом (window.IB_RESTART), и main-процессом (require).
 */
(function (root) {
  /** "05:00, 17:30" → [{ h: 5, m: 0 }, { h: 17, m: 30 }] */
  function parseTimes(value) {
    const list = Array.isArray(value) ? value : String(value || "").split(/[,;]+/);
    const out = [];
    for (const raw of list) {
      const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(String(raw));
      if (!m) continue;
      const h = parseInt(m[1], 10);
      const mi = parseInt(m[2], 10);
      if (h < 24 && mi < 60) out.push({ h, m: mi });
    }
    return out;
  }

  function validZone(tz) {
    if (!tz) return null;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch (err) {
      return null;
    }
  }

  /** Части даты (год, месяц, день, час…) момента ts в часовом поясе tz. */
  function partsIn(ts, tz) {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const p = {};
    for (const part of dtf.formatToParts(new Date(ts))) p[part.type] = part.value;
    return { y: +p.year, mo: +p.month - 1, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
  }

  /** Смещение пояса tz от UTC в момент ts (мс). */
  function offsetMs(ts, tz) {
    const p = partsIn(ts, tz);
    return Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s) - Math.floor(ts / 1000) * 1000;
  }

  /** «Часы на стене» в поясе tz → момент времени. */
  function wallToTs(y, mo, d, h, mi, tz) {
    if (!tz) return new Date(y, mo, d, h, mi, 0, 0).getTime();
    const guess = Date.UTC(y, mo, d, h, mi);
    let ts = guess - offsetMs(guess, tz);
    ts = guess - offsetMs(ts, tz); // поправка на переход летнего/зимнего времени
    return ts;
  }

  /** Ближайший рестарт после now (мс) или null, если время не задано. */
  function nextRestart(times, tz, now = Date.now()) {
    const list = parseTimes(times);
    if (!list.length) return null;
    const zone = validZone(tz);
    let today;
    if (zone) today = partsIn(now, zone);
    else {
      const d = new Date(now);
      today = { y: d.getFullYear(), mo: d.getMonth(), d: d.getDate() };
    }
    let best = null;
    for (let add = 0; add <= 2; add += 1) {
      const day = new Date(Date.UTC(today.y, today.mo, today.d + add));
      for (const t of list) {
        const ts = wallToTs(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), t.h, t.m, zone);
        if (ts > now && (best === null || ts < best)) best = ts;
      }
      if (best !== null) break;
    }
    return best;
  }

  /** Последний рестарт до now (для «сервер перезапускается»). */
  function lastRestart(times, tz, now = Date.now()) {
    const next = nextRestart(times, tz, now - 26 * 3600 * 1000);
    if (next === null) return null;
    let prev = null;
    let cursor = next;
    let guard = 0;
    while (cursor !== null && cursor <= now && guard < 200) {
      prev = cursor;
      cursor = nextRestart(times, tz, cursor);
      guard += 1;
    }
    return prev;
  }

  const api = { parseTimes, nextRestart, lastRestart };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.IB_RESTART = api;
})(typeof window !== "undefined" ? window : this);
