# Fast Lane — тестирование без браузера

> Коротко: правишь код → `npm run test:fast` (секунды) → `npm test` (полный набор, ≤ ~20 с).
> Браузер нужен только для финальной визуальной проверки.

---

## Зачем это

Раньше «кнопка перестала работать» ловилось только глазами в браузере. Теперь есть 4 уровня
проверок, которые работают в Node.js и дают точную диагностику за секунды:

| Уровень | Файл | Что проверяет | Время |
|---|---|---|---|
| **L1 Contract** | `tests/test_wiring_contract.js` | HTML ↔ JS: каждый `onclick` существует в `window.*`, каждый `getElementById` имеет `id`, вкладки/панели на месте, в собранном HTML нет Jinja-мусора | ~0.3 с |
| **L2 UI Smoke** | `tests/test_ui_smoke.js` | Реальные клики в настоящем DOM (jsdom): модалки, вкладки, поиск, фильтры, копирование, навигация по хэшу, режимы скрипта | ~4–5 с |
| **L3 Data Invariants** | `tests/test_data_invariants.js` | Весь каталог: структура метаданных, симметрия lineage, парсинг всех SQL, `deobfuscate(obfuscate(sql)) == sql`, DDL+INSERT, layout эталонных схем (или всех таблиц) | ~2.5 с |
| **L4 Lineage geometry** | `tests/verify_lineages.js` | Математическая геометрия рёбер: микроизломы 2–15 px, отрывы от портов | ~0.4 с |

Плюс существующие прикладные тесты (колонки, propagation, rebuild, генератор шаблонов и т.д.)
запускаются в том же прогоне.

---

## Команды

```bash
npm run test:fast      # L1 + L2, для итераций во время разработки
npm test               # ВСЁ: L1–L4 + все прикладные тесты (перед завершением задачи)
npm run test:wiring    # только L1 (связка кнопок и элементов)
npm run test:ui        # только L2 (поведение UI)
npm run test:data      # только L3 (инварианты на реальном каталоге)
npm run test:lineage   # только геометрия Lineage (4 эталонные схемы)
```

Точечные запуски:

```bash
node tests/run.js --filter=rebuild   # все тесты, в имени которых есть "rebuild"
node tests/run.js --full --verbose   # полный прогон с выводом каждого теста
node tests/.run_test.cjs dm.core.master_wide_join   # геометрия одной таблицы
```

Требования к данным:

* `dist/static/catalog.js` должен существовать. Если тесты пишут, что каталога нет —
  выполните `python generate_catalog.py`.
* L1 дополнительно читает `dist/index.html` — он тоже создаётся при сборке каталога.

---

## Как это работает

### L1 Contract (статика, без DOM)

Сканирует `templates/*.html` и `dist/index.html`:

1. Все inline-обработчики (`onclick`, `oninput`, `onchange`, …) должны ссылаться на функции,
   которые реально прокинуты в `window.*` из `src/index.js`.
   Пропал экспорт — падает тест с именем «мёртвой» кнопки.
2. Все вызовы `switchTab(..., "pane-xxx", ...)` должны иметь панель с этим классом.
3. Каждый `getElementById("x")` / `querySelector("#x")` должен находить `id` в шаблонах
   либо `id`, который JS создаёт сам (динамические id).
4. В `dist/index.html` не должно остаться `{{` / `{%`.

**Если тест упал на незнакомом id:** либо добавьте `id` в HTML, либо, если элемент точно
создаётся динамически, добавьте его в `KNOWN_UNRESOLVED_IDS` в
`tests/test_wiring_contract.js` **с комментарием**.

### L2 UI Smoke (jsdom)

Настоящий DOM в Node (`jsdom`), без Chromium. Тест собирает страницу из ключевых блоков,
импортирует боевые модули и выполняет пользовательские сценарии:

* открыть/закрыть модалку, проверить сохранение введённого текста;
* обезличить SQL → восстановить → сравнить с исходным;
* ввести поиск → проверить ранжирование, пустой результат, Escape, Enter;
* отфильтровать колонки, Ctrl+F, сброс;
* развернуть таблицу по хэшу, показать главную;
* переключить Dev (CTAS) ↔ Test (DDL + INSERT) на реальном SQL из каталога.

### L3 Data Invariants

Гоняет весь каталог (87 таблиц) и все SQL-скрипты (57) через реальные функции:

* нет колонок без имени и дублей;
* каждая ссылка upstream/downstream существует и симметрична;
* `parseSqlToBuilderState` не падает;
* обфускатор обратим: `deobfuscate(obfuscate(sql)) == sql` (с удалением комментариев);
* `transformCtasScript` даёт `CREATE TABLE` + `INSERT INTO`;
* Table Lineage не бросает исключений и не отрывает рёбра от портов.
  Эталонные 4 схемы требуют 0 микроизломов; `--full` проверяет layout всех 87 таблиц
  (микроизломы на неэталонных таблицах не блокируют тест, но считаются).

### L4 Lineage geometry

`tests/verify_lineages.js` — прежний математический раннер. Подробности:
[`LINEAGE_TESTING_GUIDE.md`](LINEAGE_TESTING_GUIDE.md).

---

## Как добавить новый тест

1. Создайте `tests/test_<область>.js`.
2. Используйте общие помощники:

```js
import { assert, assertEqual, assertIncludes } from "./lib/assert.js";
import { createDom, installGlobals, fireClick, fireInput } from "./lib/dom.js";
import { installCatalogGlobals } from "./lib/catalog.js";

const { window, document } = createDom(`<!DOCTYPE html><html><body>
  <button id="demo">Жми</button>
</body></html>`);
installGlobals({ window, document });
installCatalogGlobals(window);

// ВАЖНО: модули, читающие document/window при импорте, грузим ПОСЛЕ installGlobals
const ui = await import("../src/ui/… .js");

const btn = document.getElementById("demo");
fireClick(btn, window);
assert(btn.classList.contains("clicked"), "Кнопка не сработала");
```

3. Запустите `node tests/test_<область>.js` — раннер подхватит файл автоматически в `npm test`.
4. Если тест медленный (> 5 с), добавьте его в `SLOW_TESTS` в `tests/run.js`.
5. Не дублируйте mock DOM — используйте `tests/lib/dom.js` (jsdom).

Правила:

* тест должен падать на реальной поломке, а не на косметике;
* сообщения — с именем таблицы/кнопки/элемента (чтобы сразу было понятно, что чинить);
* никаких `process.exit(0)` в новых тестах — пусть падение будет видно раннеру;
* тесты не должны ходить в сеть и требовать браузер.

---

## Когда всё-таки нужен браузер

Fast Lane не проверяет:

* цвета, шрифты, иконки, отступы (визуальный дизайн);
* реальный pan/zoom и drag&drop мышью;
* поведение при разных разрешениях/DPI.

Для этого — финальная проверка по [`BROWSER_GUIDE.md`](BROWSER_GUIDE.md) через Playwright/subagent.

---

## Типичные проблемы

**`Не найден dist/static/catalog.js`** — соберите каталог: `python generate_catalog.py`.

**`Найдены «мёртвые кнопки»`** — обработчик в шаблоне ссылается на функцию, которой нет в
`window.*`. Добавьте `window.<name> = <name>;` в `src/index.js`.

**`JS ищет элементы, которых нет…`** — добавьте `id` в шаблон или, если он создаётся кодом,
внесите в `KNOWN_UNRESOLVED_IDS` с комментарием.

**Предупреждение `MODULE_TYPELESS_PACKAGE_JSON`** — безобидное: в проекте нет `"type": "module"`,
Node разбирает тесты как ESM автоматически.

**Тест L3 пишет «таблиц с микроизломами: N»** — это информация, не ошибка: так размечен
текущий layout на неэталонных схемах. Блокируют тест только отрывы рёбер и исключения.
