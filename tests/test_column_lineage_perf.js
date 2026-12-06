/*
Тест защиты от циклов и производительности Column Lineage:
- buildLayersMap на ромбовидных DAG, циклах (A↔B, 3-узловой цикл, self-loop) и длинных цепочках
- traceLineage с циклами и на крупном синтетическом графе
- optimizeCardPositions при циклических связях в highlightedLines
- buildCard с пред-индексацией column_lineage
*/

import "./setup.js";
import { buildLayersMap, traceLineage } from "../src/lineage/columnLineageGraph.js";
import { optimizeCardPositions } from "../src/lineage/columnLineageLayout.js";
import { buildCard } from "../src/lineage/columnLineageCards.js";
import { drawLines } from "../src/lineage/columnLineageEdges.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

function runTests() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Column Lineage (Циклы и производительность)");
  console.log("======================================================");

  // 1. Точность глубин на ромбовидном DAG
  console.log("\n1. Проверка buildLayersMap на ромбовидном DAG:");
  {
    const tables = {
      "ods.core.s": { lineage: { upstream: [], downstream: ["dds.core.a", "dds.core.b", "dm.core.c"] } },
      "dds.core.a": { lineage: { upstream: ["ods.core.s"], downstream: ["dds.core.b"] } },
      "dds.core.b": { lineage: { upstream: ["ods.core.s", "dds.core.a"], downstream: ["dm.core.c"] } },
      "dm.core.c":  { lineage: { upstream: ["ods.core.s", "dds.core.b"], downstream: [] } },
    };
    const getInfo = (id) => tables[id] || null;

    const fromCenterC = buildLayersMap("dm.core.c", getInfo);
    assert(fromCenterC.get("dm.core.c") === 0, "dm.core.c должен быть на слое 0");
    assert(fromCenterC.get("dds.core.b") === -1, "dds.core.b должен быть на слое -1");
    assert(fromCenterC.get("dds.core.a") === -2, "dds.core.a должен быть на слое -2");
    assert(fromCenterC.get("ods.core.s") === -3, "ods.core.s должен быть на слое -3");

    const fromCenterS = buildLayersMap("ods.core.s", getInfo);
    assert(fromCenterS.get("ods.core.s") === 0, "ods.core.s должен быть на слое 0");
    assert(fromCenterS.get("dds.core.a") === 1, "dds.core.a должен быть на слое 1");
    assert(fromCenterS.get("dds.core.b") === 2, "dds.core.b должен быть на слое 2");
    assert(fromCenterS.get("dm.core.c") === 3, "dm.core.c должен быть на слое 3");
    console.log("  ✓ Глубины ромбовидного DAG совпадают (longest-path)");
  }

  // 2. Защита от циклов в buildLayersMap (self-loop, 2-cycle, 3-cycle)
  console.log("\n2. Проверка buildLayersMap при циклах в upstream/downstream:");
  {
    const tables = {
      "dds.core.a": { lineage: { upstream: ["dds.core.a", "dds.core.b", "dds.core.c"], downstream: ["dds.core.b", "dds.core.a"] } },
      "dds.core.b": { lineage: { upstream: ["dds.core.a", "dds.core.c"], downstream: ["dds.core.c", "dds.core.a"] } },
      "dds.core.c": { lineage: { upstream: ["dds.core.b", "ods.core.src"], downstream: ["dds.core.a"] } },
      "ods.core.src": { lineage: { upstream: [], downstream: ["dds.core.c"] } },
    };
    const getInfo = (id) => tables[id] || null;

    const layers = buildLayersMap("dds.core.a", getInfo);
    assert(layers.get("dds.core.a") === 0, "Центральная таблица остаётся на слое 0 даже при цикле");
    assert(layers.has("ods.core.src"), "Источник до цикла достижим");
    assert(layers.has("dds.core.b") && layers.has("dds.core.c"), "Все узлы цикла присутствуют в карте слоёв");
    console.log("  ✓ Циклы (self-loop, 2-цикл, 3-цикл) не вызывают зависания");
  }

  // 3. Производительность на ромбовидной цепи глубиной 40 (раньше 2^40 шагов)
  console.log("\n3. Проверка производительности buildLayersMap на глубоком ромбовидном DAG (40 слоёв):");
  {
    const N = 40;
    const tables = {};
    for (let i = 0; i < N; i++) {
      tables[`dm.core.t_${i}`] = { lineage: { upstream: [], downstream: [] } };
    }
    for (let i = 0; i < N; i++) {
      if (i + 1 < N) {
        tables[`dm.core.t_${i}`].lineage.downstream.push(`dm.core.t_${i + 1}`);
        tables[`dm.core.t_${i + 1}`].lineage.upstream.push(`dm.core.t_${i}`);
      }
      if (i + 2 < N) {
        tables[`dm.core.t_${i}`].lineage.downstream.push(`dm.core.t_${i + 2}`);
        tables[`dm.core.t_${i + 2}`].lineage.upstream.push(`dm.core.t_${i}`);
      }
    }
    const getInfo = (id) => tables[id] || null;

    const t0 = Date.now();
    const layers = buildLayersMap("dm.core.t_20", getInfo);
    const dt = Date.now() - t0;

    assert(layers.get("dm.core.t_0") === -20, "t_0 на слое -20");
    assert(layers.get("dm.core.t_39") === 19, "t_39 на слое 19");
    assert(dt < 100, `buildLayersMap занял ${dt}мс (< 100мс)`);
    console.log(`  ✓ Глубокий ромбовидный DAG (40 слоёв) посчитан за ${dt}мс`);
  }

  // 4. Производительность и корректность traceLineage на крупном графе (120 таблиц × 30 колонок)
  console.log("\n4. Проверка traceLineage на крупном графе (120 таблиц × 30 колонок) и цикле:");
  {
    const tables = {};
    const displayed = new Set();
    const T = 120;
    const C = 30;
    for (let t = 0; t < T; t++) {
      const id = `dm.core.mart_${t}`;
      displayed.add(id);
      const colLineage = {};
      for (let c = 0; c < C; c++) {
        const sources = [];
        if (t > 0) {
          sources.push({ source_table: `dm.core.mart_${t - 1}`, source_column: `col_${c}` });
        }
        if (t > 2) {
          sources.push({ source_table: `dm.core.mart_${t - 2}`, source_column: `col_${c}` });
        }
        colLineage[`col_${c}`] = { expression: `col_${c}`, sources };
      }
      // Добавляем цикл на колонке 0 между mart_5 и mart_10
      if (t === 5) {
        colLineage.col_0.sources.push({ source_table: "dm.core.mart_10", source_column: "col_0" });
      }
      tables[id] = { column_lineage: colLineage };
    }

    const t0 = Date.now();
    const { highlightedCols, highlightedLines } = traceLineage(
      "dm.core.mart_60",
      "COL_0",
      displayed,
      (id) => tables[id] || null,
    );
    const dt = Date.now() - t0;

    assert(highlightedCols.has("dm.core.mart_0.col_0"), "Достигнут исток mart_0.col_0");
    assert(highlightedCols.has("dm.core.mart_119.col_0"), "Достигнут приёмник mart_119.col_0");
    assert(highlightedLines.size > 100, "Найдены линии по всей цепочке");
    assert(dt < 200, `traceLineage занял ${dt}мс (< 200мс)`);
    console.log(`  ✓ Крупный граф с циклом оттрассирован за ${dt}мс (${highlightedCols.size} колонок, ${highlightedLines.size} линий)`);
  }

  // 5. Защита optimizeCardPositions от циклов в highlightedLines
  console.log("\n5. Проверка optimizeCardPositions на циклических связях в highlightedLines:");
  {
    const mockPane = {
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const layersMap = new Map([
      ["dds.core.a", 0],
      ["dds.core.b", 1],
    ]);
    const displayedTables = new Set(["dds.core.a", "dds.core.b"]);
    const highlightedCols = new Set(["dds.core.a.id", "dds.core.b.id"]);
    const highlightedLines = new Set([
      "dds.core.a.id->dds.core.a.id",
      "dds.core.a.id->dds.core.b.id",
      "dds.core.b.id->dds.core.a.id",
    ]);

    optimizeCardPositions({
      pane: mockPane,
      uniqueId: "dds-core-a",
      layersMap,
      displayedTables,
      minDepth: 0,
      maxDepth: 1,
      highlightedLines,
      highlightedCols,
      centerTableId: "dds.core.a",
      columnName: "id",
      getTableInfo: () => ({ columns: [{ name: "id" }], column_lineage: {} }),
    });
    console.log("  ✓ optimizeCardPositions корректно завершается при циклах в highlightedLines");
  }

  // 6. Проверка buildCard (индексация выражений без потери подсказок)
  console.log("\n6. Проверка buildCard с пред-индексацией column_lineage:");
  {
    const html = buildCard(
      "dds.core.test_tbl",
      true,
      "dds-core-test_tbl",
      new Set(["dds.core.test_tbl.account_id"]),
      {},
      {},
      () => ({
        columns: [{ name: "Account_ID" }],
        column_lineage: {
          account_id: { expression: "COALESCE(a.id, '0')", sources: [] },
        },
      }),
    );
    assert(html.includes('title="Expression: COALESCE(a.id, &#39;0&#39;)"') || html.includes('Expression: COALESCE(a.id'), "Tooltip с expression сохранён");
    console.log("  ✓ buildCard корректно подставляет Expression в title");
  }

  // 7. Проверка drawLines с кешем DOMRect и пакетной вставкой через DocumentFragment
  console.log("\n7. Проверка drawLines (рендер прямого и изогнутого ребра):");
  {
    const prevDoc = global.document;
    try {
      const elements = new Map();
      const makeRect = (left, top, width, height) => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
      });
      const makeEl = (id, rect, extra = {}) => {
        const el = {
          id,
          style: {},
          attrs: {},
          children: [],
          offsetWidth: rect.width,
          getBoundingClientRect: () => rect,
          setAttribute: (k, v) => { el.attrs[k] = v; },
          getAttribute: (k) => el.attrs[k] || null,
          closest: () => extra.card || null,
          querySelector: () => extra.firstCol || null,
          appendChild: (node) => {
            if (node && node._isFragment) {
              el.children.push(...node.children);
            } else {
              el.children.push(node);
            }
          },
          ...extra,
        };
        elements.set(id, el);
        return el;
      };

      const uid = "dm-core-test";
      const svgEl = makeEl(`cll-svg-${uid}`, makeRect(0, 0, 800, 400));
      const canvasEl = makeEl(`cll-canvas-${uid}`, makeRect(0, 0, 800, 400));
      const srcCard = makeEl(`cll-card-${uid}-ods.core.src`, makeRect(10, 20, 180, 100));
      const tgtCard = makeEl(`cll-card-${uid}-dm.core.test`, makeRect(300, 20, 180, 120));
      const srcCol = makeEl(`cll-col-${uid}-ods.core.src-id`, makeRect(10, 50, 180, 25), { card: srcCard });
      const tgtCol1 = makeEl(`cll-col-${uid}-dm.core.test-id`, makeRect(300, 50, 180, 25), { card: tgtCard });
      const tgtCol2 = makeEl(`cll-col-${uid}-dm.core.test-id_copy`, makeRect(300, 95, 180, 25), { card: tgtCard });
      srcCard.querySelector = () => srcCol;
      srcCol.setAttribute("data-table-id", "ods.core.src");
      tgtCard.querySelector = () => tgtCol1;
      tgtCol1.setAttribute("data-table-id", "dm.core.test");

      const mockPane = {
        querySelectorAll: () => [
          { style: {}, querySelector: () => srcCard },
          { style: {}, querySelector: () => tgtCard },
        ],
      };

      global.document = {
        ...prevDoc,
        getElementById: (id) => elements.get(id) || null,
        createDocumentFragment: () => {
          const frag = { _isFragment: true, children: [], appendChild: (n) => frag.children.push(n) };
          return frag;
        },
        createElementNS: (_ns, tag) => {
          const node = { tagName: tag, attrs: {}, setAttribute: (k, v) => { node.attrs[k] = v; } };
          return node;
        },
      };

      const tables = {
        "ods.core.src": { column_lineage: {} },
        "dm.core.test": {
          column_lineage: {
            id: { sources: [{ source_table: "ods.core.src", source_column: "id" }] },
            id_copy: { sources: [{ source_table: "ods.core.src", source_column: "id" }] },
          },
        },
      };

      drawLines({
        uniqueId: uid,
        pane: mockPane,
        displayedTables: new Set(["ods.core.src", "dm.core.test"]),
        layersMap: new Map([["ods.core.src", -1], ["dm.core.test", 0]]),
        highlightedLines: new Set(["ods.core.src.id->dm.core.test.id"]),
        getTableInfo: (id) => tables[id] || null,
        drawnPaths: new Set(),
        sourceOffsets: {},
        targetOffsets: {},
      });

      assert(svgEl.children.length === 2, `Ожидалось 2 SVG-пути, получено ${svgEl.children.length}`);
      assert(svgEl.children.every((p) => p.attrs.d && p.attrs.d.startsWith("M ")), "Все SVG-пути имеют корректный атрибут d");
      console.log("  ✓ drawLines корректно формирует пути через DocumentFragment и кеш DOMRect");
    } finally {
      global.document = prevDoc;
    }
  }

  console.log("\n======================================================");
  console.log("✓ ВСЕ ТЕСТЫ COLUMN LINEAGE ПРОЙДЕНЫ УСПЕШНО!");
  console.log("======================================================");
}

runTests();
