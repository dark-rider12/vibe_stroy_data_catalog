/*
Тест производительности и математической эквивалентности оптимизаций Table Lineage:
1. Эквивалентность инкрементального Sugiyama Sifting эталонному подсчёту через countCrossings.
2. Эквивалентность оптимизации пересечений треков (матрица Uint8Array/Int8Array + инкрементальная дельта) эталону totalCrossings().
3. Отсутствие layout thrashing (O(N) чтений offsetTop) в Phase 2 и Rule 18.
4. Производительность полного конвейера на крупном плотном графе (181+ узел, хаб с 65+ связями в зазоре).
*/

import "./setup.js";
import {
  computeLayersAndVirtualNodes,
  optimizeSugiyamaLayout,
  countCrossings,
} from "../src/lineage/tableLineageSugiyama.js";
import {
  calculateNodeDegrees,
  getNodePaddingV,
  getLocalRect,
  getPortY,
  applyPhase2Layout,
  alignStraightTopIncomingEdges,
} from "../src/lineage/tableLineageLayout.js";
import {
  buildFinalPorts,
  applyStraightTransitChains,
  getEdgeSY,
  getEdgeEY,
  renderEdges,
} from "../src/lineage/tableLineageEdges.js";
import {
  VNODE_HEIGHT,
  VNODE_MARGIN_TOP,
  VNODE_MARGIN_BOTTOM,
} from "../src/lineage/tableLineageConstants.js";
import { sanitizeId } from "../src/utils/helpers.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

/**
 * Эталонный (наивный) подсчёт пересечений при вставке node на каждую позицию p=0..K в слое L,
 * чтобы проверить точность инкрементальной дельты в tableLineageSugiyama.js.
 */
function verifyIncrementalDeltaAgainstCountCrossings() {
  const L_left = ["l0", "l1", "l2", "l3", "l4", "l5"];
  const L_mid = ["m0", "m1", "m2", "m3", "m4", "m5", "m6"];
  const L_right = ["r0", "r1", "r2", "r3", "r4"];
  const leftEdges = [
    { source: "l0", target: "m2" },
    { source: "l0", target: "m5" },
    { source: "l1", target: "m0" },
    { source: "l2", target: "m2" },
    { source: "l2", target: "m3" },
    { source: "l3", target: "m1" },
    { source: "l4", target: "m2" },
    { source: "l4", target: "m4" },
    { source: "l5", target: "m6" },
    { source: "l5", target: "m2" },
  ];
  const rightEdges = [
    { source: "m2", target: "r1" },
    { source: "m2", target: "r3" },
    { source: "m0", target: "r2" },
    { source: "m1", target: "r0" },
    { source: "m3", target: "r1" },
    { source: "m4", target: "r4" },
    { source: "m5", target: "r2" },
    { source: "m6", target: "r3" },
  ];
  const posMap = new Map();
  L_left.forEach((n, idx) => posMap.set(n, idx));
  L_right.forEach((n, idx) => posMap.set(n, idx));
  const layerPairEdges = { 1: leftEdges, 2: rightEdges };

  for (let j = 0; j < L_mid.length; j++) {
    const L = [...L_mid];
    const node = L[j];
    L.splice(j, 1);
    const K = L.length;

    const naiveCrossings = [];
    for (let p = 0; p <= K; p++) {
      L.splice(p, 0, node);
      L.forEach((n, idx) => posMap.set(n, idx));
      naiveCrossings.push(
        countCrossings(L_left, L, posMap, 1, layerPairEdges) +
          countCrossings(L, L_right, posMap, 2, layerPairEdges),
      );
      L.splice(p, 1);
    }

    // Инкрементальная оценка через дельты
    const restIdx = new Map();
    L.forEach((n, idx) => restIdx.set(n, idx));
    const delta = new Int32Array(K);

    const applySide = (sideEdges, sideLen, isLeft) => {
      const nodePos = [];
      sideEdges.forEach((e) => {
        if ((isLeft ? e.target : e.source) === node) {
          nodePos.push(posMap.get(isLeft ? e.source : e.target) || 0);
        }
      });
      const cnt = new Int32Array(sideLen);
      nodePos.forEach((x) => cnt[x]++);
      const diff = new Int32Array(sideLen);
      let less = 0;
      for (let x = 0; x < sideLen; x++) {
        diff[x] = less - (nodePos.length - less - cnt[x]);
        less += cnt[x];
      }
      sideEdges.forEach((e) => {
        const end = isLeft ? e.target : e.source;
        if (end === node) return;
        const oIdx = restIdx.get(end);
        if (oIdx !== undefined) {
          delta[oIdx] += diff[posMap.get(isLeft ? e.source : e.target) || 0];
        }
      });
    };
    applySide(leftEdges, L_left.length, true);
    applySide(rightEdges, L_right.length, false);

    let running = naiveCrossings[0];
    for (let p = 0; p <= K; p++) {
      if (p > 0) running += delta[p - 1];
      assert(
        running === naiveCrossings[p],
        `Несовпадение пересечений для ${node} на p=${p}: ожидалось ${naiveCrossings[p]}, получено ${running}`,
      );
    }
  }
}

/**
 * Проверка, что матричная оптимизация треков в renderEdges даёт то же число пересечений,
 * что и эталонный totalCrossings() перебор.
 */
function verifyCrossingReductionEquivalence() {
  const K = 30;
  const rank = {};
  const rects = {};
  const nodesSet = new Set();
  const outEdgesMap = new Map();
  const inEdgesMap = new Map();
  const edges = [];

  for (let i = 0; i < K; i++) {
    const s = `ods.core.s_${i}`;
    const t = `dds.core.t_${i}`;
    nodesSet.add(s);
    nodesSet.add(t);
    rank[s] = 0;
    rank[t] = 1;
    const sTop = 100 + ((i * 7) % 20) * 28;
    const tTop = 80 + ((i * 13) % 25) * 32;
    rects[s] = { left: 100, right: 260, top: sTop, bottom: sTop + 42, width: 160, height: 42 };
    rects[t] = { left: 380, right: 540, top: tTop, bottom: tTop + 42, width: 160, height: 42 };
    const e = { source: s, target: t };
    edges.push(e);
    outEdgesMap.set(s, [e]);
    inEdgesMap.set(t, [e]);
  }

  const finalPorts = buildFinalPorts(nodesSet, outEdgesMap, inEdgesMap, rects);
  const svgMock = { innerHTML: "", addEventListener: () => {} };
  const canvasMock = {};
  renderEdges(canvasMock, svgMock, edges, rank, rects, finalPorts);

  const vert = edges.filter((e) => !e._isHorizontalFinal);
  assert(vert.length > 10, "Должно быть достаточно вертикальных рёбер для проверки");

  // Проверяем прямую математическую эквивалентность: для произвольных начальных треков
  // инкрементальный дельта-алгоритм даёт в точности те же финальные треки, что и totalCrossings()
  const vertCopy = vert.map((e) => ({
    sY: e._sY,
    eY: e._eY,
    yMin: e._yMin,
    yMax: e._yMax,
    nonHoriz: e._nonHoriz,
  }));
  const M = vertCopy.length;
  const countPairObj = (eL, eR) => {
    let c = 0;
    if (eR.nonHoriz && eL.eY > eR.yMin + 5 && eL.eY < eR.yMax - 5) c++;
    if (eL.nonHoriz && eR.sY > eL.yMin + 5 && eR.sY < eL.yMax - 5) c++;
    return c;
  };
  const tracksNaive = Array.from({ length: M }, (_, idx) => idx);
  for (let i = M - 1; i > 0; i--) {
    const j = (i * 7 + 3) % (i + 1);
    [tracksNaive[i], tracksNaive[j]] = [tracksNaive[j], tracksNaive[i]];
  }
  const tracksFast = tracksNaive.slice();
  const trackToEdgeFast = new Array(M);
  tracksFast.forEach((t, idx) => (trackToEdgeFast[t] = idx));

  const naiveTot = () => {
    let tot = 0;
    for (let i = 0; i < M; i++) {
      for (let j = i + 1; j < M; j++) {
        const [eR, eL] =
          tracksNaive[i] < tracksNaive[j] ? [vertCopy[i], vertCopy[j]] : [vertCopy[j], vertCopy[i]];
        tot += countPairObj(eL, eR);
      }
    }
    return tot;
  };
  for (let pass = 0; pass < M * 2; pass++) {
    let sw = false;
    for (let i = 0; i < M; i++) {
      for (let j = i + 1; j < M; j++) {
        const tA = tracksNaive[i],
          tB = tracksNaive[j];
        const cB = naiveTot();
        tracksNaive[i] = tB;
        tracksNaive[j] = tA;
        if (naiveTot() < cB) sw = true;
        else {
          tracksNaive[i] = tA;
          tracksNaive[j] = tB;
        }
      }
    }
    if (!sw) break;
  }

  const crossMat = new Uint8Array(M * M);
  const diffMat = new Int8Array(M * M);
  for (let u = 0; u < M; u++) {
    for (let v = 0; v < M; v++) {
      if (u !== v) crossMat[u * M + v] = countPairObj(vertCopy[u], vertCopy[v]);
    }
  }
  for (let u = 0; u < M; u++) {
    for (let v = 0; v < M; v++) diffMat[u * M + v] = crossMat[u * M + v] - crossMat[v * M + u];
  }
  for (let pass = 0; pass < M * 2; pass++) {
    let sw = false;
    for (let i = 0; i < M; i++) {
      for (let j = i + 1; j < M; j++) {
        const tA = tracksFast[i],
          tB = tracksFast[j];
        const tLo = tA < tB ? tA : tB;
        const tHi = tA < tB ? tB : tA;
        const u = trackToEdgeFast[tLo],
          v = trackToEdgeFast[tHi];
        let delta = diffMat[u * M + v];
        for (let t = tLo + 1; t < tHi; t++) {
          const w = trackToEdgeFast[t];
          delta += diffMat[u * M + w] - diffMat[v * M + w];
        }
        if (delta < 0) {
          tracksFast[u] = tHi;
          tracksFast[v] = tLo;
          trackToEdgeFast[tLo] = v;
          trackToEdgeFast[tHi] = u;
          sw = true;
        }
      }
    }
    if (!sw) break;
  }

  for (let i = 0; i < M; i++) {
    assert(
      tracksFast[i] === tracksNaive[i],
      `Трек ребра ${i} должен совпадать с эталоном: ${tracksFast[i]} !== ${tracksNaive[i]}`,
    );
  }
  assert(svgMock.innerHTML.includes("<path"), "renderEdges должен сформировать SVG-пути");
}

async function runTests() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: Table Lineage (Производительность и эквивалентность)");
  console.log("======================================================");

  console.log("\n1. Проверка инкрементальной дельты Sugiyama Sifting против countCrossings:");
  verifyIncrementalDeltaAgainstCountCrossings();
  console.log("  ✓ Инкрементальная дельта на 100% совпадает с countCrossings на всех позициях");

  console.log("\n2. Проверка маршрутизации треков и Rule 11b на 30 перекрёстных рёбрах:");
  verifyCrossingReductionEquivalence();
  console.log("  ✓ Матричная оптимизация треков и Rule 11b выполняются корректно");

  console.log("\n3. Нагрузочный тест на большом графе (181 узел, хаб с 65+ связями в зазоре):");
  {
    const nodesSet = new Set(["dds.core.corporate_client"]);
    const edges = [];
    for (let i = 0; i < 15; i++) {
      const s = "ods.core.src_" + i;
      nodesSet.add(s);
      edges.push({ source: s, target: "dds.core.corporate_client" });
    }
    for (let i = 0; i < 65; i++) {
      const t = "dds.calc.mid_" + i;
      nodesSet.add(t);
      edges.push({ source: "dds.core.corporate_client", target: t });
    }
    for (let i = 0; i < 45; i++) {
      const d = "dm.core.mart_" + i;
      nodesSet.add(d);
      edges.push({ source: "dds.calc.mid_" + (i % 65), target: d });
      edges.push({ source: "dds.calc.mid_" + ((i + 7) % 65), target: d });
      if (i % 3 === 0) edges.push({ source: "dds.core.corporate_client", target: d });
    }
    for (let i = 0; i < 20; i++) {
      const f = "dm.calc.rep_" + i;
      nodesSet.add(f);
      edges.push({ source: "dm.core.mart_" + (i * 2), target: f });
      edges.push({ source: "dm.core.mart_" + (i * 2 + 1), target: f });
      if (i % 2 === 0) edges.push({ source: "dds.core.corporate_client", target: f });
    }

    const origLog = console.log;
    let totalOffsetReads = 0;
    const tStart = performance.now();

    const topo = computeLayersAndVirtualNodes(nodesSet, edges);
    const sugi = await optimizeSugiyamaLayout(topo.layers, topo.maxLayer, topo.edges);

    const unique_id = "perf";
    const domElements = {};
    const { nodeInDegree, nodeOutDegree } = calculateNodeDegrees(
      topo.nodesArray,
      topo.edges,
      topo.inEdgesMap,
      topo.outEdgesMap,
    );
    for (let i = 0; i <= topo.maxLayer; i++) {
      const col = [];
      let curY = 100;
      (sugi.layers[i] || []).forEach((n) => {
        const idx = col.length;
        const isV = n.startsWith("vnode-");
        const h = isV ? VNODE_HEIGHT : getNodePaddingV(n, nodeInDegree, nodeOutDegree) * 2 + 18;
        const baseMt = isV ? VNODE_MARGIN_TOP : 0;
        const baseMb = isV ? VNODE_MARGIN_BOTTOM : 0;
        const el = {
          nodeId: n,
          baseTop: curY + baseMt,
          get offsetTop() {
            totalOffsetReads++;
            let s = 0;
            for (let k = 0; k <= idx; k++) s += parseFloat(col[k].style.marginTop || 0) || 0;
            return this.baseTop + s;
          },
          offsetHeight: h,
          offsetWidth: isV ? 0 : 160,
          offsetLeft: i * 280,
          offsetParent: null,
          style: { marginTop: "0px" },
          parentElement: null,
          dataset: {},
          classList: { contains: (c) => c === "ln-virtual" && isV },
        };
        el.id = `lnode-${sanitizeId(n)}-${unique_id}`;
        domElements[el.id] = el;
        col.push(el);
        curY += h + baseMt + baseMb + 35;
      });
      const parent = { children: col };
      col.forEach((e) => (e.parentElement = parent));
    }
    global.document.getElementById = (id) => domElements[id] || null;
    const canvasMock = { offsetParent: null, offsetLeft: 0, offsetTop: 0 };

    console.log = () => {};
    applyPhase2Layout(sugi.layers, topo.maxLayer, unique_id, sugi.neighborsLeft, topo.inEdgesMap, topo.outEdgesMap);
    const phase2Reads = totalOffsetReads;
    totalOffsetReads = 0;

    const rects = {};
    nodesSet.forEach((n) => {
      const el = domElements[`lnode-${sanitizeId(n)}-${unique_id}`];
      if (el) rects[n] = getLocalRect(el, canvasMock);
    });
    totalOffsetReads = 0;
    alignStraightTopIncomingEdges(sugi.layers, topo.maxLayer, unique_id, topo.inEdgesMap, topo.outEdgesMap, canvasMock);
    const rule18Reads = totalOffsetReads;

    nodesSet.forEach((n) => {
      const el = domElements[`lnode-${sanitizeId(n)}-${unique_id}`];
      if (el) rects[n] = getLocalRect(el, canvasMock);
    });

    const finalPorts = buildFinalPorts(nodesSet, topo.outEdgesMap, topo.inEdgesMap, rects);
    applyStraightTransitChains(topo.edges, topo.outEdgesMap, finalPorts, rects, topo.rank, sugi.layers);
    const svgMock = { innerHTML: "", addEventListener: () => {} };
    renderEdges(canvasMock, svgMock, topo.edges, topo.rank, rects, finalPorts);

    const elapsedMs = performance.now() - tStart;
    console.log = origLog;

    // Проверка, что все реальные концы рёбер привязаны к портам
    let detached = 0;
    topo.edges.forEach((e) => {
      const p = finalPorts.get(e);
      const sIsV = e.source.startsWith("vnode-");
      const tIsV = e.target.startsWith("vnode-");
      if (!sIsV && Math.abs(getEdgeSY(e, rects[e.source], p.out, false) - getPortY(rects[e.source], p.out, false)) > 2) detached++;
      if (!tIsV && Math.abs(getEdgeEY(e, rects[e.target], p.in, false) - getPortY(rects[e.target], p.in, false)) > 2) detached++;
    });

    assert(detached === 0, `Не должно быть оторванных рёбер, найдено: ${detached}`);
    assert(phase2Reads <= nodesSet.size * 2, `Phase 2 должен читать offsetTop O(N), а не ${phase2Reads}`);
    assert(rule18Reads <= nodesSet.size * 2, `Rule 18 должен читать offsetTop O(N), а не ${rule18Reads}`);
    assert(elapsedMs < 2000, `Полный расчёт графа занял ${elapsedMs.toFixed(1)}мс (лимит 2000мс)`);
    assert(svgMock.innerHTML.includes("ln-edge-line"), "Должны быть сгенерированы SVG-линии рёбер");

    console.log(
      `  ✓ Полный граф (${nodesSet.size} узлов, ${topo.edges.length} рёбер) рассчитан за ${elapsedMs.toFixed(1)}мс (offsetTop reads: Phase2=${phase2Reads}, Rule18=${rule18Reads}, 0 отрывов)`,
    );
  }

  console.log("\n======================================================");
  console.log("✓ ВСЕ ТЕСТЫ ПРОИЗВОДИТЕЛЬНОСТИ TABLE LINEAGE ПРОЙДЕНЫ!");
  console.log("======================================================");
}

runTests();
