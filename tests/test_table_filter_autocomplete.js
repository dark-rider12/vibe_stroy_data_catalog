/*
Тесты:
1. Автодополнение колонок таблицы в поле WHERE и вставка по клавише Tab (tableFilterControl.js).
2. Выбор конкретных полей в обычном режиме генерации SQL (без Timeline Slicing) в templateBuilder.js.
*/

import "./setup.js";
import {
  extractSqlTokenAtCursor,
  filterColumnSuggestions,
  applyColumnSuggestion,
  attachTableFilterEvents,
  renderTableFilterRow
} from "../src/ui/tableFilterControl.js";
import {
  templateBuilderState,
  addTableToBuilder,
  setTimelineAttributeMode,
  toggleTimelineColumn,
  selectAllTimelineColumns,
  generateTemplateSql,
  clearBuilderTables
} from "../src/ui/templateBuilder.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

function createClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach(c => set.add(c)),
    remove: (...cls) => cls.forEach(c => set.delete(c)),
    toggle: (c, force) => {
      const next = force !== undefined ? !!force : !set.has(c);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    },
    contains: (c) => set.has(c),
    toArray: () => Array.from(set)
  };
}

function createMiniElement(tagName = "div") {
  const listeners = {};
  const attrs = {};
  const children = [];
  let innerHtml = "";

  const el = {
    tagName: tagName.toUpperCase(),
    className: "",
    classList: createClassList(),
    value: "",
    selectionStart: 0,
    hidden: false,
    children,
    scrollHeight: 120,
    clientHeight: 200,
    parentNode: null,
    style: {},
    set innerHTML(val) {
      innerHtml = String(val || "");
    },
    get innerHTML() {
      return innerHtml;
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return attrs[k] !== undefined ? attrs[k] : null;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    dispatchEvent(evt) {
      (listeners[evt.type] || []).forEach(fn => fn(evt));
    },
    focus() {},
    remove() {},
    blur() {
      el.blurs = (el.blurs || 0) + 1;
    },
    setSelectionRange(start) {
      el.selectionStart = start;
    },
    getBoundingClientRect() {
      return { top: 100, bottom: 130, left: 0, right: 200 };
    },
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    }
  };
  return el;
}

function runTest() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Автодополнение WHERE + Выбор полей в обычном SQL");
  console.log("======================================================");

  const sampleCols = [
    { name: "account_id", type: "bigint", description: "ID счета" },
    { name: "account_property_id", type: "bigint", description: "ID свойства" },
    { name: "status_code", type: "text", description: "Статус" },
    { name: "is_active", type: "boolean", description: "Актуальная запись" },
    { name: "dwh_start_date", type: "timestamp", description: "Дата начала" }
  ];

  // 1. Токен под кареткой: базовый ввод, составное условие, алиас, строковый литерал, число
  const tokBasic = extractSqlTokenAtCursor("acc", 3);
  assert(tokBasic && tokBasic.query === "acc" && tokBasic.replaceStart === 0 && tokBasic.replaceEnd === 3, "Базовый токен 'acc'");

  const condStr = "status_code = 'ACTIVE' AND is_ac";
  const tokAfterAnd = extractSqlTokenAtCursor(condStr, condStr.length);
  assert(tokAfterAnd && tokAfterAnd.query === "is_ac" && tokAfterAnd.qualifier === "", "Токен после AND");

  const tokAlias = extractSqlTokenAtCursor("apd.acc", 7);
  assert(tokAlias && tokAlias.qualifier === "apd" && tokAlias.query === "acc" && tokAlias.replaceStart === 4, "Токен с алиасом apd.");

  const tokAfterDot = extractSqlTokenAtCursor("apd.", 4);
  assert(tokAfterDot && tokAfterDot.qualifier === "apd" && tokAfterDot.query === "", "После точки алиаса открываем все колонки");

  const tokInsideQuote = extractSqlTokenAtCursor("status_code = 'acc", 18);
  assert(tokInsideQuote === null, "Внутри строкового литерала '...' автодополнение должно отключаться");

  const tokNumeric = extractSqlTokenAtCursor("account_id = 123", 16);
  assert(tokNumeric === null, "На числовом литерале автодополнение не должно срабатывать");

  // 2. Ранжирование подсказок: префикс -> _word -> подстрока -> описание
  const accMatches = filterColumnSuggestions(sampleCols, "acc");
  assert(accMatches.length === 2 && accMatches[0].name === "account_id" && accMatches[1].name === "account_property_id",
    `Ожидались account_id, account_property_id, получено: ${JSON.stringify(accMatches.map(c => c.name))}`);

  const wordMatches = filterColumnSuggestions(sampleCols, "active");
  assert(wordMatches.length >= 1 && wordMatches[0].name === "is_active", "Поиск по части слова после _ должен находить is_active");

  // 3. Подстановка выбранной колонки сохраняет окружающий SQL и alias.
  const appliedPrefix = applyColumnSuggestion("status_code = 'ACTIVE' AND is_ac = true", 32, "is_active");
  assert(appliedPrefix.nextValue === "status_code = 'ACTIVE' AND is_active = true",
    `Некорректная подстановка после AND: ${appliedPrefix.nextValue}`);
  assert(appliedPrefix.nextCursorPos === "status_code = 'ACTIVE' AND is_active".length, "Каретка после вставки должна стоять в конце колонки");

  const appliedAlias = applyColumnSuggestion("apd.acc = 1", 7, "account_id");
  assert(appliedAlias.nextValue === "apd.account_id = 1", `Алиас apd. должен сохраняться: ${appliedAlias.nextValue}`);

  // 4. Интеграция DOM в attachTableFilterEvents: input -> ArrowDown -> Tab
  const origCreateElement = document.createElement;
  document.createElement = (tag) => createMiniElement(tag);

  const rowEl = createMiniElement("div");
  const toggleBtn = createMiniElement("button");
  toggleBtn.setAttribute("data-key", "dds.core.account_property_detail");

  const inpEl = createMiniElement("input");
  inpEl.setAttribute("data-key", "dds.core.account_property_detail");
  inpEl.closest = (sel) => (sel === ".tb-filter-row" ? rowEl : null);

  let latestFilterValue = "";
  const containerEl = createMiniElement("div");
  containerEl.querySelectorAll = (sel) => {
    if (sel === ".tb-filter-input") return [inpEl];
    if (sel === 'button[data-action="toggle-filter"]') return [toggleBtn];
    return [];
  };

  try {
    attachTableFilterEvents(containerEl, {
      onChangeFilter: (_key, val) => { latestFilterValue = val; },
      getColumnsForKey: () => sampleCols
    });

    const popup = rowEl.children[0];
    assert(popup && popup.className === "tb-filter-suggest", "Popup .tb-filter-suggest должен создаваться внутри .tb-filter-row");

    // Вводим "acc"
    inpEl.value = "acc";
    inpEl.selectionStart = 3;
    inpEl.dispatchEvent({ type: "input" });
    assert(!popup.hidden && popup.classList.contains("is-open"), "При вводе 'acc' должен открыться список подсказок");
    assert(popup.innerHTML.includes("account_id") && popup.innerHTML.includes("account_property_id") && popup.innerHTML.includes("Tab"),
      "Список должен содержать подходящие колонки и бейдж Tab");

    // ArrowDown -> выбираем второй вариант (account_property_id), затем Tab
    let arrowPrevented = false;
    inpEl.dispatchEvent({
      type: "keydown",
      key: "ArrowDown",
      preventDefault: () => { arrowPrevented = true; },
      stopPropagation: () => {}
    });
    assert(arrowPrevented, "ArrowDown при открытом списке должен перехватываться");

    let tabPrevented = false;
    inpEl.dispatchEvent({
      type: "keydown",
      key: "Tab",
      preventDefault: () => { tabPrevented = true; },
      stopPropagation: () => {}
    });
    assert(tabPrevented, "Tab при открытом списке должен перехватываться и завершать слово");
    assert(inpEl.value === "account_property_id", `Tab должен дописать account_property_id, получено: ${inpEl.value}`);
    assert(latestFilterValue === "account_property_id", "onChangeFilter должен получить дописанное значение");
    assert(popup.hidden, "После Tab выпадающий список должен закрываться");
    assert(rowEl.classList.contains("has-value") && toggleBtn.classList.contains("has-filter"), "Индикаторы активного фильтра должны включаться");

    // Повторный ввод + Escape закрывает только список, не уводя фокус
    inpEl.value = "stat";
    inpEl.selectionStart = 4;
    inpEl.dispatchEvent({ type: "input" });
    assert(!popup.hidden, "Список должен открыться для 'stat'");
    let escStopped = false;
    const blursBefore = inpEl.blurs || 0;
    inpEl.dispatchEvent({
      type: "keydown",
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => { escStopped = true; }
    });
    assert(escStopped && popup.hidden && (inpEl.blurs || 0) === blursBefore,
      "Первый Escape должен закрывать подсказки без blur() поля");
  } finally {
    document.createElement = origCreateElement;
  }

  // renderTableFilterRow проверка HTML с расширенным состоянием
  const rowHtml = renderTableFilterRow({
    key: "dds.core.account_property_detail",
    alias: "apd",
    table: { db: "dds", schema: "core", table: "account_property_detail" },
    state: { userTableFilters: { "dds.core.account_property_detail": "account_id = 1" }, expandedFilterKeys: {} },
    catalogData: { dds: { core: { account_property_detail: { columns: sampleCols } } } },
    compact: true
  });
  assert(rowHtml.includes("tb-filter-row--compact") && rowHtml.includes("has-value"), "renderTableFilterRow должен корректно рендерить активный фильтр");

  // 5. Выбор конкретных полей в обычном SQL в UI-сторе templateBuilder (на таблицах БЕЗ Timeline Slicing)
  const origBody = document.body;
  const origDocCreate = document.createElement;
  const origRaf = global.requestAnimationFrame;
  const origSetTimeout = global.setTimeout;
  document.body = createMiniElement("body");
  document.createElement = (tag) => createMiniElement(tag);
  global.requestAnimationFrame = (cb) => { if (typeof cb === "function") cb(); };
  global.setTimeout = () => 0;
  try {
    clearBuilderTables();
    window.catalogData = {
      ods: {
        core: {
          src_clients: {
            columns: [
              { name: "client_id", type: "bigint" },
              { name: "full_name", type: "text" },
              { name: "is_active", type: "boolean" }
            ]
          },
          src_contacts: {
            columns: [
              { name: "client_id", type: "bigint" },
              { name: "phone", type: "text" },
              { name: "is_active", type: "boolean" }
            ]
          }
        }
      }
    };

    addTableToBuilder({ db: "ods", schema: "core", table: "src_clients" });
    addTableToBuilder({ db: "ods", schema: "core", table: "src_contacts" });
    setTimelineAttributeMode("selected");
    toggleTimelineColumn("ods.core.src_clients", "client_id");
    toggleTimelineColumn("ods.core.src_clients", "full_name");
    selectAllTimelineColumns("ods.core.src_contacts");
    generateTemplateSql({ scrollToResult: false });

    assert(templateBuilderState.enableTimelineSlicing === false, "Для таблиц ODS без dwh_start_date Timeline Slicing должен быть выключен");
    assert(templateBuilderState.timelineAttributeMode === "selected", "Режим 'selected' должен сохраняться в обычном SQL");
    assert(!templateBuilderState.generatedSql.includes(".*"),
      `В обычном режиме с выбранными полями не должно быть alias.*! Получено:\n${templateBuilderState.generatedSql}`);
    assert(templateBuilderState.generatedSql.includes("sc.client_id") &&
        templateBuilderState.generatedSql.includes("sc.full_name") &&
        templateBuilderState.generatedSql.includes("sc2.client_id AS sc2_client_id") &&
        templateBuilderState.generatedSql.includes("sc2.phone") &&
        templateBuilderState.generatedSql.includes("sc2.is_active") &&
        templateBuilderState.generatedSql.includes("ON sc.client_id = sc2.client_id"),
      `Обычный SQL должен включать ключи, бизнес-колонки, технические колонки, JOIN и автоалиасы! Получено:\n${templateBuilderState.generatedSql}`);

    clearBuilderTables();
    delete window.catalogData;
  } finally {
    document.body = origBody;
    document.createElement = origDocCreate;
    global.requestAnimationFrame = origRaf;
    global.setTimeout = origSetTimeout;
  }

  console.log("✓ Извлечение SQL-токена и защита строковых литералов работают корректно");
  console.log("✓ Ранжирование подсказок и сохранение alias. при дописывании работают корректно");
  console.log("✓ Интерактивное автодополнение (input -> ArrowDown -> Tab -> Escape) работает корректно");
  console.log("✓ Выбор конкретных полей в обычном режиме (без Timeline Slicing) генерирует точный SELECT");
  console.log("✓ ВСЕ ПРОВЕРКИ АВТОДОПОЛНЕНИЯ И ВЫБОРА ПОЛЕЙ ПРОЙДЕНЫ");
  console.log("======================================================");
}

runTest();
