/**
 * Понятные причины вылетов: читает журнал игры после падения и ищет
 * знакомые ошибки. Возвращает список { title, text, fix? } — показывается в
 * «Журнале игры» над логом. fix — что может исправить кнопка «Исправить»:
 *   { action: "ram", ram_mb }   — поменять память сборки;
 *   { action: "modcheck" }      — проверить моды своей сборки и починить;
 *   { action: "modpack" }       — сборка сервера: вернуть модпак сервера;
 *   { action: "accounts" }      — перезайти в аккаунт.
 */

const RULES = [
  {
    test: /java\.lang\.OutOfMemoryError|There is insufficient memory for the Java Runtime|GC overhead limit exceeded/i,
    kind: "ram-up",
    title: "Игре не хватило памяти",
    text: "Увеличьте память для игры в настройках сборки (для модпаков обычно нужно 6–8 ГБ) и закройте лишние программы.",
  },
  {
    test: /Could not reserve enough space for .*object heap|Invalid maximum heap size/i,
    kind: "ram-down",
    title: "Выделено больше памяти, чем доступно",
    text: "Уменьшите память для игры в настройках сборки — столько свободной памяти на компьютере нет.",
  },
  {
    test: /UnsupportedClassVersionError|has been compiled by a more recent version of the Java Runtime/i,
    kind: "mods",
    title: "Мод не подходит к версии Java",
    text: "Какой-то мод собран под более новую Java, чем нужна этой версии Minecraft. Скорее всего, мод не для этой версии игры — удалите или замените его.",
  },
  {
    test: /DuplicateModsFoundException|Found duplicate mods|Duplicate mods found|Mod ID .* is provided by multiple/i,
    kind: "mods",
    title: "Один и тот же мод установлен дважды",
    text: "В папке mods две версии одного мода. Оставьте одну — на вкладке «Моды» выключите или удалите лишнюю.",
  },
  {
    test: /Missing or unsupported mandatory dependencies|requires .* (?:of|version) .*, which is missing|Mod resolution failed|Unmet dependency/i,
    kind: "mods",
    title: "Не хватает мода-зависимости",
    text: "Одному из модов нужен другой мод, которого нет (или он не той версии). На вкладке «Моды» нажмите «Исправить» у мода с пометкой «не хватает зависимостей».",
    extract: /(?:Mod ID: '([\w-]+)'|requires (?:any version of |version [^ ]+ of )?([\w-]+))/gi,
  },
  {
    test: /Incompatible mods found|is incompatible with|breaks .* which is installed/i,
    kind: "mods",
    title: "Моды несовместимы друг с другом",
    text: "Два мода не работают вместе. Удалите один из них — их названия есть в строках журнала с «incompatible».",
  },
  {
    test: /Mixin apply failed|MixinApplyError|InvalidInjectionException|mixin\.transformer\.throwables/i,
    kind: "mods",
    title: "Конфликт модов (Mixin)",
    text: "Какой-то мод не смог встроиться в игру — обычно из-за несовместимости модов или мода не для этой версии. Название мода — в строках журнала с «mixin».",
  },
  {
    test: /Pixel format not accelerated|GLFW error 65542|WGL: The driver does not appear to support OpenGL|No OpenGL context found|OpenGL 3\.2/i,
    title: "Проблема с видеодрайвером",
    text: "Игра не смогла запустить графику. Обновите драйвер видеокарты с сайта NVIDIA, AMD или Intel. На ноутбуке выберите для Java дискретную видеокарту.",
  },
  {
    test: /EXCEPTION_ACCESS_VIOLATION|SIGSEGV|A fatal error has been detected by the Java Runtime/i,
    title: "Игра упала на уровне драйвера или Java",
    text: "Чаще всего это видеодрайвер или мод, работающий с графикой (шейдеры, Sodium/Embeddium). Обновите драйвер видеокарты, попробуйте выключить шейдеры.",
  },
  {
    test: /java\.lang\.ClassNotFoundException|java\.lang\.NoClassDefFoundError|NoSuchMethodError|NoSuchFieldError/i,
    kind: "mods",
    title: "Мод не для этой версии",
    text: "Один из модов собран под другую версию Minecraft или загрузчика. Проверьте последние добавленные моды.",
  },
  {
    test: /Failed to verify username|Invalid session|Not authenticated with Minecraft\.net/i,
    kind: "auth",
    title: "Проблема со входом в аккаунт",
    text: "Сервер не принял вход. Перезайдите в аккаунт в лаунчере (Аккаунты → выйти и войти снова).",
  },
  {
    test: /Address already in use|BindException/i,
    title: "Порт занят",
    text: "Другая программа занимает нужный порт. Перезагрузите компьютер или закройте второй запущенный Minecraft.",
  },
];

const STEP = 512;
const roundDown = (mb) => Math.floor(mb / STEP) * STEP;

/**
 * Что может исправить кнопка. ctx: { build, ramMb, totalMb, modpackManaged }.
 * Для сборки сервера моды не трогаем — их задаёт модпак сервера.
 */
function fixFor(kind, ctx) {
  if (!ctx || !ctx.build) return null;
  const { build, ramMb, totalMb } = ctx;
  if (kind === "ram-up" && ramMb && totalMb) {
    const cap = roundDown(totalMb * 0.7);
    const next = Math.min(cap, Math.max(ramMb + 1024, roundDown(ramMb * 1.5)));
    if (next > ramMb) return { action: "ram", ram_mb: next, label: `Дать игре ${(next / 1024).toFixed(next % 1024 ? 1 : 0)} ГБ` };
    return null;
  }
  if (kind === "ram-down" && ramMb && totalMb) {
    const next = Math.max(2048, Math.min(ramMb - 1024, roundDown(totalMb * 0.5)));
    if (next < ramMb) return { action: "ram", ram_mb: next, label: `Уменьшить до ${(next / 1024).toFixed(next % 1024 ? 1 : 0)} ГБ` };
    return null;
  }
  if (kind === "mods") {
    if (build.loader_type === "vanilla") return null;
    if (ctx.modpackManaged) return null; // моды и так как на сервере — тут кнопка не поможет
    if (ctx.modpackCapable) return { action: "modpack", label: "Вернуть модпак сервера" };
    return { action: "modcheck", label: "Проверить моды" };
  }
  if (kind === "auth") return { action: "accounts", label: "Открыть аккаунты" };
  return null;
}

/** lines — массив строк журнала (string или { text }); ctx — см. fixFor. */
function analyze(lines, exitCode, ctx = null) {
  const text = lines
    .slice(-3000)
    .map((l) => (typeof l === "string" ? l : l.text || ""))
    .join("\n");
  const found = [];
  for (const rule of RULES) {
    if (!rule.test.test(text)) continue;
    let detail = rule.text;
    if (rule.extract) {
      const mods = new Set();
      let m;
      rule.extract.lastIndex = 0;
      while ((m = rule.extract.exec(text)) && mods.size < 6) {
        const id = m[1] || m[2];
        if (id && !/^(minecraft|forge|neoforge|fabric|fabricloader|java)$/i.test(id)) mods.add(id);
      }
      if (mods.size) detail += ` Упомянутые моды: ${[...mods].join(", ")}.`;
    }
    const fix = fixFor(rule.kind, ctx);
    found.push(fix ? { title: rule.title, text: detail, fix } : { title: rule.title, text: detail });
    if (found.length >= 3) break;
  }
  if (!found.length && exitCode && exitCode !== 0) {
    found.push({
      title: "Игра завершилась с ошибкой",
      text: "Точную причину определить не удалось. Нажмите «Скопировать отчёт» и отправьте его в Discord сервера — там помогут.",
    });
  }
  return found;
}

module.exports = { analyze };
