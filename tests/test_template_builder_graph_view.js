/*
Тест доработок Graph View в Генераторе шаблонов:
1. Режим по умолчанию "graph" и порядок кнопок («Граф связей (схема)» -> «Древовидный список»).
2. Расчёт координат и высоты SVG для длинного графа (> 520px) без обрезки нижней связи.
3. Масштабирование (wheel, zoom-in, zoom-out, fit) и панорамирование без конфликта с draggable/контролами.
*/

import "./setup.js";
import fs from "fs";
import path from "path";
import {
  templateBuilderState,
  renderTableList,
  clearBuilderTables,
  renderOutput,
  initTemplateBuilder,
} from "../src/ui/templateBuilder.js";
import {
  renderGraphView,
  drawGraphEdges,
  getLocalRect,
} from "../src/ui/templateBuilderGraphView.js";
import { getJoinStatus } from "../src/utils/sqlJoinInference.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

function makeMockElement({
  id = "",
  offsetLeft = 0,
  offsetTop = 0,
  offsetWidth = 0,
  offsetHeight = 0,
  scrollWidth = 0,
  scrollHeight = 0,
  clientWidth = 0,
  clientHeight = 0,
  offsetParent = null,
} = {}) {
  const listeners = {};
  const classes = new Set();
  const attrs = {};
  return {
    id,
    offsetLeft,
    offsetTop,
    offsetWidth,
    offsetHeight,
    scrollWidth: scrollWidth || offsetWidth,
    scrollHeight: scrollHeight || offsetHeight,
    clientWidth: clientWidth || offsetWidth,
    clientHeight: clientHeight || offsetHeight,
    offsetParent,
    style: {},
    dataset: {},
    innerHTML: "",
    childrenMap: {},
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return attrs[k];
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(type, evt) {
      (listeners[type] || []).forEach((fn) => fn(evt));
    },
    getBoundingClientRect() {
      return {
        left: offsetLeft,
        top: offsetTop,
        width: offsetWidth,
        height: offsetHeight,
        right: offsetLeft + offsetWidth,
        bottom: offsetTop + offsetHeight,
      };
    },
    contains(node) {
      return Boolean(node && (node === this || node._ownerCanvas === this));
    },
    querySelector(sel) {
      return this.childrenMap[sel] || null;
    },
    querySelectorAll(sel) {
      return this.childrenMap[sel] || [];
    },
  };
}

function runTests() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Template Builder Graph View (Zoom & SVG)");
  console.log("======================================================");

  // 1. Проверка отсутствия переключателя вида и прямого рендера Graph View
  assert(
    templateBuilderState.viewMode === undefined,
    `Свойство viewMode должно быть удалено, получено: ${templateBuilderState.viewMode}`
  );

  templateBuilderState.selectedTables = [
    { db: "dds", schema: "core", table: "account_detail", fullId: "dds-core-account_detail" },
    { db: "dds", schema: "core", table: "account_property_detail", fullId: "dds-core-account_property_detail" },
  ];
  templateBuilderState.baseTableKey = "dds.core.account_detail";

  const listContainer = makeMockElement({ id: "tb-tables-list" });
  const viewContentMock = makeMockElement({ id: "tb-view-content" });
  listContainer.childrenMap["#tb-view-content"] = viewContentMock;
  global.requestAnimationFrame = () => {};

  renderTableList(listContainer);

  assert(
    !listContainer.innerHTML.includes("tb-view-mode-bar") && !listContainer.innerHTML.includes("Древовидный список"),
    "Переключатель режима и вкладка «Древовидный список» должны быть полностью удалены"
  );
  assert(
    listContainer.innerHTML.includes('id="tb-view-content"') && viewContentMock.innerHTML.includes("tb-graph-view-container"),
    "renderTableList должен напрямую рендерить Graph View внутри #tb-view-content"
  );
  console.log("  ✓ 1. Переключатель и «Древовидный список» удалены, по умолчанию рендерится Graph View");

  // 2. Проверка отрисовки длинного графа (> 520px) без обрезки нижней стрелки
  const canvasEl = makeMockElement({
    id: "tb-graph-canvas",
    offsetWidth: 900,
    offsetHeight: 960,
    scrollWidth: 900,
    scrollHeight: 960,
  });
  const viewportEl = makeMockElement({
    id: "tb-graph-viewport",
    offsetWidth: 900,
    offsetHeight: 520,
    clientWidth: 900,
    clientHeight: 520,
  });
  const contentEl = makeMockElement({ id: "tb-graph-content" });
  const svgEl = makeMockElement({ id: "tb-graph-svg-canvas" });
  const edgesGroup = makeMockElement({ id: "tb-graph-svg-edges" });

  // Эмулируем вложенную цепочку из 4 таблиц (последняя связь на y = 670..710, ниже старого лимита 520px)
  const branchRoot = makeMockElement({ offsetLeft: 295, offsetTop: 28, offsetParent: canvasEl });
  branchRoot._ownerCanvas = canvasEl;
  const node1 = makeMockElement({
    id: "tb-gnode-dds_core_t1",
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: 310,
    offsetHeight: 110,
    offsetParent: branchRoot,
  });
  const node2 = makeMockElement({
    id: "tb-gnode-dds_core_t2",
    offsetLeft: 0,
    offsetTop: 150,
    offsetWidth: 310,
    offsetHeight: 200,
    offsetParent: branchRoot,
  });
  const node3 = makeMockElement({
    id: "tb-gnode-dds_core_t3",
    offsetLeft: 0,
    offsetTop: 390,
    offsetWidth: 310,
    offsetHeight: 280,
    offsetParent: branchRoot,
  });
  const node4 = makeMockElement({
    id: "tb-gnode-dds_core_t4",
    offsetLeft: 0,
    offsetTop: 710,
    offsetWidth: 310,
    offsetHeight: 200,
    offsetParent: branchRoot,
  });

  const graphContainer = makeMockElement();
  graphContainer.childrenMap["#tb-graph-viewport"] = viewportEl;
  graphContainer.childrenMap["#tb-graph-canvas"] = canvasEl;
  graphContainer.childrenMap["#tb-graph-svg-canvas"] = svgEl;
  graphContainer.childrenMap["#tb-graph-svg-edges"] = edgesGroup;
  canvasEl.childrenMap["#tb-gnode-dds_core_t1"] = node1;
  canvasEl.childrenMap["#tb-gnode-dds_core_t2"] = node2;
  canvasEl.childrenMap["#tb-gnode-dds_core_t3"] = node3;
  canvasEl.childrenMap["#tb-gnode-dds_core_t4"] = node4;

  const deepTree = {
    flatTreeList: [
      { key: "dds.core.t1", isBase: true, parentKey: null },
      { key: "dds.core.t2", isBase: false, parentKey: "dds.core.t1" },
      { key: "dds.core.t3", isBase: false, parentKey: "dds.core.t2" },
      { key: "dds.core.t4", isBase: false, parentKey: "dds.core.t3" },
    ],
  };

  drawGraphEdges(graphContainer, deepTree);

  assert(
    Number(svgEl.getAttribute("height")) === 960,
    `Высота SVG должна соответствовать полному холсту (960px), получено: ${svgEl.getAttribute("height")}`
  );
  const pathMatches = [...edgesGroup.innerHTML.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);
  assert(pathMatches.length === 3, `Ожидалось 3 ребра SVG, получено: ${pathMatches.length}`);
  assert(
    pathMatches[2].startsWith("M 450 698 C") && pathMatches[2].endsWith("450 738"),
    `Нижняя стрелка t3 -> t4 должна строиться на y=698..738 (ниже 520px), получено: ${pathMatches[2]}`
  );

  // Проверим getLocalRect при сдвиге цепочки
  const r4 = getLocalRect(node4, canvasEl);
  assert(r4.left === 295 && r4.top === 738 && r4.bottom === 938, "getLocalRect должен корректно суммировать offsetParent");
  console.log("  ✓ 2. SVG-линии на длинном графе (> 520px) строятся на полную высоту без обрезки");

  // 3. Проверка CSS правил против обрезки SVG
  const css = fs.readFileSync(path.resolve("static/style.css"), "utf8");
  assert(
    css.includes(".tb-graph-svg-canvas") && /\.tb-graph-svg-canvas\s*\{[^}]*overflow:\s*visible;/s.test(css),
    "В static/style.css у .tb-graph-svg-canvas должно быть overflow: visible"
  );
  assert(
    css.includes(".tb-graph-stage") && css.includes(".tb-graph-toolbar"),
    "В static/style.css должны быть стили .tb-graph-stage и .tb-graph-toolbar"
  );
  console.log("  ✓ 3. CSS-правила .tb-graph-stage / .tb-graph-svg-canvas (overflow: visible) на месте");

  // 4. Проверка Pan & Zoom через renderGraphView (кнопки, колесо, панорамирование, игнор draggable/input)
  const winListeners = {};
  const prevWinAdd = global.window.addEventListener;
  const prevWinRem = global.window.removeEventListener;
  global.window.addEventListener = (t, fn) => {
    if (!winListeners[t]) winListeners[t] = [];
    winListeners[t].push(fn);
  };
  global.window.removeEventListener = (t, fn) => {
    if (winListeners[t]) winListeners[t] = winListeners[t].filter((f) => f !== fn);
  };

  const renderTarget = makeMockElement();
  const btnZoomIn = makeMockElement();
  btnZoomIn.dataset = { tool: "zoom-in" };
  const btnZoomOut = makeMockElement();
  btnZoomOut.dataset = { tool: "zoom-out" };
  const btnFit = makeMockElement();
  btnFit.dataset = { tool: "fit" };

  renderTarget.childrenMap["#tb-graph-viewport"] = viewportEl;
  renderTarget.childrenMap["#tb-graph-content"] = contentEl;
  renderTarget.childrenMap["#tb-graph-canvas"] = canvasEl;
  renderTarget.childrenMap["#tb-graph-svg-canvas"] = svgEl;
  renderTarget.childrenMap["#tb-graph-svg-edges"] = edgesGroup;
  renderTarget.childrenMap[".tb-graph-toolbar .ln-tool-btn"] = [btnZoomOut, btnZoomIn, btnFit];
  renderTarget.childrenMap[".tb-graph-parent-select"] = [];
  renderTarget.childrenMap[".tb-graph-source-select"] = [];
  renderTarget.childrenMap['button[data-action="set-base"]'] = [];
  renderTarget.childrenMap['button[data-action="remove-table"]'] = [];
  renderTarget.childrenMap[".tb-btn-insert-bridge"] = [];
  renderTarget.childrenMap[".tb-btn-add-missing:not(.tb-btn-insert-bridge)"] = [];
  renderTarget.childrenMap[".tb-graph-filter-trigger"] = [];
  renderTarget.childrenMap[".tb-filter-input"] = [];
  renderTarget.childrenMap[".tb-filter-clear-btn"] = [];

  const mockTree = {
    root: {
      key: "dds.core.t1",
      isBase: true,
      alias: "t1",
      table: { db: "dds", schema: "core", table: "t1" },
      children: [],
    },
    nodesByKey: new Map([
      ["dds.core.t1", { key: "dds.core.t1", isBase: true, alias: "t1", table: { db: "dds", schema: "core", table: "t1" }, children: [] }],
    ]),
    flatTreeList: [{ key: "dds.core.t1", isBase: true, parentKey: null }],
  };

  const vt = templateBuilderState.graphViewTransform;
  // Подменяем querySelector на момент после innerHTML, перехватывая сеттер через прототип?
  // renderGraphView перезаписывает container.innerHTML; наши childrenMap на renderTarget сохраняются!
  renderGraphView(renderTarget, {
    tree: mockTree,
    state: templateBuilderState,
    viewTransform: vt,
  });

  // Колесо вверх (zoom in)
  let prevented = false;
  viewportEl.dispatchEvent("wheel", {
    deltaY: -100,
    clientX: 450,
    clientY: 260,
    preventDefault: () => { prevented = true; },
  });
  assert(prevented, "wheel по графу должен вызывать preventDefault()");
  assert(Math.abs(vt.scale - 1.1) < 1e-6, `wheel zoom-in должен установить scale=1.1, получено: ${vt.scale}`);
  assert(contentEl.style.transform.includes("scale(1.1)"), "transform должен обновиться на DOM content");

  // Кнопка Fit (должна вписать 900x960 в 900x520)
  btnFit.dispatchEvent("click", {});
  const expectedFitScale = (520 - 40) / 960; // 0.5
  assert(
    Math.abs(vt.scale - expectedFitScale) < 1e-6,
    `fit должен рассчитать scale=${expectedFitScale}, получено: ${vt.scale}`
  );

  // Кнопка Zoom In / Out
  btnZoomIn.dispatchEvent("click", {});
  assert(Math.abs(vt.scale - expectedFitScale * 1.25) < 1e-6, "zoom-in должен умножать масштаб на 1.25");
  btnZoomOut.dispatchEvent("click", {});
  assert(Math.abs(vt.scale - expectedFitScale) < 1e-6, "zoom-out должен умножать масштаб на 0.8");

  // Панорамирование по фону vs игнорирование draggable-шапки
  const prevTx = vt.tx;
  viewportEl.dispatchEvent("mousedown", {
    button: 0,
    clientX: 100,
    clientY: 100,
    target: { closest: (sel) => (sel.includes("[draggable='true']") ? {} : null) },
  });
  (winListeners.mousemove || []).forEach((fn) => fn({ clientX: 160, clientY: 140 }));
  assert(vt.tx === prevTx, "mousedown на draggable-шапке карточки НЕ должен запускать панорамирование");

  viewportEl.dispatchEvent("mousedown", {
    button: 0,
    clientX: 100,
    clientY: 100,
    target: { closest: () => null },
  });
  (winListeners.mousemove || []).forEach((fn) => fn({ clientX: 160, clientY: 140 }));
  assert(vt.tx === prevTx + 60, `Панорамирование по фону должно сдвигать tx на +60, получено: ${vt.tx - prevTx}`);
  (winListeners.mouseup || []).forEach((fn) => fn({}));

  // Сброс трансформации при clearBuilderTables
  clearBuilderTables();
  assert(
    templateBuilderState.graphViewTransform.scale === 1 &&
      templateBuilderState.graphViewTransform.initialized === false,
    "clearBuilderTables должен сбрасывать graphViewTransform"
  );

  global.window.addEventListener = prevWinAdd;
  global.window.removeEventListener = prevWinRem;
  console.log("  ✓ 4. Pan & Zoom (wheel, zoom-in, zoom-out, fit, сброс, защита draggable) работают корректно");

  // 5. Проверка сигнального выделения при отсутствии связи (unresolved / warning / ok)
  assert(getJoinStatus(null, true) === "ok", "Базовая таблица всегда имеет статус ok");
  assert(
    getJoinStatus({ condition: "ad.account_id = cd.account_id", missingTables: [], bridgeSuggestions: [] }, false) === "ok",
    "Валидное условие ON должно иметь статус ok"
  );
  assert(
    getJoinStatus({ condition: "/* TODO: укажите условие соединения с ad */", missingTables: [], bridgeSuggestions: [] }, false) === "unresolved",
    "Условие с TODO без мостов должно иметь статус unresolved"
  );
  assert(
    getJoinStatus({ condition: "/* TODO: укажите условие */", missingTables: [], bridgeSuggestions: [{ bridgeTables: [{ db: "dds", schema: "core", table: "bridge" }] }] }, false) === "warning",
    "Условие с TODO при наличии моста должно иметь статус warning"
  );
  assert(
    getJoinStatus({ condition: "br.id = t.id", missingTables: [{ db: "dds", schema: "core", table: "br" }], bridgeSuggestions: [] }, false) === "warning",
    "Условие с недостающей промежуточной таблицей должно иметь статус warning"
  );

  // Проверим HTML Graph View и Tree Cards для unresolved/warning узлов
  const baseNode = {
    key: "dds.core.ad",
    isBase: true,
    alias: "ad",
    table: { db: "dds", schema: "core", table: "account_detail" },
    joinInfo: null,
    children: [],
  };
  const unresolvedNode = {
    key: "dds.core.rss",
    isBase: false,
    parentKey: "dds.core.ad",
    alias: "rss",
    table: { db: "dds", schema: "core", table: "ref_source_system" },
    joinInfo: {
      joinType: "LEFT JOIN",
      joinedWith: baseNode.table,
      condition: "/* TODO: укажите условие соединения с ad (account_detail) */",
      availableSources: [],
      missingTables: [],
      bridgeSuggestions: [],
    },
    children: [],
  };
  const warningNode = {
    key: "dds.core.br",
    isBase: false,
    parentKey: "dds.core.ad",
    alias: "br",
    table: { db: "dds", schema: "core", table: "bridge_child" },
    joinInfo: {
      joinType: "LEFT JOIN",
      joinedWith: baseNode.table,
      condition: "/* TODO: укажите условие */",
      availableSources: [],
      missingTables: [],
      bridgeSuggestions: [
        { bridgeTables: [{ db: "dds", schema: "core", table: "link_tbl" }], previewChain: "ad → link_tbl → br" },
      ],
    },
    children: [],
  };
  baseNode.children = [unresolvedNode, warningNode];

  const signalTree = {
    root: baseNode,
    nodesByKey: new Map([
      [baseNode.key, baseNode],
      [unresolvedNode.key, unresolvedNode],
      [warningNode.key, warningNode],
    ]),
    flatTreeList: [baseNode, unresolvedNode, warningNode],
  };

  const graphHtmlHolder = makeMockElement();
  renderGraphView(graphHtmlHolder, { tree: signalTree, state: { baseTableKey: baseNode.key } });
  assert(graphHtmlHolder.innerHTML.includes("tb-graph-card--unresolved"), "Graph View должен добавлять tb-graph-card--unresolved");
  assert(graphHtmlHolder.innerHTML.includes("tb-graph-port--error"), "Graph View должен добавлять tb-graph-port--error");
  assert(graphHtmlHolder.innerHTML.includes("tb-graph-condition-pill--error"), "Graph View должен добавлять tb-graph-condition-pill--error");
  assert(graphHtmlHolder.innerHTML.includes("tb-graph-fallback-hint--error"), "Graph View должен показывать сигнальное предупреждение для TODO");
  assert(graphHtmlHolder.innerHTML.includes("tb-graph-card--warning"), "Graph View должен добавлять tb-graph-card--warning для моста");

  // Проверим цвета и пунктир рёбер в drawGraphEdges
  const sigCanvas = makeMockElement({ id: "tb-graph-canvas", offsetWidth: 800, offsetHeight: 400 });
  const sigSvg = makeMockElement({ id: "tb-graph-svg-canvas" });
  const sigEdges = makeMockElement({ id: "tb-graph-svg-edges" });
  const sigContainer = makeMockElement();
  sigContainer.childrenMap["#tb-graph-canvas"] = sigCanvas;
  sigContainer.childrenMap["#tb-graph-svg-canvas"] = sigSvg;
  sigContainer.childrenMap["#tb-graph-svg-edges"] = sigEdges;
  sigCanvas.childrenMap["#tb-gnode-dds_core_ad"] = makeMockElement({ offsetLeft: 200, offsetTop: 20, offsetWidth: 310, offsetHeight: 90, offsetParent: sigCanvas });
  sigCanvas.childrenMap["#tb-gnode-dds_core_rss"] = makeMockElement({ offsetLeft: 50, offsetTop: 180, offsetWidth: 310, offsetHeight: 150, offsetParent: sigCanvas });
  sigCanvas.childrenMap["#tb-gnode-dds_core_br"] = makeMockElement({ offsetLeft: 400, offsetTop: 180, offsetWidth: 310, offsetHeight: 150, offsetParent: sigCanvas });
  drawGraphEdges(sigContainer, signalTree);
  assert(sigEdges.innerHTML.includes('tb-graph-edge-path--unresolved') && sigEdges.innerHTML.includes('stroke="#ef4444"') && sigEdges.innerHTML.includes('stroke-dasharray="6 4"'), "Неразрешённая связь должна рисоваться красной пунктирной стрелкой");
  assert(sigEdges.innerHTML.includes('tb-graph-edge-path--warning') && sigEdges.innerHTML.includes('stroke="#f59e0b"'), "Связь с мостом должна рисоваться янтарной пунктирной стрелкой");

  // Проверим renderOutput с TODO и без TODO
  const outHolder = makeMockElement();
  templateBuilderState.generatedSql = "SELECT *\nFROM dds.core.account_detail ad\nLEFT JOIN dds.core.ref_source_system rss /* TODO: укажите условие */";
  renderOutput(outHolder);
  assert(outHolder.innerHTML.includes("tb-result-warning"), "renderOutput должен выводить баннер tb-result-warning при наличии /* TODO");

  templateBuilderState.generatedSql = "SELECT *\nFROM dds.core.account_detail ad\nLEFT JOIN dds.core.account_rest ar ON ad.account_id = ar.account_id";
  renderOutput(outHolder);
  assert(!outHolder.innerHTML.includes("tb-result-warning"), "renderOutput не должен выводить баннер при валидном SQL без TODO");
  clearBuilderTables();
  console.log("  ✓ 5. Сигнальное выделение unresolved/warning в Graph View, SVG-линиях и блоке SQL работает корректно");

  // 6. Проверка замены выпадающего списка типа JOIN на радиокнопки
  const indexTpl = fs.readFileSync(path.resolve("templates/index.html"), "utf8");
  assert(!indexTpl.includes("tb-join-type-select"), "Выпадающий список tb-join-type-select должен быть удалён из templates/index.html");
  assert(
    indexTpl.includes('id="tb-join-type-group"') &&
      indexTpl.includes('name="tb-join-type"') &&
      indexTpl.includes('value="LEFT JOIN" checked') &&
      indexTpl.includes('value="JOIN"'),
    "В templates/index.html должны быть радиокнопки LEFT JOIN (checked по умолчанию) и JOIN"
  );
  assert(templateBuilderState.defaultJoinType === "LEFT JOIN", "По умолчанию defaultJoinType должен быть LEFT JOIN");

  const radioLeft = makeMockElement({ id: "radio-left" });
  radioLeft.value = "LEFT JOIN";
  radioLeft.checked = true;
  const radioJoin = makeMockElement({ id: "radio-join" });
  radioJoin.value = "JOIN";
  radioJoin.checked = false;

  const prevDocQSA = global.document.querySelectorAll;
  global.document.querySelectorAll = (sel) => (sel === 'input[name="tb-join-type"]' ? [radioLeft, radioJoin] : []);
  try {
    initTemplateBuilder();
    radioLeft.checked = false;
    radioJoin.checked = true;
    radioJoin.dispatchEvent("change", { target: radioJoin });
    assert(templateBuilderState.defaultJoinType === "JOIN", "Переключение радиокнопки должно менять defaultJoinType на JOIN");

    radioJoin.checked = false;
    radioLeft.checked = true;
    radioLeft.dispatchEvent("change", { target: radioLeft });
    assert(templateBuilderState.defaultJoinType === "LEFT JOIN", "Обратное переключение должно возвращать defaultJoinType в LEFT JOIN");
  } finally {
    global.document.querySelectorAll = prevDocQSA;
  }
  console.log("  ✓ 6. Радиокнопки типа соединения по умолчанию (LEFT JOIN / JOIN) работают корректно");

  console.log("\n======================================================");
  // 7. Проверка упрощённого режима (uiMode: "simple") vs Эксперт и обновлённой HTML-разметки шторки
  const templateHtml = fs.readFileSync(path.resolve("templates/index.html"), "utf8");
  assert(templateHtml.includes('id="tb-ui-mode-toggle"') && templateHtml.includes('data-tb-mode="simple"') && templateHtml.includes('data-tb-mode="expert"'),
    "templates/index.html должен содержать переключатель режимов Простой | Эксперт");
  assert(templateHtml.includes('id="tb-settings-collapse-btn"'),
    "templates/index.html должен содержать кнопку сворачивания дополнительных настроек");
  assert(templateHtml.includes('id="tb-drawer-footer"'),
    "templates/index.html должен содержать закреплённый нижний футер шторки");

  const simpleCatalogData = {
    dds: {
      core: {
        trx_fact: { description: "Факт транзакций клиента за день", columns: [{ name: "account_id", type: "bigint" }] },
        acc_dim: { description: "Справочник банковских счетов", columns: [{ name: "account_id", type: "bigint" }] },
        unknown_tbl: { description: "Справочник без явных связей", columns: [{ name: "code_id", type: "text" }] },
        bridge_target: { description: "Связана через мост", columns: [{ name: "client_id", type: "bigint" }] }
      }
    }
  };
  const simpleRoot = {
    key: "dds.core.trx_fact",
    table: { db: "dds", schema: "core", table: "trx_fact" },
    alias: "tf",
    isBase: true,
    parentKey: null,
    joinInfo: null,
    children: [
      {
        key: "dds.core.acc_dim",
        table: { db: "dds", schema: "core", table: "acc_dim" },
        alias: "ad",
        isBase: false,
        parentKey: "dds.core.trx_fact",
        children: [],
        joinInfo: {
          joinedWith: { db: "dds", schema: "core", table: "trx_fact" },
          joinType: "LEFT JOIN",
          condition: "tf.account_id = ad.account_id",
          availableSources: [{ id: "m1", condition: "tf.account_id = ad.account_id", label: "✓ чистый ключ" }],
          missingTables: [],
          bridgeSuggestions: []
        }
      },
      {
        key: "dds.core.unknown_tbl",
        table: { db: "dds", schema: "core", table: "unknown_tbl" },
        alias: "ut",
        isBase: false,
        parentKey: "dds.core.trx_fact",
        children: [],
        joinInfo: {
          joinedWith: { db: "dds", schema: "core", table: "trx_fact" },
          joinType: "LEFT JOIN",
          condition: "/* TODO: укажите условие */",
          availableSources: [],
          missingTables: [],
          bridgeSuggestions: []
        }
      },
      {
        key: "dds.core.bridge_target",
        table: { db: "dds", schema: "core", table: "bridge_target" },
        alias: "bt",
        isBase: false,
        parentKey: "dds.core.trx_fact",
        children: [],
        joinInfo: {
          joinedWith: { db: "dds", schema: "core", table: "trx_fact" },
          joinType: "LEFT JOIN",
          condition: "/* TODO: через мост */",
          bridgeSuggestions: [{
            bridgeTables: [{ db: "dds", schema: "core", table: "acc_client_bridge" }],
            sourceMart: "dm.core.bridge_mart",
            previewChain: "trx_fact → acc_client_bridge → bridge_target"
          }],
          missingTables: [],
          availableSources: []
        }
      }
    ]
  };
  const simpleTree = {
    root: simpleRoot,
    nodesByKey: new Map([
      ["dds.core.trx_fact", simpleRoot],
      ["dds.core.acc_dim", simpleRoot.children[0]],
      ["dds.core.unknown_tbl", simpleRoot.children[1]],
      ["dds.core.bridge_target", simpleRoot.children[2]]
    ])
  };
  const simplePlan = {
    allTables: [
      simpleRoot.table,
      simpleRoot.children[0].table,
      simpleRoot.children[1].table,
      simpleRoot.children[2].table
    ],
    joinPlan: []
  };

  let switchedToExpert = false;
  const simpleGraphHolder = makeMockElement();
  const expertBtnMock = makeMockElement({ id: "switch-to-expert-btn" });
  simpleGraphHolder.childrenMap['button[data-action="switch-to-expert"]'] = [expertBtnMock];
  renderGraphView(simpleGraphHolder, {
    tables: simplePlan.allTables,
    plan: simplePlan,
    tree: simpleTree,
    catalogData: simpleCatalogData,
    state: {
      uiMode: "simple",
      baseTableKey: "dds.core.trx_fact",
      userTableFilters: { "dds.core.acc_dim": "ad.is_active = true" }
    },
    viewTransform: { scale: 1, tx: 0, ty: 0, initialized: true },
    onSwitchToExpert: () => { switchedToExpert = true; }
  });

  assert(simpleGraphHolder.innerHTML.includes("tb-graph-card--simple"),
    "Простой режим должен рендерить компактные карточки tb-graph-card--simple");
  assert(simpleGraphHolder.innerHTML.includes("tb-simple-base-badge") && simpleGraphHolder.innerHTML.includes("Основная"),
    "Базовая карточка в простом режиме должна показывать бейдж «Основная»");
  assert(simpleGraphHolder.innerHTML.includes("tb-graph-desc") && simpleGraphHolder.innerHTML.includes("Факт транзакций клиента за день"),
    "Карточка в простом режиме должна показывать описание таблицы из catalogData");
  assert(simpleGraphHolder.innerHTML.includes("tb-simple-join-ok") && simpleGraphHolder.innerHTML.includes("Связана с"),
    "Успешно связанная таблица в простом режиме должна показывать понятную подпись связи");
  assert(!simpleGraphHolder.innerHTML.includes("tb-graph-parent-select") && !simpleGraphHolder.innerHTML.includes("tb-graph-source-select"),
    "В простом режиме сложные селекторы родителя и источника связи должны быть скрыты");
  assert(simpleGraphHolder.innerHTML.includes("tb-simple-filter-pill") && simpleGraphHolder.innerHTML.includes("ad.is_active = true"),
    "В простом режиме уже заданный фильтр должен отображаться компактной плашкой");
  assert(simpleGraphHolder.innerHTML.includes("tb-btn-insert-bridge"),
    "В простом режиме кнопка добавления промежуточной таблицы-моста должна оставаться доступной");
  assert(simpleGraphHolder.innerHTML.includes('data-action="switch-to-expert"'),
    "Для несвязанной таблицы в простом режиме должна отображаться кнопка перехода в режим Эксперт");

  expertBtnMock.dispatchEvent("click", {});
  assert(switchedToExpert === true,
    "Клик по «Настроить связь вручную (Эксперт)» должен вызывать callback onSwitchToExpert");

  const expertGraphHolder = makeMockElement();
  renderGraphView(expertGraphHolder, {
    tables: simplePlan.allTables,
    plan: simplePlan,
    tree: simpleTree,
    catalogData: simpleCatalogData,
    state: { uiMode: "expert", baseTableKey: "dds.core.trx_fact" },
    viewTransform: { scale: 1, tx: 0, ty: 0, initialized: true }
  });
  assert(!expertGraphHolder.innerHTML.includes("tb-graph-card--simple") && expertGraphHolder.innerHTML.includes("tb-graph-condition-pill"),
    "В режиме Эксперт должны рендериться полные карточки с условиями JOIN и селекторами");

  console.log("✓ ВСЕ ТЕСТЫ GRAPH VIEW УСПЕШНО ПРОЙДЕНЫ!");
  console.log("======================================================");
}

runTests();
