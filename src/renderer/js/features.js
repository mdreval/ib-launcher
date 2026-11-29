/*
 * Функции 2.2:
 *  - ссылки igrobar:// (вход на сервер из Discord/Telegram, сборка по коду);
 *  - итоги игры после закрытия Minecraft;
 *  - значки за наигранные часы и таблица лидеров;
 *  - сборка по короткому коду (поделиться / установить);
 *  - проверка модов перед запуском своих сборок;
 *  - всплывашки «сервер снова в сети» и «скоро рестарт».
 */
(function () {
  const IB = window.IB;
  const { h, run, toast, fmt } = IB;
  const api = window.ib;
  const S = IB.state;

  function duration(ms) {
    const min = Math.round((ms || 0) / 60000);
    if (min < 1) return "меньше минуты";
    const hrs = Math.floor(min / 60);
    const m = min % 60;
    if (!hrs) return `${m} ${fmt.plural(m, "минута", "минуты", "минут")}`;
    return `${hrs} ч${m ? ` ${m} мин` : ""}`;
  }

  // ======================== значки за часы ========================

  const BADGE_HOURS = [1, 5, 10, 20, 50, 75, 100, 500, 1000];
  const HOUR = 3600 * 1000;

  function badgeTier(hours) {
    if (hours >= 1000) return "netherite";
    if (hours >= 500) return "diamond";
    if (hours >= 100) return "gold";
    if (hours >= 20) return "silver";
    return "bronze";
  }

  const hoursLabel = (n) => `${n} ${fmt.plural(n, "час", "часа", "часов")}`;

  function badgeEl(hours, { locked = false, small = false } = {}) {
    return h(
      "span",
      {
        class: `hbadge hbadge--${badgeTier(hours)}${locked ? " is-locked" : ""}${small ? " hbadge--sm" : ""}`,
        title: locked ? `${hoursLabel(hours)} в игре — ещё впереди` : `${hoursLabel(hours)} в игре`,
      },
      h("b", { text: String(hours) }),
      h("small", { text: "ч" })
    );
  }

  const earned = (ms) => BADGE_HOURS.filter((n) => (ms || 0) >= n * HOUR);
  const best = (ms) => {
    const list = earned(ms);
    return list.length ? list[list.length - 1] : null;
  };

  /** Полоса значков для профиля: полученные светятся, остальные — тусклые; + сколько до следующего. */
  function badgeShelf(ms) {
    const got = new Set(earned(ms));
    const shelf = h("div", { class: "badge-shelf" }, BADGE_HOURS.map((n) => badgeEl(n, { locked: !got.has(n) })));
    const next = BADGE_HOURS.find((n) => !got.has(n));
    const note = next
      ? h("div", { class: "muted badge-shelf__note", text: `До значка «${hoursLabel(next)}» осталось ${duration(next * HOUR - (ms || 0))}` })
      : h("div", { class: "muted badge-shelf__note", text: "Все значки собраны — легенда IGROBAR!" });
    return h("div", {}, shelf, note);
  }

  IB.badges = { HOURS: BADGE_HOURS, el: badgeEl, earned, best, shelf: badgeShelf, label: hoursLabel };

  // ======================== таблица лидеров ========================

  async function leaderboardModal() {
    const body = h("div", { class: "leaderboard" }, h("div", { class: "home-side__empty" }, h("span", { class: "spinner" }), "Загружаю таблицу…"));
    const settingsBtn = h("button", {
      class: "btn btn--ghost",
      text: "Настройки участия",
      onClick: () => {
        m.close();
        IB.go("settings");
      },
    });
    const m = IB.modal({ title: "Таблица лидеров", wide: true, content: body, footer: [settingsBtn, h("button", { class: "btn", text: "Закрыть", onClick: () => m.close() })] });
    let data;
    try {
      data = await api.leaderboard.top(true);
    } catch (err) {
      body.textContent = "";
      body.append(h("div", { class: "home-side__empty", text: `Не удалось загрузить таблицу: ${err.message}` }));
      return;
    }
    body.textContent = "";
    body.append(h("p", { class: "soft", style: { marginTop: 0 }, text: "Сколько наиграно через Igrobar Launcher. Время считает лаунчер, сервер не даёт его накрутить." }));
    if (!data.players.length) {
      body.append(h("div", { class: "home-side__empty", text: "Пока пусто — сыграйте, и вы окажетесь первым!" }));
    } else {
      const list = h("div", { class: "lb-list" });
      for (const p of data.players) {
        const ms = p.minutes * 60000;
        const top = best(ms);
        list.append(
          h(
            "div",
            { class: `lb-row${p.mine ? " lb-row--mine" : ""}${p.place <= 3 ? ` lb-row--top${p.place}` : ""}` },
            h("span", { class: "lb-row__place", text: String(p.place) }),
            IB.headEl ? IB.headEl(p.name, 26) : null,
            h("span", { class: "lb-row__name", text: p.name }),
            top ? badgeEl(top, { small: true }) : h("span", {}),
            h("span", { class: "lb-row__time", text: duration(ms) })
          )
        );
      }
      body.append(list);
      if (!data.players.some((p) => p.mine) && data.enabled) {
        body.append(h("div", { class: "home-side__note", text: "Вас пока нет в первой полусотне — время отправляется после каждой игры." }));
      }
    }
    if (!data.enabled) body.append(h("div", { class: "home-side__note", text: "Вы не участвуете в таблице — включите это в «Настройках» → «Сервер и друзья»." }));
  }

  IB.modals = IB.modals || {};
  IB.modals.leaderboard = leaderboardModal;

  // ======================== итоги игры ========================

  function sessionSummary(p) {
    if (S.settings && S.settings.session_summary === false) return;
    const build = IB.buildById(p.buildId);
    const before = new Set(earned(p.accountMsBefore));
    const fresh = earned(p.accountMsAfter).filter((n) => !before.has(n));
    const tile = (icon, value, label, accent) => h("div", { class: `stat-tile${accent ? " stat-tile--accent" : ""}` }, IB.iconEl(icon), h("strong", { text: value }), h("span", { text: label }));
    const content = h(
      "div",
      { class: "stack session" },
      h("p", { class: "soft", style: { margin: 0 }, text: build ? `Сборка «${build.name}»` : "" }),
      h(
        "div",
        { class: "stat-grid" },
        tile("clock", duration(p.ms), "за эту игру"),
        tile("image", String(p.screenshots || 0), fmt.plural(p.screenshots || 0, "скриншот", "скриншота", "скриншотов")),
        p.record ? tile("trophy", "Новый рекорд!", "самая долгая игра", true) : tile("trophy", duration(Math.max(p.longestBefore || 0, p.ms)), "ваш рекорд"),
        tile("star", duration(p.accountMsAfter), "всего этим аккаунтом")
      ),
      fresh.length
        ? h("div", { class: "session__badges" }, h("strong", { text: fresh.length > 1 ? "Новые значки!" : "Новый значок!" }), h("div", { class: "badge-shelf" }, fresh.map((n) => badgeEl(n))))
        : null
    );
    const footer = [];
    if (p.screenshots > 0 && build) {
      footer.push(
        h("button", {
          class: "btn",
          html: `${IB.icon("image")}Скриншоты`,
          onClick: () => {
            m.close();
            IB.go("content", { buildId: build.id, kind: "screenshots" });
          },
        })
      );
    }
    footer.push(
      h("button", {
        class: "btn btn--ghost",
        html: `${IB.icon("trophy")}Таблица лидеров`,
        onClick: () => {
          m.close();
          leaderboardModal();
        },
      }),
      h("button", { class: "btn btn--primary", text: "Отлично", onClick: () => m.close() })
    );
    const m = IB.modal({ title: "Итоги игры", content, footer });
  }

  // ======================== проверка модов ========================

  const CHECK_ICONS = { loader: "alert", mc: "alert", duplicate: "copy", missing: "download", incompatible: "close" };

  /**
   * Окно с найденными проблемами. forLaunch — с кнопкой «Запустить всё равно».
   * Возвращает Promise<"launch" | "cancel">.
   */
  function modcheckDialog(buildId, initial, { forLaunch = false } = {}) {
    return new Promise((resolve) => {
      let result = initial;
      let answer = "cancel";
      const list = h("div", { class: "check-list" });
      const intro = h("p", { class: "soft", style: { margin: 0 } });
      const recheck = h("button", { class: "btn btn--ghost", html: `${IB.icon("refresh")}Проверить снова` });
      const modsBtn = h("button", {
        class: "btn btn--ghost",
        html: `${IB.icon("cube")}Открыть моды`,
        onClick: () => {
          m.close();
          IB.go("content", { buildId, kind: "mods" });
        },
      });
      const launchBtn = forLaunch ? h("button", { class: "btn" }) : null;
      const footer = [modsBtn, recheck];
      if (launchBtn) footer.push(launchBtn);
      else footer.push(h("button", { class: "btn btn--primary", text: "Готово", onClick: () => m.close() }));
      const m = IB.modal({ title: "Проверка модов", wide: true, content: h("div", { class: "stack" }, intro, list), footer, onClose: () => resolve(answer) });

      if (launchBtn) {
        launchBtn.addEventListener("click", () => {
          answer = "launch";
          m.close();
        });
      }

      async function recheckNow() {
        recheck.disabled = true;
        const r = await run(() => api.modcheck.run(buildId, true));
        recheck.disabled = false;
        if (r) {
          result = r;
          render();
        }
      }
      recheck.addEventListener("click", recheckNow);

      function render() {
        list.textContent = "";
        const problems = result.problems || [];
        intro.textContent = problems.length
          ? `Проверено модов: ${result.checked}. С этим игра, скорее всего, не запустится:`
          : `Проверено модов: ${result.checked}. Проблем не найдено.`;
        if (launchBtn) {
          launchBtn.className = problems.length ? "btn" : "btn btn--primary";
          launchBtn.innerHTML = problems.length ? "Запустить всё равно" : `${IB.icon("play")}Играть`;
        }
        if (!problems.length) {
          list.append(h("div", { class: "check-ok" }, IB.iconEl("check"), h("span", { text: "Всё в порядке — можно играть" })));
          return;
        }
        for (const p of problems) {
          let btn = null;
          if (p.fix) {
            btn = h("button", { class: "btn btn--sm", text: p.fix.label });
            btn.addEventListener("click", async () => {
              btn.disabled = true;
              btn.innerHTML = '<span class="spinner"></span>';
              const res = await run(() => api.modcheck.fix(buildId, p.fix));
              if (res) {
                toast(res.done, "success");
                await recheckNow();
              } else {
                btn.disabled = false;
                btn.textContent = p.fix.label;
              }
            });
          }
          list.append(
            h(
              "div",
              { class: `check-item check-item--${p.type}` },
              IB.iconEl(CHECK_ICONS[p.type] || "alert"),
              h("div", { class: "check-item__body" }, h("strong", { text: p.title }), h("p", { text: p.text })),
              btn
            )
          );
        }
      }
      render();
    });
  }

  /** Перед «Играть» в своей сборке: true — запускать, false — не надо. */
  async function checkBeforeLaunch(buildId) {
    const build = IB.buildById(buildId);
    if (!build || build.kind === "server" || build.loader_type === "vanilla") return true;
    if (S.settings && S.settings.mod_check === false) return true;
    let res = null;
    try {
      res = await api.modcheck.run(buildId, false);
    } catch (err) {
      return true; // проверка не удалась — не мешаем запуску
    }
    if (!res || !res.applies || !res.problems.length) return true;
    return (await modcheckDialog(buildId, res, { forLaunch: true })) === "launch";
  }

  IB.modcheck = { dialog: modcheckDialog, beforeLaunch: checkBeforeLaunch };

  // ======================== откат модов ========================

  const CHANGE_TEXT = {
    updated: (c) => `обновлён: ${c.from} → ${c.to}`,
    added: (c) => `добавлен${c.to ? `: ${c.to}` : ""}`,
    removed: (c) => `удалён${c.from ? `: ${c.from}` : ""}`,
    enabled: () => "включён",
    disabled: () => "выключен",
  };
  const CHANGE_ICON = { updated: "refresh", added: "plus", removed: "trash", enabled: "check", disabled: "close" };

  /**
   * «Откатить моды»: что поменялось с последнего удачного запуска.
   * По умолчанию отмечено только последнее изменение — скорее всего, оно и сломало игру.
   */
  async function rollbackDialog(buildId) {
    const res = await run(() => api.modhistory.changes(buildId));
    if (!res) return;
    if (!res.available) {
      toast(res.reason === "never" ? "Пока не было удачного запуска с этими модами — откатывать не к чему" : "Моды этой сборки задаёт модпак сервера — откат не нужен", "info");
      return;
    }
    if (!res.changes.length) {
      toast("С последнего удачного запуска моды не менялись", "info");
      return;
    }
    const checks = new Map();
    const list = h("div", { class: "check-list" });
    for (const c of res.changes) {
      const box = h("input", { type: "checkbox" });
      box.checked = !!c.latest;
      checks.set(c.id, box);
      list.append(
        h(
          "label",
          { class: `rb-item${c.latest ? " rb-item--latest" : ""}` },
          box,
          IB.iconEl(CHANGE_ICON[c.type] || "cube"),
          h(
            "div",
            { class: "check-item__body" },
            h("strong", { text: c.name }),
            h("p", { text: `${CHANGE_TEXT[c.type](c)} · ${fmt.ago(c.when)}` })
          ),
          c.latest ? h("span", { class: "rb-item__tag", text: "последнее изменение" }) : null
        )
      );
    }
    const intro = h("p", { class: "soft", style: { margin: 0 }, text: `Последний удачный запуск — ${fmt.ago(res.workingAt)}. С тех пор в модах изменилось:` });
    const hint = h("p", { class: "muted", style: { margin: 0, fontSize: "12.5px" }, text: "Отмечено последнее изменение — скорее всего, игра сломалась из-за него. Не помогло — откатите остальное или всё сразу." });
    const doRollback = async (ids, btn) => {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span>Откат…';
      const out = await run(() => api.modhistory.rollback(buildId, ids));
      if (!out) {
        btn.disabled = false;
        btn.textContent = btn.dataset.label;
        return;
      }
      m.close();
      if (out.done.length) toast(`Откачено: ${out.done.join(", ")} — запустите игру`, "success", 6000);
      if (out.failed.length) toast(out.failed.join("; "), "error", 8000);
      if (S.page === "content") IB.go("content", { buildId, kind: "mods" });
    };
    const allBtn = h("button", { class: "btn", text: "Откатить всё", "data-label": "Откатить всё" });
    const selBtn = h("button", { class: "btn btn--primary", text: "Откатить выбранное", "data-label": "Откатить выбранное" });
    allBtn.addEventListener("click", () => doRollback(null, allBtn));
    selBtn.addEventListener("click", () => {
      const ids = [...checks].filter(([, b]) => b.checked).map(([id]) => id);
      if (!ids.length) return toast("Отметьте, что откатить", "info");
      doRollback(ids, selBtn);
    });
    const m = IB.modal({
      title: "Откатить моды",
      wide: true,
      content: h("div", { class: "stack" }, intro, list, hint),
      footer: [h("button", { class: "btn btn--ghost", text: "Отмена", onClick: () => m.close() }), allBtn, selBtn],
    });
  }

  IB.rollback = { dialog: rollbackDialog };

  // ======================== сборка по коду ========================

  function progressBox() {
    const bar = h("div", { class: "progress" }, h("div", { class: "progress__bar" }));
    const text = h("div", { class: "soft", text: "Подготовка…" });
    return {
      el: h("div", { class: "stack" }, text, bar),
      set(p) {
        text.textContent = p.text || "…";
        bar.firstChild.style.width = `${Math.max(0, Math.min(100, p.percent || 0))}%`;
      },
    };
  }

  async function copy(text, okMessage) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMessage, "success");
    } catch (err) {
      toast("Не удалось скопировать", "error");
    }
  }

  /** «Поделиться кодом»: загрузить сборку и показать код. */
  async function shareModal(buildId) {
    const build = IB.buildById(buildId);
    if (!build) return;
    const progress = progressBox();
    const content = h("div", { class: "stack" }, progress.el);
    const m = IB.modal({ title: `Поделиться «${build.name}»`, closable: false, content });
    const off = api.on("share:progress", (p) => p.buildId === buildId && progress.set(p));
    let res;
    try {
      res = await api.packs.share(buildId);
    } catch (err) {
      off();
      m.close();
      toast(err.message, "error");
      return;
    }
    off();
    m.close();
    const codeEl = h("div", { class: "share-code", text: res.pretty, title: "Нажмите, чтобы скопировать" });
    codeEl.addEventListener("click", () => copy(res.pretty, "Код скопирован"));
    const done = IB.modal({
      title: "Код сборки готов",
      content: h(
        "div",
        { class: "stack share" },
        codeEl,
        h("p", { class: "soft", style: { margin: 0 }, text: "Друг открывает «Сборки» → «По коду» и вводит этот код. Или отправьте ссылку в Discord/Telegram — по ней лаунчер откроется сам. Код работает 30 дней." }),
        h(
          "div",
          { class: "muted", style: { fontSize: "12.5px" } },
          `Моды с Modrinth: ${res.remote} (друг скачает их сам) · своих файлов: ${res.local} · размер: ${fmt.bytes(res.size)}`
        )
      ),
      footer: [
        h("button", { class: "btn", html: `${IB.icon("link")}Скопировать ссылку`, onClick: () => copy(res.link, "Ссылка скопирована — вставьте её в Discord или Telegram") }),
        h("button", { class: "btn btn--primary", html: `${IB.icon("copy")}Скопировать код`, onClick: () => copy(res.pretty, "Код скопирован") }),
      ],
    });
    return done;
  }

  /** «Установить по коду». prefill — код из ссылки. */
  function installByCode(prefill) {
    const input = h("input", { class: "input share-input", placeholder: "K7F-2QX", maxlength: "8", spellcheck: "false", autocomplete: "off" });
    const infoBox = h("div", { class: "share-info", hidden: true });
    const findBtn = h("button", { class: "btn", html: `${IB.icon("search")}Найти` });
    const installBtn = h("button", { class: "btn btn--primary", html: `${IB.icon("download")}Установить`, disabled: true });
    const m = IB.modal({
      title: "Сборка по коду",
      content: h(
        "div",
        { class: "stack" },
        h("p", { class: "soft", style: { margin: 0 }, text: "Введите код, который прислал друг. Лаунчер создаст такую же сборку: те же моды, конфиги и настройки." }),
        h("div", { class: "row", style: { gap: "8px" } }, input, findBtn),
        infoBox
      ),
      footer: [h("button", { class: "btn btn--ghost", text: "Отмена", onClick: () => m.close() }), installBtn],
    });
    let found = null;

    input.addEventListener("input", () => {
      const caret = input.selectionStart;
      input.value = input.value.toUpperCase().replace(/[^0-9A-Z-]/g, "");
      input.setSelectionRange(caret, caret);
      found = null;
      installBtn.disabled = true;
    });

    async function find() {
      const code = input.value.trim();
      if (!code) return;
      findBtn.disabled = true;
      infoBox.hidden = false;
      infoBox.textContent = "";
      infoBox.append(h("span", { class: "spinner" }), " Ищу сборку…");
      try {
        found = await api.packs.codeInfo(code);
      } catch (err) {
        found = null;
        infoBox.textContent = err.message;
        findBtn.disabled = false;
        return;
      }
      findBtn.disabled = false;
      input.value = found.pretty;
      infoBox.textContent = "";
      const loader = IB.LOADERS[found.loader_type] ? IB.LOADERS[found.loader_type].short : found.loader_type;
      infoBox.append(
        h("strong", { text: found.name || "Сборка" }),
        h("div", { class: "muted", text: `${found.loader_type === "vanilla" ? "" : `${loader} ${found.loader_version || ""} · `}Minecraft ${found.mc_version}${found.mods ? ` · модов: ${found.mods}` : ""}` }),
        found.expires ? h("div", { class: "muted", style: { fontSize: "12px" }, text: `Код действует до ${fmt.longDate(found.expires)}` }) : null
      );
      installBtn.disabled = false;
    }
    findBtn.addEventListener("click", find);
    input.addEventListener("keydown", (e) => e.key === "Enter" && (found ? installBtn.click() : find()));

    installBtn.addEventListener("click", async () => {
      if (!found) return;
      const code = found.code;
      m.close();
      const progress = progressBox();
      const pm = IB.modal({ title: "Установка сборки по коду", closable: false, content: progress.el });
      const off = IB.on("import", (p) => progress.set(p));
      try {
        const res = await run(() => api.packs.installCode(code));
        if (res && res.build) {
          toast(`Сборка «${res.build.name}» добавлена — осталось нажать «Установить»`, "success");
          await IB.reload.builds();
          IB.actions.select(res.build.id);
          IB.go("builds");
        }
      } finally {
        off();
        pm.close();
      }
    });

    if (prefill) {
      input.value = String(prefill);
      find();
    }
  }

  IB.share = { create: shareModal, install: installByCode };

  // ======================== ссылки igrobar:// ========================

  async function joinServer(serverId) {
    const server = (serverId && S.builds.find((b) => b.kind === "server" && b.id === serverId)) || IB.serverBuild();
    if (!server) {
      toast("Сервер из ссылки не найден", "error");
      return;
    }
    if (S.page !== "home") IB.go("home");
    await IB.actions.select(server.id);
    const status = IB.gameState(server.id).status;
    if (status === "running") return toast("Игра уже запущена", "info");
    if (status !== "idle") return toast("Сборка сейчас устанавливается — дождитесь окончания", "info");
    if (!IB.selectedAccount()) {
      toast("Сначала добавьте аккаунт (можно просто ник) и нажмите ссылку ещё раз", "info");
      IB.modals.accounts();
      return;
    }
    toast(`Захожу на ${server.name}…`, "info");
    if (!IB.buildById(server.id).installed) {
      const ok = await IB.actions.install(server.id);
      if (!ok) return;
      await IB.reload.builds();
    }
    await IB.actions.play(server.id, { connect: true });
  }

  let linkBusy = Promise.resolve();
  function handleLink(link) {
    if (!link) return;
    // по одной: две ссылки подряд не должны запускать игру дважды
    linkBusy = linkBusy
      .then(() => {
        if (link.type === "join") return joinServer(link.server);
        if (link.type === "pack") return installByCode(link.code);
        return null;
      })
      .catch((err) => toast(err && err.message ? err.message : String(err), "error"));
  }

  IB.deeplinks = {
    async start() {
      api.on("deeplink", handleLink);
      try {
        for (const link of await api.deeplink.take()) handleLink(link);
      } catch (err) {
        /* старый main без ссылок */
      }
    },
  };

  // ======================== события сервера и игры ========================

  api.on("game:session", sessionSummary);
  api.on("server:back", ({ name }) => toast(`${name} снова в сети — можно заходить`, "success", 6000));
  api.on("server:restart-soon", ({ name, at }) => {
    const min = Math.max(1, Math.round((at - Date.now()) / 60000));
    toast(`Рестарт ${name} через ${min} мин`, "info", 6000);
  });
})();
