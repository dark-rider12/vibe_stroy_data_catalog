/*
Регрессионные тесты Rule 18 (alignStraightTopIncomingEdges) на отсутствие оторванных рёбер:
1. SingleOutTargetFallback (сдвиг цели при заблокированном источнике);
2. Блокировка обоих сдвигов (moved === false);
3. Каскадный flex-сдвиг нижних карточек Layer 0 после выравнивания предыдущей пары;
4. Согласованность порядка портов с buildFinalPorts при наличии vnode-цепочек.
*/

import "./setup.js";
import { sanitizeId } from "../src/utils/helpers.js";
import {
  getLocalRect,
  getPortY,
  alignStraightTopIncomingEdges,
} from "../src/lineage/tableLineageLayout.js";
import {
  buildFinalPorts,
  getEdgeSY,
  getEdgeEY,
  renderEdges,
} from "../src/lineage/tableLineageEdges.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

/**
 * Создаёт мок DOM с реальным поведением flex-direction: column
 * (сдвиг marginTop верхней карточки смещает всех нижестоящих соседей в колонке).
 */
function createFlexFixture(layers, edges, uniqueId) {
  const domElements = {};
  const nodesSet = new Set();
  const rank = {};
  let maxLayer = 0;

  Object.entries(layers).forEach(([liStr, colNodes]) => {
    const li = Number(liStr);
    if (li > maxLayer) maxLayer = li;
    const col = [];
    colNodes.forEach((item, idx) => {
      const id = typeof item === "string" ? item : item.id;
      const isVirtual = id.startsWith("vnode-");
      const h = typeof item === "object" && item.height ? item.height : isVirtual ? 32 : 42;
      const top = typeof item === "object" && item.top !== undefined ? item.top : idx * 77;
      nodesSet.add(id);
      rank[id] = li;

      const el = {
        id: `lnode-${sanitizeId(id)}-${uniqueId}`,
        nodeId: id,
        baseTop: top,
        offsetHeight: h,
        offsetWidth: isVirtual ? 0 : 160,
        offsetLeft: li * 280,
        offsetParent: null,
        style: { marginTop: "0px" },
        parentElement: null,
        dataset: {},
        classList: {
          contains: (cls) => cls === "ln-virtual" && isVirtual,
        },
        get offsetTop() {
          let shift = 0;
          for (let k = 0; k <= idx; k++) {
            shift += parseFloat(col[k].style.marginTop || 0) || 0;
          }
          return this.baseTop + shift;
        },
      };
      domElements[el.id] = el;
      col.push(el);
    });
    const parent = { children: col };
    col.forEach((el) => {
      el.parentElement = parent;
    });
  });

  global.document.getElementById = (id) => domElements[id] || null;

  const outEdgesMap = new Map();
  const inEdgesMap = new Map();
  edges.forEach((e) => {
    if (!outEdgesMap.has(e.source)) outEdgesMap.set(e.source, []);
    outEdgesMap.get(e.source).push(e);
    if (!inEdgesMap.has(e.target)) inEdgesMap.set(e.target, []);
    inEdgesMap.get(e.target).push(e);
  });

  const layerNames = {};
  Object.entries(layers).forEach(([li, colNodes]) => {
    layerNames[li] = colNodes.map((x) => (typeof x === "string" ? x : x.id));
  });

  const canvasMock = { offsetParent: null, offsetLeft: 0, offsetTop: 0 };
  return {
    layerNames,
    maxLayer,
    nodesSet,
    rank,
    inEdgesMap,
    outEdgesMap,
    canvasMock,
  };
}

function verifyAllEdgesAttached(fixture, edges, uniqueId) {
  const { layerNames, maxLayer, nodesSet, rank, inEdgesMap, outEdgesMap, canvasMock } = fixture;

  alignStraightTopIncomingEdges(layerNames, maxLayer, uniqueId, inEdgesMap, outEdgesMap, canvasMock);

  const rects = {};
  nodesSet.forEach((n) => {
    const el = document.getElementById(`lnode-${sanitizeId(n)}-${uniqueId}`);
    if (el) rects[n] = getLocalRect(el, canvasMock);
  });

  const finalPorts = buildFinalPorts(nodesSet, outEdgesMap, inEdgesMap, rects);
  const svgMock = { innerHTML: "", addEventListener: () => {} };
  renderEdges(canvasMock, svgMock, edges, rank, rects, finalPorts);

  const results = [];
  edges.forEach((e) => {
    const p = finalPorts.get(e);
    const sR = rects[e.source];
    const tR = rects[e.target];
    const sIsV = e.source.startsWith("vnode-");
    const tIsV = e.target.startsWith("vnode-");
    const sY = getEdgeSY(e, sR, p.out, sIsV);
    const eY = getEdgeEY(e, tR, p.in, tIsV);
    const actualSY = getPortY(sR, p.out, sIsV);
    const actualEY = getPortY(tR, p.in, tIsV);

    if (!sIsV) {
      assert(
        Math.abs(sY - actualSY) < 0.5,
        `Оторвано начало ребра ${e.source} -> ${e.target}: sY=${sY}, actualPortY=${actualSY}`
      );
      assert(
        sY >= sR.top && sY <= sR.bottom,
        `Начало ребра ${e.source} -> ${e.target} вне границ карточки (${sR.top}..${sR.bottom}): sY=${sY}`
      );
    }
    if (!tIsV) {
      assert(
        Math.abs(eY - actualEY) < 0.5,
        `Оторван конец ребра ${e.source} -> ${e.target}: eY=${eY}, actualPortY=${actualEY}`
      );
      assert(
        eY >= tR.top && eY <= tR.bottom,
        `Конец ребра ${e.source} -> ${e.target} вне границ карточки (${tR.top}..${tR.bottom}): eY=${eY}`
      );
    }
    results.push({ e, sY, eY, actualSY, actualEY, sR, tR });
  });
  return { results, svgHtml: svgMock.innerHTML };
}

function runTests() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Rule 18 (защита от оторванных рёбер)");
  console.log("======================================================");

  // 1. Кейс со скриншота: SingleOutSource заблокирован, сдвинулся SingleOutTargetFallback
  {
    const edges = [
      { source: "ods.core.abs_account", target: "dds.core.account_detail" },
      { source: "ods.core.crm_individual_client", target: "dds.core.individual_client_detail" },
    ];
    const fixture = createFlexFixture(
      {
        0: [
          { id: "ods.core.abs_account", top: 200 },
          { id: "ods.core.crm_individual_client", top: 360 },
        ],
        1: [
          { id: "dds.core.account_detail", top: 100 },
          // Стоит выше источника; источник подняться не может из-за abs_account (зазор 118px -> -160px заблокируется),
          // поэтому fallback двигает individual_client_detail вниз к 360.
          { id: "dds.core.individual_client_detail", top: 250 },
        ],
      },
      edges,
      "t1"
    );
    const { results, svgHtml } = verifyAllEdgesAttached(fixture, edges, "t1");
    const pair = results[1];
    assert(Math.abs(pair.sY - pair.eY) < 0.5, "SingleOutTargetFallback должен выровнять ребро в горизонталь");
    assert(pair.sY > 360, `Ребро должно быть на новой высоте (360+), получено ${pair.sY}`);
    assert(svgHtml.includes(`M 160 ${pair.sY}`), "SVG path должен начинаться от реального правого порта источника");
    console.log("  ✓ 1. SingleOutTargetFallback: ребро выровнено на новой позиции без отрыва");
  }

  // 2. Заблокированные сдвиги (SingleOutSource blocked -> fallback, TargetToSource blocked)
  {
    const edges = [
      { source: "ods.core.blocker_src", target: "dds.core.blocker_tgt" },
      { source: "ods.core.src_b", target: "dds.core.tgt_b" },
    ];
    const fixture = createFlexFixture(
      {
        0: [
          { id: "ods.core.blocker_src", top: 100 },
          { id: "ods.core.src_b", top: 146 }, // зазор до соседа сверху 4px -> вверх нельзя
        ],
        1: [
          { id: "dds.core.blocker_tgt", top: 100 },
          { id: "dds.core.tgt_b", top: 120 },
        ],
      },
      edges,
      "t2"
    );
    verifyAllEdgesAttached(fixture, edges, "t2");

    // Промежуточный источник (fan-out) + цель заблокирована сверху (TargetToSource blocked)
    const edgesBlocked = [
      { source: "ods.core.fan", target: "dds.core.top_t" },
      { source: "ods.core.fan", target: "dds.core.mid_t" },
    ];
    const fixBlocked = createFlexFixture(
      {
        0: [
          { id: "ods.core.fan", top: 50 },
        ],
        1: [
          { id: "dds.core.top_t", top: 150 },
          { id: "dds.core.mid_t", top: 196 }, // зазор до top_t = 4px -> вверх к fan не сдвинется
        ],
      },
      edgesBlocked,
      "t2b"
    );
    verifyAllEdgesAttached(fixBlocked, edgesBlocked, "t2b");
    console.log("  ✓ 2. При заблокированных сдвигах концы рёбер остаются привязаны к портам");
  }

  // 3. Каскадный flex-сдвиг в Layer 0 после обработки нижестоящей пары
  {
    const edges = [
      { source: "ods.core.upper_s", target: "dds.core.lower_t" },
      { source: "ods.core.lower_s", target: "dds.core.upper_t" },
    ];
    const fixture = createFlexFixture(
      {
        0: [
          { id: "ods.core.upper_s", top: 100 }, // будет сдвинут вниз на +180 для lower_t
          { id: "ods.core.lower_s", top: 180 }, // уедет вниз каскадом на +180 -> 360
        ],
        1: [
          { id: "dds.core.upper_t", top: 180 }, // обрабатывается первым: lower_s уже на 180 (|delta| < 0.5)
          { id: "dds.core.lower_t", top: 280 }, // обрабатывается вторым: сдвигает upper_s вниз -> lower_s уезжает!
        ],
      },
      edges,
      "t3"
    );
    const { results } = verifyAllEdgesAttached(fixture, edges, "t3");
    const lowerPair = results[1];
    assert(
      Math.abs(lowerPair.sY - lowerPair.actualSY) < 0.5,
      `После flex-каскада начало ребра должно следовать за карточкой: sY=${lowerPair.sY}, actual=${lowerPair.actualSY}`
    );
    console.log("  ✓ 3. Flex-каскад Layer 0 не отрывает ранее обработанное ребро от карточки");
  }

  // 4. Согласованность сортировки портов при смешанных прямых и vnode-рёбрах
  {
    const edges = [
      { source: "ods.core.real_far_top", target: "vnode-ods.core.real_far_top-dds.core.target-1" },
      { source: "vnode-ods.core.real_far_top-dds.core.target-1", target: "dds.core.target" },
      { source: "ods.core.direct_src", target: "dds.core.target" },
    ];
    const fixture = createFlexFixture(
      {
        0: [
          { id: "ods.core.real_far_top", top: 50 },
          { id: "ods.core.direct_src", top: 180 },
        ],
        1: [
          { id: "vnode-ods.core.real_far_top-dds.core.target-1", top: 260 }, // vnode ниже direct_src, но реальный источник выше!
        ],
        2: [
          { id: "dds.core.target", top: 200 },
        ],
      },
      edges,
      "t4"
    );
    verifyAllEdgesAttached(fixture, edges, "t4");
    console.log("  ✓ 4. Смешанные прямые и vnode-связи сохраняют корректную привязку портов");
  }

  console.log("\n======================================================");
  console.log("✓ ВСЕ ТЕСТЫ RULE 18 ПРОЙДЕНЫ УСПЕШНО!");
  console.log("======================================================");
}

runTests();
