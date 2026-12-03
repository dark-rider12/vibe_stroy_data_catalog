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
  setTemplateViewMode,
} from "../src/ui/templateBuilder.js";
import {
  renderGraphView,
  drawGraphEdges,
  getLocalRect,
} from "../src/ui/templateBuilderGraphView.js";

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

  // 1. Проверка режима по умолчанию и порядка кнопок переключателя
  assert(
    templateBuilderState.viewMode === "graph",
    `По умолчанию viewMode должен быть "graph", получено: ${templateBuilderState.viewMode}`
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

  const graphIdx = listContainer.innerHTML.indexOf("Граф связей (схема)");
  const treeIdx = listContainer.innerHTML.indexOf("Древовидный список");
  assert(graphIdx !== -1 && treeIdx !== -1, "Обе кнопки переключения вида должны рендериться");
  assert(graphIdx < treeIdx, "«Граф связей (схема)» должен идти первым перед «Древовидным списком»");
  assert(
    listContainer.innerHTML.includes('value="graph" checked'),
    "По умолчанию радиокнопка «Граф связей (схема)» должна быть checked"
  );

  setTemplateViewMode("tree");
  assert(templateBuilderState.viewMode === "tree", "Переключение в режим tree должно работать");
  setTemplateViewMode("graph");
  assert(templateBuilderState.viewMode === "graph", "Возврат в режим graph должен работать");
  console.log("  ✓ 1. Режим по умолчанию «Граф связей (схема)» и порядок кнопок корректны");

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

  console.log("\n======================================================");
  console.log("✓ ВСЕ ТЕСТЫ GRAPH VIEW УСПЕШНО ПРОЙДЕНЫ!");
  console.log("======================================================");
}

runTests();
