/*
Тесты:
1. Автодополнение колонок таблицы в поле WHERE и вставка по клавише Tab (tableFilterControl.js).
2. Выбор конкретных полей в обычном режиме генерации SQL (без Timeline Slicing) в templateBuilder.js.
*/

import "./setup.js";
import fs from "fs";
import path from "path";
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
  setFilterIsActiveOnly,
  setFactDateSliceColumn,
  setDmReportDateSlice,
  removeTableFromBuilder,
  updateBuilderUI,
  openOrAddTableToBuilder,
  resolveTableInfoFromElement,
  syncTablePageBuilderButton,
  toggleTemplateBuilder,
  initTemplateBuilder,
  generateTemplateSql,
  clearBuilderTables
} from "../src/ui/templateBuilder.js";
import {
  setBuilderUiMode,
  toggleSimpleSettings,
  copyTemplateSql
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
    dataset: {},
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

    // 6. UI-состояние фильтров историчности SCD2 (is_active = true, выбор даты факта DDS, report_date витрины DM)
    window.catalogData = {
      dds: {
        core: {
          trx_fact: {
            columns: [
              { name: "account_id", type: "bigint" },
              { name: "trx_date", type: "date" },
              { name: "trx_ts", type: "timestamp without time zone" }
            ]
          },
          acc_dim: {
            columns: [
              { name: "account_id", type: "bigint" },
              { name: "account_num", type: "text" },
              { name: "is_active", type: "boolean" },
              { name: "is_deleted", type: "boolean" },
              { name: "dwh_start_date", type: "timestamp without time zone" },
              { name: "dwh_end_date", type: "timestamp without time zone" }
            ]
          }
        }
      },
      dm: {
        core: {
          snap_mart: {
            columns: [
              { name: "account_id", type: "bigint" },
              { name: "report_date", type: "date" }
            ],
            sql_script: "SELECT t.account_id FROM dm.ext_dds.trx_fact t JOIN dm.ext_dds.acc_dim a ON a.account_id = t.account_id"
          }
        }
      }
    };

    assert(templateBuilderState.filterIsActiveOnly === false, "filterIsActiveOnly должен быть выключен по умолчанию");
    assert(templateBuilderState.enableDmReportDateSlice === false, "enableDmReportDateSlice должен быть выключен по умолчанию");

    addTableToBuilder({ db: "dds", schema: "core", table: "trx_fact" });
    addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
    generateTemplateSql({ scrollToResult: false });
    assert(!templateBuilderState.generatedSql.includes("is_active = true") &&
      !templateBuilderState.generatedSql.includes("BETWEEN"),
      "По умолчанию в SQL не должно быть is_active = true и BETWEEN");

    setFilterIsActiveOnly(true);
    assert(templateBuilderState.filterIsActiveOnly === true &&
      templateBuilderState.generatedSql.includes("AND ad.is_active = true") &&
      !templateBuilderState.generatedSql.includes("BETWEEN"),
      `При включении is_active = true должен добавляться только фильтр is_active! Получено:\n${templateBuilderState.generatedSql}`);

    setFactDateSliceColumn("dds.core.trx_fact", "trx_date");
    assert(templateBuilderState.filterIsActiveOnly === false &&
      !templateBuilderState.generatedSql.includes("is_active = true") &&
      templateBuilderState.generatedSql.includes("AND tf.trx_date BETWEEN ad.dwh_start_date AND ad.dwh_end_date"),
      `Выбор BETWEEN должен сбрасывать is_active = true и оставлять только BETWEEN! Получено:\n${templateBuilderState.generatedSql}`);

    // Обратное переключение: включение is_active = true должно сбрасывать выбранный BETWEEN
    setFilterIsActiveOnly(true);
    assert(!templateBuilderState.factDateSliceColumns["dds.core.trx_fact"] &&
      templateBuilderState.generatedSql.includes("AND ad.is_active = true") &&
      !templateBuilderState.generatedSql.includes("BETWEEN"),
      `Включение is_active = true должно сбрасывать выбранный BETWEEN! Получено:\n${templateBuilderState.generatedSql}`);

    setFactDateSliceColumn("dds.core.trx_fact", "trx_date");
    removeTableFromBuilder("dds.core.trx_fact");
    assert(!templateBuilderState.factDateSliceColumns["dds.core.trx_fact"],
      "После удаления таблицы-факта выбранная колонка даты должна очищаться");

    clearBuilderTables();
    addTableToBuilder({ db: "dm", schema: "core", table: "snap_mart" });
    addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
    generateTemplateSql({ scrollToResult: false });
    setFilterIsActiveOnly(true);
    setDmReportDateSlice(true);
    assert(templateBuilderState.filterIsActiveOnly === false &&
      !templateBuilderState.generatedSql.includes("is_active = true") &&
      templateBuilderState.generatedSql.includes("dm.ext_dds.acc_dim ad") &&
      templateBuilderState.generatedSql.includes("AND sm.report_date BETWEEN ad.dwh_start_date AND ad.dwh_end_date"),
      `Для витрины DM с report_date включение BETWEEN должно сбрасывать is_active = true и оставлять только BETWEEN! Получено:\n${templateBuilderState.generatedSql}`);

    // 7. Проверка DOM-рендеринга панели #tb-scd-filters-root через mock settingsGrid
    clearBuilderTables();
    const domById = {};
    const mockSettingsGrid = createMiniElement("div");
    mockSettingsGrid.insertBefore = (newNode) => {
      newNode.parentNode = mockSettingsGrid;
      newNode.parentElement = mockSettingsGrid;
      mockSettingsGrid.children.push(newNode);
      if (newNode.id) domById[newNode.id] = newNode;
      return newNode;
    };
    const origAppendChild = mockSettingsGrid.appendChild.bind(mockSettingsGrid);
    mockSettingsGrid.appendChild = (child) => {
      child.parentElement = mockSettingsGrid;
      if (child.id) domById[child.id] = child;
      return origAppendChild(child);
    };
    const mockTimelineGroup = createMiniElement("div");
    mockTimelineGroup.id = "tb-timeline-group";
    mockTimelineGroup.closest = (sel) => (sel === ".tb-settings-grid" ? mockSettingsGrid : null);
    domById["tb-timeline-group"] = mockTimelineGroup;

    const origGetById = document.getElementById;
    const origCreateEl = document.createElement;
    document.getElementById = (id) => domById[id] || null;
    document.createElement = (tag) => createMiniElement(tag);
    const unsubUi = templateBuilderState.subscribe(updateBuilderUI);
    try {
      addTableToBuilder({ db: "dds", schema: "core", table: "trx_fact" });
      addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
      const scdRoot = domById["tb-scd-filters-root"];
      assert(scdRoot && scdRoot.classList.contains("is-open"), "Панель #tb-scd-filters-root должна открываться при наличии DDS-измерений");
      assert(scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        !scdRoot.innerHTML.includes('checked'),
        "Чекбокс is_active = true должен рендериться выключенным по умолчанию");
      assert(scdRoot.innerHTML.includes('id="tb-fact-date-select"') &&
        scdRoot.innerHTML.includes('value="trx_date"') &&
        scdRoot.innerHTML.includes('value="trx_ts"') &&
        !scdRoot.innerHTML.includes('id="tb-dm-report-date-checkbox"'),
        "Для факта DDS должен рендериться select с date/timestamp полями и без чекбокса DM report_date");

      // Проверяем взаимное скрытие в DOM через события change в #tb-scd-filters-root
      // 1) Включаем is_active = true -> блок BETWEEN должен исчезнуть
      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-is-active-checkbox", checked: true } });
      assert(templateBuilderState.filterIsActiveOnly === true &&
        scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        !scdRoot.innerHTML.includes('id="tb-fact-date-select"'),
        "При включении is_active = true блок BETWEEN факта DDS должен скрываться");

      // 2) Снимаем is_active = true -> блок BETWEEN возвращается
      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-is-active-checkbox", checked: false } });
      assert(scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        scdRoot.innerHTML.includes('id="tb-fact-date-select"'),
        "При снятии is_active = true оба блока должны снова отображаться");

      // 3) Выбираем BETWEEN -> блок is_active = true должен исчезнуть и сброситься
      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-fact-date-select", value: "trx_ts", dataset: { fromKey: "dds.core.trx_fact" } } });
      assert(templateBuilderState.filterIsActiveOnly === false &&
        templateBuilderState.factDateSliceColumns["dds.core.trx_fact"] === "trx_ts" &&
        scdRoot.innerHTML.includes('id="tb-fact-date-select"') &&
        !scdRoot.innerHTML.includes('id="tb-is-active-checkbox"'),
        "При выборе BETWEEN чекбокс is_active = true должен пропадать");

      // 4) Сбрасываем BETWEEN -> блок is_active = true возвращается
      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-fact-date-select", value: "", dataset: { fromKey: "dds.core.trx_fact" } } });
      assert(scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        scdRoot.innerHTML.includes('id="tb-fact-date-select"'),
        "При сбросе BETWEEN чекбокс is_active = true должен возвращаться");

      // Проверяем переключение на витрину DM с report_date и взаимное скрытие report_date <-> is_active = true
      clearBuilderTables();
      addTableToBuilder({ db: "dm", schema: "core", table: "snap_mart" });
      addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
      assert(scdRoot.innerHTML.includes('id="tb-dm-report-date-checkbox"') &&
        scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        !scdRoot.innerHTML.includes('id="tb-fact-date-select"'),
        "Для витрины DM с report_date должны рендериться чекбоксы is_active и report_date без select факта DDS");

      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-dm-report-date-checkbox", checked: true } });
      assert(templateBuilderState.enableDmReportDateSlice === true &&
        !scdRoot.innerHTML.includes('id="tb-is-active-checkbox"'),
        "При выборе DM report_date BETWEEN чекбокс is_active = true должен пропадать");

      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-dm-report-date-checkbox", checked: false } });
      scdRoot.dispatchEvent({ type: "change", target: { id: "tb-is-active-checkbox", checked: true } });
      assert(templateBuilderState.filterIsActiveOnly === true &&
        !scdRoot.innerHTML.includes('id="tb-dm-report-date-checkbox"'),
        "При выборе is_active = true чекбокс DM report_date BETWEEN должен пропадать");

      // Проверяем блокировку is_active = true при включённом Timeline Slicing
      clearBuilderTables();
      window.catalogData.dds.core.acc_dim_2 = {
        columns: [
          { name: "account_id", type: "bigint" },
          { name: "is_active", type: "boolean" },
          { name: "is_deleted", type: "boolean" },
          { name: "dwh_start_date", type: "timestamp without time zone" },
          { name: "dwh_end_date", type: "timestamp without time zone" }
        ]
      };
      addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
      addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim_2" });
      templateBuilderState.enableTimelineSlicing = true;
      templateBuilderState.notify();
      assert(scdRoot.innerHTML.includes('id="tb-is-active-checkbox"') &&
        scdRoot.innerHTML.includes("disabled") &&
        scdRoot.innerHTML.includes("is-disabled"),
        "При активном Timeline Slicing чекбокс is_active = true должен блокироваться");
    } finally {
      unsubUi();
      document.getElementById = origGetById;
      document.createElement = origCreateEl;
    }

    clearBuilderTables();

    // 8. Быстрая кнопка на странице таблицы: старт генератора / прикрепление к последней таблице / состояния кнопки
    clearBuilderTables();
    toggleTemplateBuilder(false);
    openOrAddTableToBuilder({ db: "dds", schema: "core", table: "trx_fact" });
    assert(templateBuilderState.isOpen === true &&
      templateBuilderState.selectedTables.length === 1 &&
      templateBuilderState.baseTableKey === "dds.core.trx_fact",
      "Первый вызов openOrAddTableToBuilder должен открыть конструктор и назначить таблицу базовой FROM");

    openOrAddTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
    assert(templateBuilderState.selectedTables.length === 2 &&
      templateBuilderState.userSelectedParents["dds.core.acc_dim"] === "dds.core.trx_fact",
      "Второй вызов openOrAddTableToBuilder должен прикрепить таблицу к первой (последней добавленной)");

    openOrAddTableToBuilder({ db: "dds", schema: "core", table: "acc_dim_2" });
    assert(templateBuilderState.selectedTables.length === 3 &&
      templateBuilderState.userSelectedParents["dds.core.acc_dim_2"] === "dds.core.acc_dim",
      "Третий вызов openOrAddTableToBuilder должен прикрепить таблицу ко второй (последней добавленной) в графе");

    toggleTemplateBuilder(false);
    openOrAddTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
    assert(templateBuilderState.isOpen === true &&
      templateBuilderState.selectedTables.length === 3 &&
      templateBuilderState.userSelectedParents["dds.core.acc_dim"] === "dds.core.trx_fact",
      "Повторный вызов по уже добавленной таблице должен открыть шторку без дублирования и перепривязки");

    // Проверяем resolveTableInfoFromElement и syncTablePageBuilderButton на mock .table-view (слева от .col-filter)
    clearBuilderTables();
    toggleTemplateBuilder(false);
    const mockColFilter = createMiniElement("div");
    mockColFilter.className = "col-filter";
    const mockActionsBox = createMiniElement("div");
    mockActionsBox.className = "table-actions";
    mockActionsBox.children.push(mockColFilter);
    mockColFilter.parentElement = mockActionsBox;
    let insertedBtn = null;
    mockActionsBox.querySelector = (sel) => (sel === ".tb-table-action-btn" ? insertedBtn : null);
    mockActionsBox.insertBefore = (node, ref) => {
      insertedBtn = node;
      node.parentNode = mockActionsBox;
      node.parentElement = mockActionsBox;
      const refIdx = ref ? mockActionsBox.children.indexOf(ref) : -1;
      if (refIdx >= 0) mockActionsBox.children.splice(refIdx, 0, node);
      else mockActionsBox.children.push(node);
      return node;
    };
    const mockTableDiv = createMiniElement("div");
    mockTableDiv.id = "dm-core-snap_mart";
    mockTableDiv.querySelector = (sel) => {
      if (sel === ".pane-cols .col-filter" || sel === ".col-filter") return mockColFilter;
      if (sel === ".pane-cols .table-actions") return mockActionsBox;
      return null;
    };

    const resolvedInfo = resolveTableInfoFromElement(mockTableDiv, window.catalogData);
    assert(resolvedInfo && resolvedInfo.db === "dm" && resolvedInfo.schema === "core" && resolvedInfo.table === "snap_mart",
      "resolveTableInfoFromElement должен корректно извлекать db/schema/table из id");

    const btnEmpty = syncTablePageBuilderButton(mockTableDiv);
    assert(btnEmpty &&
      mockActionsBox.children[0] === btnEmpty &&
      mockActionsBox.children[1] === mockColFilter &&
      btnEmpty.innerHTML.includes("В генератор шаблонов") &&
      !btnEmpty.classList.contains("tb-table-action-btn--append"),
      "При пустом шаблоне кнопка должна вставляться слева от .col-filter и предлагать начать генератор шаблонов");

    addTableToBuilder({ db: "dds", schema: "core", table: "trx_fact" });
    addTableToBuilder({ db: "dds", schema: "core", table: "acc_dim" });
    syncTablePageBuilderButton(mockTableDiv);
    assert(btnEmpty.classList.contains("tb-table-action-btn--append") &&
      btnEmpty.innerHTML.includes("+ В шаблон") &&
      btnEmpty.innerHTML.includes("к acc_dim"),
      "При наличии таблиц в шаблоне кнопка должна показывать прикрепление к последней таблице (acc_dim)");

    btnEmpty.dispatchEvent({ type: "click", preventDefault: () => {}, stopPropagation: () => {} });
    assert(templateBuilderState.isOpen === true &&
      templateBuilderState.selectedTables.length === 3 &&
      templateBuilderState.userSelectedParents["dm.core.snap_mart"] === "dds.core.acc_dim",
      "Клик по кнопке должен открыть конструктор и прикрепить snap_mart к acc_dim");

    syncTablePageBuilderButton(mockTableDiv);
    assert(btnEmpty.classList.contains("tb-table-action-btn--added") &&
      btnEmpty.innerHTML.includes("В шаблоне ✓"),
      "После добавления таблицы кнопка должна перейти в состояние 'В шаблоне ✓'");

    // 9. Скрытие шторки Генератора шаблонов при левом клике по таблице в боковой панели (#sidebar)
    const mockSidebar = createMiniElement("div");
    mockSidebar.id = "sidebar";
    const origGetElByIdSidebar = document.getElementById;
    document.getElementById = (id) => (id === "sidebar" ? mockSidebar : null);
    try {
      initTemplateBuilder();
      toggleTemplateBuilder(true);
      assert(templateBuilderState.isOpen === true && templateBuilderState.selectedTables.length === 3,
        "Шторка должна быть открыта перед кликом по сайдбару");

      // Клик по <summary> папки/схемы не должен закрывать шторку
      const mockSummaryTarget = {
        nodeType: 1,
        closest: () => null
      };
      mockSidebar.dispatchEvent({ type: "click", button: 0, target: mockSummaryTarget });
      assert(templateBuilderState.isOpen === true, "Клик по <summary> в сайдбаре не должен закрывать шторку");

      // Левый клик по ссылке таблицы #tree a[href^='#'] должен скрывать шторку с сохранением черновика
      const mockLinkTarget = {
        nodeType: 1,
        closest: (sel) => (sel.includes("#tree a") ? {
          getAttribute: (a) => (a === "href" ? "#dds-core-acc_dim" : null),
          dataset: {}
        } : null)
      };
      mockSidebar.dispatchEvent({ type: "click", button: 0, target: mockLinkTarget });
      assert(templateBuilderState.isOpen === false && templateBuilderState.selectedTables.length === 3,
        "Левый клик по таблице в #tree должен скрывать шторку и сохранять добавленные таблицы");

      // Левый клик по результату поиска .sidebar-dropdown-item тоже должен скрывать шторку
      toggleTemplateBuilder(true);
      const mockDropdownTarget = {
        nodeType: 1,
        closest: (sel) => (sel.includes(".sidebar-dropdown-item") ? {
          getAttribute: () => null,
          dataset: { href: "#dm-core-snap_mart" }
        } : null)
      };
      mockSidebar.dispatchEvent({ type: "click", button: 0, target: mockDropdownTarget });
      assert(templateBuilderState.isOpen === false && templateBuilderState.selectedTables.length === 3,
        "Левый клик по таблице в .sidebar-dropdown-item должен скрывать шторку");
    } finally {
      document.getElementById = origGetElByIdSidebar;
    }

    clearBuilderTables();
    toggleTemplateBuilder(false);
    delete window.catalogData;

    // 10. Проверка CSS-правил прокрутки списка таблиц в выборе полей (#tb-tl-attr-tables)
    const cssText = fs.readFileSync(path.resolve("static/style.css"), "utf8");
    const attrTablesMatch = cssText.match(/\.tb-tl-attr-tables\s*\{([^}]*)\}/);
    const attrBlockMatch = cssText.match(/\.tb-tl-tbl-block\s*\{([^}]*)\}/);
    assert(attrTablesMatch && /overflow-y\s*:\s*auto/.test(attrTablesMatch[1]),
      "Контейнер .tb-tl-attr-tables должен иметь overflow-y: auto");
    assert(attrBlockMatch && /flex-shrink\s*:\s*0/.test(attrBlockMatch[1]),
      "Блок таблицы .tb-tl-tbl-block должен иметь flex-shrink: 0, чтобы flex-колонка не сжимала строки чипов вместо прокрутки");

    // 11. Проверка режима «Простой | Эксперт», авто-генерации SQL и закреплённого футера «Копировать SQL»
    window.catalogData = {
      dds: {
        core: {
          simple_fact: {
            description: "Фактовая таблица для простого режима",
            columns: [
              { name: "account_id", type: "bigint", description: "Идентификатор счета" },
              { name: "amount_amt", type: "numeric", description: "Сумма" }
            ]
          }
        }
      }
    };

    const makeFooterTestEl = (tag = "div", id = "") => {
      const classes = new Set();
      let rawHtml = "";
      let childList = [];
      const listeners = {};
      const dataset = {};
      const el = {
        tagName: tag.toUpperCase(),
        id,
        dataset,
        style: {},
        children: childList,
        attributes: {},
        scrollIntoViewCalled: false,
        classList: {
          add: (...c) => c.forEach(x => x && classes.add(x)),
          remove: (...c) => c.forEach(x => classes.delete(x)),
          toggle: (c, f) => {
            const on = typeof f === "boolean" ? f : !classes.has(c);
            if (on) classes.add(c); else classes.delete(c);
            return on;
          },
          contains: (c) => classes.has(c)
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        appendChild(ch) { childList.push(ch); return ch; },
        insertBefore(ch, ref) {
          const idx = childList.indexOf(ref);
          if (idx >= 0) childList.splice(idx, 0, ch);
          else childList.push(ch);
          return ch;
        },
        addEventListener(type, fn) {
          listeners[type] = listeners[type] || [];
          listeners[type].push(fn);
        },
        dispatchEvent(evt) {
          for (const fn of (listeners[evt.type] || [])) fn(evt);
        },
        scrollIntoView() { this.scrollIntoViewCalled = true; },
        get innerHTML() { return rawHtml; },
        set innerHTML(val) {
          rawHtml = String(val);
          // Поддержка поиска кнопок режима после рендера toggleEl.innerHTML
          if (rawHtml.includes("data-tb-mode=")) {
            const matches = [...rawHtml.matchAll(/data-tb-mode="([^"]+)"/g)];
            childList = matches.map(m => {
              const btn = makeFooterTestEl("button");
              btn.classList.add("tb-ui-mode-btn");
              btn.dataset.tbMode = m[1];
              btn.setAttribute("data-tb-mode", m[1]);
              return btn;
            });
            this.children = childList;
          }
        },
        querySelector(sel) {
          if (sel === ".tb-drawer-header") return childList.find(c => c.classList.contains("tb-drawer-header")) || null;
          if (sel === ".tb-header-actions") return childList.find(c => c.classList.contains("tb-header-actions")) || null;
          if (sel === ".tb-settings-section") return childList.find(c => c.classList.contains("tb-settings-section")) || null;
          if (sel === ".tb-settings-grid") return childList.find(c => c.classList.contains("tb-settings-grid")) || null;
          return null;
        },
        querySelectorAll(sel) {
          if (sel === ".tb-ui-mode-btn") {
            return childList.filter(c => c.classList.contains("tb-ui-mode-btn"));
          }
          return [];
        },
        closest() { return null; }
      };
      return el;
    };

    const drawerEl = makeFooterTestEl("aside", "template-builder-drawer");
    const headerEl = makeFooterTestEl("div");
    headerEl.classList.add("tb-drawer-header");
    const headerActionsEl = makeFooterTestEl("div");
    headerActionsEl.classList.add("tb-header-actions");
    headerEl.appendChild(headerActionsEl);

    const settingsSectionEl = makeFooterTestEl("div");
    settingsSectionEl.classList.add("tb-settings-section");
    const settingsGridEl = makeFooterTestEl("div");
    settingsGridEl.classList.add("tb-settings-grid");
    settingsSectionEl.appendChild(settingsGridEl);

    const listEl = makeFooterTestEl("div", "tb-tables-list");
    const resultEl = makeFooterTestEl("div", "tb-result-container");
    drawerEl.appendChild(headerEl);
    drawerEl.appendChild(settingsSectionEl);

    const origGetByIdF = document.getElementById;
    const origQuerySelF = document.querySelector;
    const origQueryAllF = document.querySelectorAll;
    const origCreateElF = document.createElement;
    const origClipboard = global.navigator?.clipboard;
    const createdById = {
      "template-builder-drawer": drawerEl,
      "tb-tables-list": listEl,
      "tb-result-container": resultEl
    };
    let copiedSqlText = "";

    document.getElementById = (id) => {
      if (createdById[id]) return createdById[id];
      const allDynamic = [
        ...headerEl.children,
        ...settingsSectionEl.children,
        ...drawerEl.children
      ];
      return allDynamic.find(x => x.id === id) || null;
    };
    document.querySelector = (sel) => {
      if (sel === "#template-builder-drawer .tb-settings-grid") return settingsGridEl;
      return origQuerySelF ? origQuerySelF.call(document, sel) : null;
    };
    document.querySelectorAll = (sel) => (origQueryAllF ? origQueryAllF.call(document, sel) : []);
    document.createElement = (tag) => {
      const node = makeFooterTestEl(tag);
      const origAppend = drawerEl.appendChild.bind(drawerEl);
      void origAppend;
      return node;
    };
    if (!global.navigator) global.navigator = {};
    global.navigator.clipboard = {
      writeText: async (text) => { copiedSqlText = text; }
    };

    try {
      clearBuilderTables();
      setBuilderUiMode("simple");

      assert(templateBuilderState.uiMode === "simple" && templateBuilderState.isSimpleSettingsExpanded === false,
        "По умолчанию активен Простой режим со свёрнутыми дополнительными настройками");
      assert(drawerEl.classList.contains("tb-mode--simple") && settingsSectionEl.classList.contains("tb-settings--empty-hidden"),
        "Пустой конструктор в Простом режиме должен скрывать блок настроек");

      // Добавление 1-й таблицы сразу авто-генерирует SQL и показывает закреплённый футер
      addTableToBuilder({ db: "dds", schema: "core", table: "simple_fact" });
      assert(templateBuilderState.generatedSql.includes("FROM dds.core.simple_fact"),
        "Добавление таблицы должно автоматически формировать SQL-шаблон без ручного клика");

      const footerEl = document.getElementById("tb-drawer-footer");
      assert(footerEl && footerEl.classList.contains("is-visible"),
        "Закреплённый нижний футер #tb-drawer-footer должен становиться видимым при добавлении таблицы");
      assert(footerEl.innerHTML.includes("SQL готов") && footerEl.innerHTML.includes("tb-footer-copy-btn") && footerEl.innerHTML.includes("tb-footer-preview-btn"),
        "Закреплённый футер должен показывать статус готовности, кнопку «Показать код ↓» и «Копировать SQL»");
      assert(settingsSectionEl.classList.contains("tb-settings--collapsed"),
        "Дополнительные настройки в Простом режиме должны быть свёрнуты по умолчанию");

      // Копирование через футер без скролла
      const mockCopyBtn = makeFooterTestEl("button", "tb-footer-copy-btn");
      copyTemplateSql(mockCopyBtn);
      assert(copiedSqlText.includes("FROM dds.core.simple_fact"),
        "Кнопка «Копировать SQL» в футере должна копировать готовый SQL-шаблон");

      // Разворачивание настроек в Простом режиме
      toggleSimpleSettings(true);
      assert(templateBuilderState.isSimpleSettingsExpanded === true && !settingsSectionEl.classList.contains("tb-settings--collapsed"),
        "Клик по «Дополнительные настройки» должен разворачивать секцию настроек");

      // Переключение в режим Эксперт через setBuilderUiMode и очистка
      setBuilderUiMode("expert");
      assert(drawerEl.classList.contains("tb-mode--expert") && !settingsSectionEl.classList.contains("tb-settings--collapsed"),
        "Переключение в режим Эксперт должно сразу разворачивать панель настроек");

      // В режиме выбора конкретных полей без отмеченных колонок SQL мягко очищается и футер подсказывает
      setBuilderUiMode("simple");
      setTimelineAttributeMode("selected");
      assert(templateBuilderState.generatedSql === "",
        "При выборе режима «Только выбранные поля» с 0 колонок SQL должен мягко очищаться");
      assert(footerEl.innerHTML.includes("Отметьте поля для формирования SQL") && footerEl.innerHTML.includes("tb-footer-copy-btn--muted"),
        "Футер должен подсказывать необходимость выбора полей без показа алерта");

      removeTableFromBuilder("dds.core.simple_fact");
      assert(!footerEl.classList.contains("is-visible") && settingsSectionEl.classList.contains("tb-settings--empty-hidden"),
        "После удаления последней таблицы футер должен скрываться");
      assert(templateBuilderState.uiMode === "simple",
        "Выбранный пользователем режим интерфейса должен сохраняться при очистке/удалении таблиц");
    } finally {
      document.getElementById = origGetByIdF;
      document.querySelector = origQuerySelF;
      document.querySelectorAll = origQueryAllF;
      document.createElement = origCreateElF;
      if (origClipboard !== undefined) {
        global.navigator.clipboard = origClipboard;
      }
      clearBuilderTables();
      setBuilderUiMode("simple");
      delete window.catalogData;
    }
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
  console.log("✓ Состояние и действия SCD2-фильтров (is_active = true, дата факта DDS, report_date DM) работают корректно");
  console.log("✓ Кнопка на странице таблицы (слева от поиска колонок: старт генератора / добавление к последней таблице) работает корректно");
  console.log("✓ Левый клик по таблице в сайдбаре сворачивает шторку конструктора с сохранением черновика");
  console.log("✓ CSS-правила прокрутки списка таблиц в выборе полей (.tb-tl-attr-tables / .tb-tl-tbl-block) корректны");
  console.log("✓ Режимы Простой | Эксперт, авто-генерация SQL и закреплённый футер «Копировать SQL» работают корректно");
  console.log("✓ ВСЕ ПРОВЕРКИ АВТОДОПОЛНЕНИЯ И ВЫБОРА ПОЛЕЙ ПРОЙДЕНЫ");
  console.log("======================================================");
}

runTest();
