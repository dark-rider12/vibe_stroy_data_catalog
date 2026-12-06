/* 
MODULE: src/lineage/tableLineageLayout.js
ROLE: Вычисление размеров узлов, вертикальное позиционирование (Phase 2), коллизии, isolated pairs, Rule 18 и расширение зазоров.
*/

import { sanitizeId } from "../utils/helpers.js";
import {
  BUNDLE_SPACING,
  MIN_GAP,
  MIN_GAP_23,
  MIN_GAP_VV,
  MIN_GAP_RV,
  MIN_GAP_VNODE_SHIFT,
  MIN_GAP_SOURCE,
  MAX_SOURCE_DOWN_SHIFT,
  VNODE_ALIGN_OFFSET,
  OVERFLOW_SHIFT_THRESHOLD,
  OVERFLOW_MARGIN_THRESHOLD,
  BEND_TOLERANCE,
  MAX_ALIGN_OFFSET,
  CHANNEL_PADDING,
  TRACK_STEP,
} from "./tableLineageConstants.js";
import { logShift } from "./tableLineageDebug.js";

/**
 * Разворачивает цепочку виртуальных узлов (vnode-*) до реального узла-конца.
 */
function resolveRealEndpoint(node, direction, inEdgesMap, outEdgesMap) {
  let cur = node;
  let safety = 0;
  while (cur && cur.startsWith("vnode-") && safety++ < 50) {
    const e = ((direction === "up" ? inEdgesMap : outEdgesMap).get(cur) || [])[0];
    if (!e) break;
    cur = direction === "up" ? e.source : e.target;
  }
  return cur || node;
}

/**
 * Подсчитывает реальные степени узлов (прослеживая цепочки vnode до реальных узлов)
 */
export function calculateNodeDegrees(nodesArray, edges, inEdgesMap, outEdgesMap) {
  const nodeInDegree = new Map();
  const nodeOutDegree = new Map();
  nodesArray.forEach((n) => {
    nodeInDegree.set(n, 0);
    nodeOutDegree.set(n, 0);
  });

  const realEdgePairs = new Set();
  edges.forEach((e) => {
    const src = e.source.startsWith("vnode-")
      ? resolveRealEndpoint(e.source, "up", inEdgesMap, outEdgesMap)
      : e.source;
    const tgt = e.target.startsWith("vnode-")
      ? resolveRealEndpoint(e.target, "down", inEdgesMap, outEdgesMap)
      : e.target;
    if (src.startsWith("vnode-") || tgt.startsWith("vnode-")) return;
    if (src === tgt) return;
    const key = `${src}|${tgt}`;
    if (realEdgePairs.has(key)) return;
    realEdgePairs.add(key);
    nodeOutDegree.set(src, (nodeOutDegree.get(src) || 0) + 1);
    nodeInDegree.set(tgt, (nodeInDegree.get(tgt) || 0) + 1);
  });

  return { nodeInDegree, nodeOutDegree };
}

export function getNodePaddingV(n, nodeInDegree, nodeOutDegree) {
  const dominantSide = Math.max(nodeInDegree.get(n) || 0, nodeOutDegree.get(n) || 0);
  if (dominantSide <= 4) return 12;
  const height = dominantSide * BUNDLE_SPACING + 2 * (BUNDLE_SPACING / 2);
  return Math.max(12, Math.round((height - 14) / 2));
}

export function getLocalRect(el, canvas) {
  let x = el.offsetLeft,
    y = el.offsetTop,
    p = el.offsetParent;
  while (p && p !== canvas) {
    x += p.offsetLeft;
    y += p.offsetTop;
    p = p.offsetParent;
  }
  return {
    left: x,
    top: y,
    width: el.offsetWidth,
    height: el.offsetHeight,
    right: x + el.offsetWidth,
    bottom: y + el.offsetHeight,
  };
}

export function getPortY(r, port, isVirtualNode) {
  if (isVirtualNode) return r.top + r.height / 2;
  const dominantCount = port ? port.count : 0;
  if (dominantCount <= 1) return r.top + r.height / 2;
  const totalBunch = (dominantCount - 1) * BUNDLE_SPACING;
  const startY = r.top + (r.height - totalBunch) / 2;
  return startY + (port ? port.idx : 0) * BUNDLE_SPACING;
}

function validateUpwardShift(
  nodeId,
  newTop,
  curMargin,
  delta,
  minGap,
  rule,
  aboveRealBottom,
  aboveVirtualBottom,
) {
  if (aboveRealBottom === null && aboveVirtualBottom === null && curMargin + delta < -32) {
    logShift(rule, nodeId, delta, minGap, false, "first in column: margin < -32px");
    return false;
  }
  if (aboveRealBottom !== null && newTop < aboveRealBottom + minGap) {
    logShift(rule, nodeId, delta, minGap, false, `above neighbor gap < ${minGap}px`);
    return false;
  }
  if (aboveVirtualBottom !== null && newTop < aboveVirtualBottom + MIN_GAP_VNODE_SHIFT) {
    logShift(
      rule,
      nodeId,
      delta,
      MIN_GAP_VNODE_SHIFT,
      false,
      `above virtual gap < ${MIN_GAP_VNODE_SHIFT}px`,
    );
    return false;
  }
  return true;
}

/**
 * Проверка зазоров к реальным соседям своей колонки и сдвиг через marginTop.
 */
export function shiftWithGap(el, delta, minGap = MIN_GAP_23, rule = "Shift") {
  if (!el || !delta) return false;
  const newTop = el.offsetTop + delta;
  let aboveReal = null;
  let aboveVirtual = null;
  const parent = el.parentElement;
  if (parent) {
    Array.from(parent.children).forEach((sib) => {
      if (sib === el) return;
      if (sib.offsetTop < el.offsetTop) {
        if (sib.classList.contains("ln-virtual")) {
          if (!aboveVirtual || sib.offsetTop > aboveVirtual.offsetTop) aboveVirtual = sib;
        } else {
          if (!aboveReal || sib.offsetTop > aboveReal.offsetTop) aboveReal = sib;
        }
      }
    });
  }
  const curMargin = parseFloat(el.style.marginTop || 0) || 0;
  // При сдвиге вверх (delta < 0) проверяем чтобы не наехать на соседа сверху (реального и виртуального).
  // Для первого элемента в слое разрешаем подтяжку вверх до -32px благодаря padding: 100px холста.
  if (delta < 0) {
    const allowed = validateUpwardShift(
      el.id,
      newTop,
      curMargin,
      delta,
      minGap,
      rule,
      aboveReal ? aboveReal.offsetTop + aboveReal.offsetHeight : null,
      aboveVirtual ? aboveVirtual.offsetTop + aboveVirtual.offsetHeight : null,
    );
    if (!allowed) return false;
  }
  // При сдвиге вниз (delta > 0) во flex-потоке колонки элемент и все последующие соседи
  // смещаются вместе, сохраняя межэлементные зазоры.
  el.style.marginTop = curMargin + delta + "px";
  logShift(rule, el.id, delta, minGap, true);
  return true;
}

/**
 * Пакетно считывает геометрию всех узлов по слоям один раз и создаёт in-memory модель
 * flex-колонок, чтобы исключить принудительные браузерные reflow при расчёте сдвигов.
 */
function createFlexLayoutCache(layers, maxLayer, unique_id, canvas = null) {
  const nodeMeta = new Map();
  const cols = {};

  for (let li = 0; li <= maxLayer; li++) {
    const colNodes = layers[li];
    if (!colNodes) continue;
    const col = [];
    for (let idx = 0; idx < colNodes.length; idx++) {
      const n = colNodes[idx];
      const el = document.getElementById(`lnode-${sanitizeId(n)}-${unique_id}`);
      if (!el) continue;
      let top, height;
      if (canvas) {
        const r = getLocalRect(el, canvas);
        top = r.top;
        height = r.height;
      } else {
        top = el.offsetTop;
        height = el.offsetHeight;
      }
      const marginTop = parseFloat(el.style.marginTop || 0) || 0;
      const meta = {
        id: n,
        el,
        col,
        colIdx: col.length,
        top,
        height,
        bottom: top + height,
        marginTop,
        isVirtual: el.classList.contains("ln-virtual"),
        dirty: false,
      };
      col.push(meta);
      nodeMeta.set(n, meta);
    }
    cols[li] = col;
  }

  return { nodeMeta, cols };
}

function applyMarginDelta(meta, delta) {
  if (!delta) return;
  meta.marginTop += delta;
  meta.dirty = true;
  const col = meta.col;
  for (let p = meta.colIdx; p < col.length; p++) {
    col[p].top += delta;
    col[p].bottom += delta;
  }
}

function flushFlexLayoutCache(cache) {
  for (const meta of cache.nodeMeta.values()) {
    if (meta.dirty) {
      meta.el.style.marginTop = meta.marginTop + "px";
    }
  }
}

function shiftWithGapCached(meta, delta, minGap = MIN_GAP_23, rule = "Shift") {
  if (!meta || !delta) return false;
  const newTop = meta.top + delta;
  let aboveReal = null;
  let aboveVirtual = null;
  const col = meta.col;
  for (let k = 0; k < col.length; k++) {
    const sib = col[k];
    if (sib === meta) continue;
    if (sib.top < meta.top) {
      if (sib.isVirtual) {
        if (!aboveVirtual || sib.top > aboveVirtual.top) aboveVirtual = sib;
      } else {
        if (!aboveReal || sib.top > aboveReal.top) aboveReal = sib;
      }
    }
  }
  const curMargin = meta.marginTop;
  if (delta < 0) {
    const allowed = validateUpwardShift(
      meta.el.id,
      newTop,
      curMargin,
      delta,
      minGap,
      rule,
      aboveReal ? aboveReal.bottom : null,
      aboveVirtual ? aboveVirtual.bottom : null,
    );
    if (!allowed) return false;
  }
  applyMarginDelta(meta, delta);
  logShift(rule, meta.el.id, delta, minGap, true);
  return true;
}

/**
 * Phase 2: Layer-by-layer alignment, collision resolution & isolated pairs.
 */
export function applyPhase2Layout(layers, maxLayer, unique_id, neighborsLeft, inEdgesMap, outEdgesMap) {
  const cache = createFlexLayoutCache(layers, maxLayer, unique_id, null);
  const { nodeMeta, cols } = cache;

  const getPhase2PortY = (meta, portIdx, portCount) => {
    if (portCount <= 1) return meta.top + meta.height / 2;
    const totalBunch = (portCount - 1) * BUNDLE_SPACING;
    const startY = meta.top + (meta.height - totalBunch) / 2;
    return startY + portIdx * BUNDLE_SPACING;
  };

  // 2.1. Align current layer to parents
  for (let i = 1; i <= maxLayer; i++) {
    if (!layers[i]) continue;

    layers[i].forEach((node) => {
      const neighbors = neighborsLeft[node] || [];
      if (neighbors.length > 0) {
        neighbors.sort((a, b) => {
          const aM = nodeMeta.get(a);
          const bM = nodeMeta.get(b);
          return (aM ? aM.top : 0) - (bM ? bM.top : 0);
        });

        let midIdx = 0;
        if (neighbors.length > 1 && neighbors.length % 2 !== 0) {
          midIdx = Math.floor(neighbors.length / 2);
        }
        const primaryParent = neighbors[midIdx];

        const pMeta = nodeMeta.get(primaryParent);
        const cMeta = nodeMeta.get(node);

        if (pMeta && cMeta) {
          let pPortY;
          if (primaryParent.startsWith("vnode-")) {
            pPortY = pMeta.top + pMeta.height / 2;
          } else {
            const outEdges = outEdgesMap.get(primaryParent) || [];
            if (outEdges.length > 1) {
              outEdges.sort((a, b) => {
                const aM = nodeMeta.get(a.target);
                const bM = nodeMeta.get(b.target);
                return (aM ? aM.top : 0) - (bM ? bM.top : 0);
              });
            }
            const portIdx = outEdges.findIndex((e) => e.target === node);
            pPortY = portIdx >= 0
              ? getPhase2PortY(pMeta, portIdx, outEdges.length)
              : pMeta.top + pMeta.height / 2;
          }

          const cPortY = neighbors.length > 1
            ? getPhase2PortY(cMeta, midIdx, neighbors.length)
            : cMeta.top + cMeta.height / 2;

          const diff = pPortY - cPortY;
          const curMargin = cMeta.marginTop;
          const maxOffset = node.startsWith("vnode-") ? VNODE_ALIGN_OFFSET : MAX_ALIGN_OFFSET;
          const clamped = Math.max(
            -maxOffset,
            Math.min(maxOffset, curMargin + diff)
          );
          const delta = clamped - curMargin;
          if (delta !== 0) {
            applyMarginDelta(cMeta, delta);
          } else {
            cMeta.dirty = true;
          }
          logShift("Phase2.1", cMeta.el.id, delta, 0, true, `align to ${primaryParent}`);
        }
      }
    });

    // 2.2. Collision Resolution for THIS layer
    const layerNodes = cols[i] || [];
    for (let iter = 0; iter < 15; iter++) {
      let moved = false;
      for (let j = 1; j < layerNodes.length; j++) {
        const prev = layerNodes[j - 1];
        const curr = layerNodes[j];
        const reqGap =
          prev.isVirtual && curr.isVirtual
            ? MIN_GAP_VV
            : prev.isVirtual || curr.isVirtual
              ? MIN_GAP_RV
              : MIN_GAP;
        const prevBottom = prev.bottom;
        const currTop = curr.top;
        if (currTop < prevBottom + reqGap) {
          const overlap = prevBottom + reqGap - currTop;
          applyMarginDelta(curr, overlap);
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  // 2.3. Straight-through для изолированных пар
  if (cols[0]) {
    const roots = cols[0]
      .filter((m) => !String(m.id).startsWith("vnode-"))
      .sort((a, b) => a.top - b.top);

    const pairs = [];
    roots.forEach((sMeta) => {
      const out = outEdgesMap.get(sMeta.id) || [];
      if (out.length !== 1) return;
      const tId = out[0].target;
      if (String(tId).startsWith("vnode-")) return;
      const tMeta = nodeMeta.get(tId);
      if (!tMeta) return;
      const ins = inEdgesMap.get(tId) || [];
      if (ins.length !== 1) return;
      const sCenter = sMeta.top + sMeta.height / 2;
      const tCenter = tMeta.top + tMeta.height / 2;
      const delta = tCenter - sCenter;
      if (Math.abs(delta) < BEND_TOLERANCE) return;
      pairs.push({ sourceMeta: sMeta, targetMeta: tMeta, delta });
    });

    pairs
      .slice()
      .sort((a, b) => a.sourceMeta.top - b.sourceMeta.top)
      .forEach((p) => {
        // Не опускаем источник Слоя 0 вниз в Rule 2.3 (чтобы не разрывать Слой 0 и
        // не усиливать flex-каскад перед Rule 18) — цель подтянется в TargetFallback / Rule 18.
        if (p.delta > 0) return;
        if (shiftWithGapCached(p.sourceMeta, p.delta, MIN_GAP_SOURCE, "Rule2.3:Source")) {
          p.sourceMoved = true;
        }
      });

    const fallback = pairs.filter((p) => !p.sourceMoved);
    for (let pass = 0, applied = true; applied && pass < fallback.length; pass++) {
      applied = false;
      fallback
        .slice()
        .sort((a, b) => b.targetMeta.top - a.targetMeta.top)
        .forEach((p) => {
          const sCenter = p.sourceMeta.top + p.sourceMeta.height / 2;
          const tCenter = p.targetMeta.top + p.targetMeta.height / 2;
          const shift = sCenter - tCenter;
          if (Math.abs(shift) < BEND_TOLERANCE) return;
          if (shiftWithGapCached(p.targetMeta, shift, 4, "Rule2.3:TargetFallback")) applied = true;
        });
    }
  }

  flushFlexLayoutCache(cache);
}

/**
 * Rule 18: Прямое верхнее входящее ребро (Straight Top Incoming Edge).
 */
export function alignStraightTopIncomingEdges(
  layers,
  maxLayer,
  unique_id,
  inEdgesMap,
  outEdgesMap,
  canvas,
) {
  const cache = createFlexLayoutCache(layers, maxLayer, unique_id, canvas);
  const { nodeMeta, cols } = cache;

  const resolvedUp = new Map();
  const resolvedDown = new Map();
  const getResolved = (n, dir) => {
    if (!n.startsWith("vnode-")) return n;
    const m = dir === "up" ? resolvedUp : resolvedDown;
    let res = m.get(n);
    if (res === undefined) {
      res = resolveRealEndpoint(n, dir, inEdgesMap, outEdgesMap);
      m.set(n, res);
    }
    return res;
  };

  const centerY = (n) => {
    const m = nodeMeta.get(n);
    return m ? m.top + m.height / 2 : 0;
  };

  const sortEdgesBySide = (group, isOut) => {
    if (group.length <= 1) return group.slice();
    const dir = isOut ? "down" : "up";
    const items = new Array(group.length);
    for (let k = 0; k < group.length; k++) {
      const e = group[k];
      const end = isOut ? e.target : e.source;
      const real = getResolved(end, dir);
      items[k] = {
        edge: e,
        realY: centerY(real),
        localY: centerY(end),
      };
    }
    items.sort((a, b) => {
      const diff = a.realY - b.realY;
      if (Math.abs(diff) > 0.1) return diff;
      const localDiff = a.localY - b.localY;
      if (Math.abs(localDiff) > 0.1) return localDiff;
      return `${a.edge.source}->${a.edge.target}`.localeCompare(`${b.edge.source}->${b.edge.target}`);
    });
    return items.map((x) => x.edge);
  };

  const getLayerBottom = (li) => {
    const col = cols[li];
    if (!col) return 0;
    let maxBottom = 0;
    for (let k = 0; k < col.length; k++) {
      if (col[k].bottom > maxBottom) maxBottom = col[k].bottom;
    }
    return maxBottom;
  };

  const canShiftTarget = (li, shiftAmt, prevLayerBottom) => {
    if (shiftAmt <= OVERFLOW_SHIFT_THRESHOLD) return true;
    return getLayerBottom(li) + shiftAmt <= prevLayerBottom + OVERFLOW_MARGIN_THRESHOLD;
  };

  const shiftedCards = new Set();
  for (let pass = 0; pass < 2; pass++) {
    for (let li = 1; li <= maxLayer; li++) {
      const colNodes = layers[li];
      if (!colNodes) continue;
      const prevLayerBottom = getLayerBottom(li - 1);

      for (const node of colNodes) {
        if (node.startsWith("vnode-")) continue;
        const insAll = inEdgesMap.get(node) || [];
        if (insAll.length === 0) continue;
        const tMeta = nodeMeta.get(node);
        if (!tMeta) continue;
        const sortedIns = sortEdgesBySide(insAll, false);

        const topE = sortedIns[0];
        if (!topE) continue;
        const topIdx = 0;
        let S = topE.source;
        const isTransit = S.startsWith("vnode-");
        let realFirstEdge = topE;
        if (isTransit) {
          let curr = topE;
          while (S.startsWith("vnode-")) {
            const ins = inEdgesMap.get(S) || [];
            if (ins.length === 0) break;
            curr = ins[0];
            S = curr.source;
          }
          realFirstEdge = curr;
        }
        if (S.startsWith("vnode-")) continue;

        const srcMeta = nodeMeta.get(S);
        if (!srcMeta) continue;
        const topPortY = getPortY(tMeta, { idx: topIdx, count: sortedIns.length }, false);
        const outs = outEdgesMap.get(S) || [];
        const outsSorted = sortEdgesBySide(outs, true);
        let srcPortY;
        if (outsSorted.length <= 1) {
          srcPortY = srcMeta.top + srcMeta.height / 2;
        } else {
          const outIdx = Math.max(0, outsSorted.indexOf(realFirstEdge));
          srcPortY = getPortY(srcMeta, { idx: outIdx, count: outsSorted.length }, false);
        }
        const tEl = tMeta.el;
        const srcEl = srcMeta.el;

        const delta = topPortY - srcPortY;
        if (Math.abs(delta) < 0.5) {
          shiftedCards.add(tEl);
          shiftedCards.add(srcEl);
          continue;
        }
        // На втором проходе выполняем только мелкую доводку (<= MAX_ALIGN_OFFSET) после смены порядка портов
        if (pass > 0 && Math.abs(delta) > MAX_ALIGN_OFFSET) continue;

        const allowTarget = pass > 0 || !shiftedCards.has(tEl);
        const allowSource = pass > 0 || !shiftedCards.has(srcEl);

        if (isTransit) {
          // Для транзитных цепочек: сдвигаем цель навстречу реальному источнику цепочки
          if (
            allowTarget &&
            canShiftTarget(li, -delta, prevLayerBottom) &&
            shiftWithGapCached(tMeta, -delta, 4, "Rule18:TargetToTransitSource")
          ) {
            shiftedCards.add(tEl);
          }
          continue;
        }

        const srcHasParents = (inEdgesMap.get(S) || []).length > 0;
        if (outsSorted.length <= 1 && !srcHasParents) {
          if (delta > 0) {
            // Цель ниже источника Слоя 0: сначала подтягиваем цель вверх в свободное место
            // (компенсируя flex-каскад), источник Слоя 0 опускаем только в пределах микроизлома.
            if (allowTarget && shiftWithGapCached(tMeta, -delta, 4, "Rule18:SingleOutTargetPullUp")) {
              shiftedCards.add(tEl);
              shiftedCards.add(srcEl);
            } else if (
              allowSource &&
              delta <= MAX_SOURCE_DOWN_SHIFT &&
              shiftWithGapCached(srcMeta, delta, MIN_GAP_SOURCE, "Rule18:SingleOutSource")
            ) {
              shiftedCards.add(srcEl);
              shiftedCards.add(tEl);
            }
          } else {
            // Цель выше источника Слоя 0: сдвигаем источник вверх (сохраняя зазор MIN_GAP_SOURCE),
            // fallback — опускаем цель вниз с защитой от переполнения колонки.
            if (
              allowSource &&
              shiftWithGapCached(srcMeta, delta, MIN_GAP_SOURCE, "Rule18:SingleOutSource")
            ) {
              shiftedCards.add(srcEl);
              shiftedCards.add(tEl);
            } else if (
              allowTarget &&
              canShiftTarget(li, -delta, prevLayerBottom) &&
              shiftWithGapCached(tMeta, -delta, 4, "Rule18:SingleOutTargetFallback")
            ) {
              shiftedCards.add(tEl);
              shiftedCards.add(srcEl);
            }
          }
        } else {
          // Промежуточный узел (есть родители) или Fan-out:
          // Двигаем только цель (target), чтобы не ломать входящие связи источника
          if (
            allowTarget &&
            canShiftTarget(li, -delta, prevLayerBottom) &&
            shiftWithGapCached(tMeta, -delta, 4, "Rule18:TargetToSource")
          ) {
            shiftedCards.add(tEl);
            shiftedCards.add(srcEl);
          }
        }
      }
    }
  }

  flushFlexLayoutCache(cache);
}

/**
 * Адаптивное расширение каналов (gap) между слоями.
 */
export function expandGapsForTracks(
  pane,
  layers,
  maxLayer,
  edges,
  rank,
  finalPorts,
  rects,
  getEdgeSY,
  getEdgeEY,
) {
  const layoutEl = pane.querySelector(".lineage-layout");
  const cs = layoutEl ? getComputedStyle(layoutEl) : null;
  const baseGap = cs ? parseFloat(cs.columnGap || cs.gap || "") || 120 : 120;

  const measureByGap = {};
  edges.forEach((e) => {
    const gk = `${rank[e.source]}_${rank[e.target]}`;
    if (!measureByGap[gk]) measureByGap[gk] = [];
    measureByGap[gk].push(e);
  });

  const requiredGap = {};
  Object.entries(measureByGap).forEach(([gk, gapEdges]) => {
    let k = 0;
    gapEdges.forEach((e) => {
      const p = finalPorts.get(e);
      if (!p) return;
      const y1 = getEdgeSY(e, rects[e.source], p.out, e.source.startsWith("vnode-"));
      const y2 = getEdgeEY(e, rects[e.target], p.in, e.target.startsWith("vnode-"));
      if (Math.abs(y1 - y2) >= 2) k += 1;
    });
    requiredGap[gk] = CHANNEL_PADDING + Math.max(0, k - 1) * TRACK_STEP;
  });

  if (layoutEl) {
    const layerEls = Array.from(layoutEl.children);
    let elIdx = 0;
    let accExcess = 0;
    let prevRank = -1;
    for (let i = 0; i <= maxLayer; i++) {
      if (!layers[i]) continue;
      if (prevRank >= 0) {
        const gk = `${prevRank}_${i}`;
        const need = requiredGap[gk] ?? baseGap;
        accExcess += Math.max(0, need - baseGap);
        if (accExcess > 0 && layerEls[elIdx]) {
          layerEls[elIdx].style.marginLeft = `${accExcess}px`;
        }
      }
      prevRank = i;
      elIdx += 1;
    }
  }
}
