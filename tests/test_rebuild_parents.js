/*
Тест Smart Execution Helper (Gravityflow):
1. Порядок кнопок в нижней консоли: «Выбрать родителей» перед «Выбрать всех потомков».
2. Выбор всех непосредственных родителей через транзитные слои (на примере client_behavior_summary).
3. Корректное расширение в треугольном графе (B -> A -> C и B -> C) без повторного застревания A в activeSources.
4. canStepBackSources возвращает true, если родитель находится только через транзитный слой.
*/

import "./setup.js";
import fs from "fs";
import path from "path";
import vm from "vm";
import {
  getPreviousLayerParentsForNodes,
  canStepBackSources,
  toggleNewDataSource,
  selectPreviousLayerParents,
  getTopologicalRebuildQueue,
  resetRebuildFlow,
} from "../src/lineage/tableLineageRebuild.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

function makeMockClassList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach((x) => set.add(x)),
    remove: (...c) => c.forEach((x) => set.delete(x)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) set.delete(c);
        else set.add(c);
      } else if (force) {
        set.add(c);
      } else {
        set.delete(c);
      }
    },
    contains: (c) => set.has(c),
  };
}

function setupRebuildDom(uniqueId, nodeIds) {
  const dock = {
    className: "ln-rebuild-dock",
    innerHTML: "",
    querySelector: (sel) => {
      if (sel.startsWith("#btn-select-all-") || sel.startsWith("#btn-select-parents-") || sel.startsWith("#btn-reset-") || sel.startsWith("#btn-export-sql-")) {
        return {};
      }
      return null;
    },
    remove: () => {},
  };

  const pane = {
    classList: makeMockClassList(),
    querySelector: (sel) => {
      if (sel === ".ln-rebuild-dock") return dock;
      if (sel === ".lineage-canvas") return canvas;
      return null;
    },
    appendChild: () => {},
  };

  const nodes = nodeIds.map((id) => ({
    dataset: { nodeId: id },
    classList: makeMockClassList(),
    querySelector: () => null,
    appendChild: () => {},
    closest: () => null,
  }));

  const canvas = {
    id: `canvas-${uniqueId}`,
    closest: (sel) => (sel === ".pane-lineage" ? pane : null),
    querySelector: (sel) => {
      if (sel === ".lineage-svg") return null;
      const m = sel.match(/^\.ln-node\[data-node-id="([^"]+)"\]$/);
      if (m) return nodes.find((n) => n.dataset.nodeId === m[1]) || null;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === ".ln-node:not(.ln-virtual)" || sel === ".ln-node") return nodes;
      return [];
    },
  };

  const prevGetById = global.document.getElementById;
  global.document.getElementById = (id) => {
    if (id === `canvas-${uniqueId}`) return canvas;
    return prevGetById ? prevGetById(id) : null;
  };

  return {
    canvas,
    dock,
    restore: () => {
      global.document.getElementById = prevGetById;
    },
  };
}

function runTests() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Smart Execution Helper (Выбор родителей и док)");
  console.log("======================================================");

  // Загружаем реальный catalog.js для проверки client_behavior_summary
  const catalogPath = path.resolve("dist/static/catalog.js");
  const catalogJs = fs.readFileSync(catalogPath, "utf8");
  const sandbox = { window: {}, console };
  vm.createContext(sandbox);
  vm.runInContext(catalogJs, sandbox);

  const prevCatalogData = global.window.catalogData;

  try {
    // 1. Тест на реальном графе dm.core.client_behavior_summary (родитель через транзитный слой)
    global.window.catalogData = sandbox.window.catalogData;
    const realUid = "dm-core-client_behavior_summary";
    const realNodes = [
      "ods.core.crm_client_address",
      "ods.core.crm_client_document",
      "ods.core.abs_transaction",
      "dds.core.account_detail",
      "dds.core.transaction_detail",
      "dds.core.client_account_profile",
      "dm.core.client_behavior_summary",
    ];
    const dom1 = setupRebuildDom(realUid, realNodes);
    try {
      toggleNewDataSource("dm.core.client_behavior_summary", realUid);

      // Проверяем порядок кнопок в нижней консоли
      const parentsBtnIdx = dom1.dock.innerHTML.indexOf("Выбрать родителей");
      const allChildrenBtnIdx = dom1.dock.innerHTML.indexOf("Выбрать всех потомков");
      assert(parentsBtnIdx !== -1 && allChildrenBtnIdx !== -1, "Обе кнопки должны рендериться в доке");
      assert(parentsBtnIdx < allChildrenBtnIdx, "Кнопка «Выбрать родителей» должна идти левее кнопки «Выбрать всех потомков»");

      // Выбираем родителей: должны выбраться ОБА — и соседний client_account_profile, и транзитный transaction_detail
      selectPreviousLayerParents(realUid);
      const queue = getTopologicalRebuildQueue(realUid);
      assert(queue.includes("dds.core.client_account_profile"), "Должен быть выбран родитель из соседнего слоя (client_account_profile)");
      assert(queue.includes("dds.core.transaction_detail"), "Должен быть выбран родитель через транзитный слой (transaction_detail)");
      assert(queue.includes("dm.core.client_behavior_summary"), "Целевая витрина должна оставаться в очереди после родителей");
      assert(
        queue.indexOf("dds.core.transaction_detail") < queue.indexOf("dm.core.client_behavior_summary") &&
        queue.indexOf("dds.core.client_account_profile") < queue.indexOf("dm.core.client_behavior_summary"),
        "Оба родителя должны стоять в очереди строго раньше client_behavior_summary"
      );

      resetRebuildFlow(realUid);
    } finally {
      dom1.restore();
    }
    console.log("  ✓ 1. Кнопки переставлены, для client_behavior_summary выбраны оба родителя (включая транзитный transaction_detail)");

    // 2. Тест треугольного графа (B -> A -> C и B -> C) + единственный родитель через транзитный слой
    global.window.catalogData = {
      ods: {
        core: {
          src_b: { sql_script: "", lineage: { upstream: [], downstream: ["dds.core.mid_a"] } },
        },
      },
      dds: {
        core: {
          mid_a: { sql_script: "SELECT 1;", lineage: { upstream: ["ods.core.src_b"], downstream: ["dds.core.step_c", "dm.core.mart_d"] } },
          step_c: { sql_script: "SELECT 2;", lineage: { upstream: ["dds.core.mid_a"], downstream: ["dm.core.mart_d"] } },
        },
      },
      dm: {
        core: {
          mart_d: { sql_script: "SELECT 3;", lineage: { upstream: ["dds.core.mid_a", "dds.core.step_c"], downstream: [] } },
        },
      },
    };

    const triUid = "dm-core-mart_d";
    const triNodes = ["ods.core.src_b", "dds.core.mid_a", "dds.core.step_c", "dm.core.mart_d"];
    const dom2 = setupRebuildDom(triUid, triNodes);
    try {
      // Проверяем getPreviousLayerParentsForNodes и canStepBackSources
      const parentsOfMart = getPreviousLayerParentsForNodes(dom2.canvas, ["dm.core.mart_d"]);
      assert(parentsOfMart.get("dm.core.mart_d").length === 2, "У mart_d должны возвращаться оба родителя (step_c и транзитный mid_a)");
      assert(
        canStepBackSources(dom2.canvas, { activeSources: new Set(["dm.core.mart_d"]) }),
        "canStepBackSources должен быть true"
      );

      // Шаг 1: стартуем с mart_d -> выбираем родителей -> активны {mid_a, step_c}
      toggleNewDataSource("dm.core.mart_d", triUid);
      selectPreviousLayerParents(triUid);
      let q = getTopologicalRebuildQueue(triUid);
      assert(q.length === 3, `После 1-го шага в очереди должно быть 3 таблицы (mid_a, step_c, mart_d), получено ${q.length}`);

      // Шаг 2: выбираем родителей для {mid_a, step_c} -> mid_a расширяется до ods.core.src_b,
      // а step_c ссылается на mid_a — mid_a не должен повторно застрять в activeSources
      selectPreviousLayerParents(triUid);
      q = getTopologicalRebuildQueue(triUid);
      assert(q.length === 3, `После 2-го шага в очереди остаются 3 скрипт-таблицы, получено ${q.length}`);
      assert(dom2.dock.innerHTML.includes("Источников: <b>1</b>"), "В activeSources должен остаться только 1 корневой ODS-источник src_b");

      resetRebuildFlow(triUid);
    } finally {
      dom2.restore();
    }
    console.log("  ✓ 2. Треугольный и транзитный графы корректно поднимаются к корням без застревания источников");
  } finally {
    global.window.catalogData = prevCatalogData;
  }

  console.log("\n======================================================");
  console.log("✓ ВСЕ ТЕСТЫ SMART REBUILD PARENTS УСПЕШНО ПРОЙДЕНЫ!");
  console.log("======================================================");
}

runTests();
