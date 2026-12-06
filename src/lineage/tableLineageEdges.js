/* 
MODULE: src/lineage/tableLineageEdges.js
ROLE: Маршрутизация и рендеринг SVG-связей: расчет портов, прямой транзит (Rule 15), треки (Rule 11), fan-in (Rule 12), fan-out (Rule 12b), дуги и отрисовка путей.
*/

import { BUNDLE_SPACING, CHANNEL_SPACING, EDGE_HIT_WIDTH, TRANSIT_CLEARANCE } from "./tableLineageConstants.js";
import { getPortY } from "./tableLineageLayout.js";
import { clearLineageHighlight, highlightLineageEdge } from "./tableLineageHighlight.js";

/**
 * Расчет портов для каждого ребра
 */
export function buildFinalPorts(nodesSet, outEdgesMap, inEdgesMap, rects) {
  let finalPorts = new Map();

  const resolvedUp = new Map();
  const resolvedDown = new Map();

  const getRealEndpoint = (node, direction) => {
    if (!node || !node.startsWith("vnode-")) return node;
    const cache = direction === "up" ? resolvedUp : resolvedDown;
    if (cache.has(node)) return cache.get(node);
    let cur = node;
    let safety = 0;
    while (cur && cur.startsWith("vnode-") && safety++ < 50) {
      if (direction === "up") {
        const e = (inEdgesMap.get(cur) || [])[0];
        if (!e) break;
        cur = e.source;
      } else {
        const e = (outEdgesMap.get(cur) || [])[0];
        if (!e) break;
        cur = e.target;
      }
    }
    const res = cur || node;
    cache.set(node, res);
    return res;
  };

  const getCenterY = (n) =>
    rects[n] ? rects[n].top + rects[n].height / 2 : 0;

  const getEffectiveY = (edge, isOut) => {
    if (isOut) {
      if (edge._forcedEY !== undefined) return edge._forcedEY;
      if (edge._forcedY !== undefined) return edge._forcedY;
      const targetNode = edge.target.startsWith("vnode-")
        ? getRealEndpoint(edge.target, "down")
        : edge.target;
      return getCenterY(targetNode);
    } else {
      if (edge._forcedSY !== undefined) return edge._forcedSY;
      if (edge._forcedY !== undefined) return edge._forcedY;
      const sourceNode = edge.source.startsWith("vnode-")
        ? getRealEndpoint(edge.source, "up")
        : edge.source;
      return getCenterY(sourceNode);
    }
  };

  nodesSet.forEach((node) => {
    const process = (group, isOut) => {
      if (node.startsWith("vnode-")) {
        group.forEach((e) => {
          if (!finalPorts.has(e)) finalPorts.set(e, {});
          if (isOut) finalPorts.get(e).out = { isVirtual: true };
          else finalPorts.get(e).in = { isVirtual: true };
        });
        return;
      }
      if (group.length <= 1) {
        if (group.length === 1) {
          const e = group[0];
          if (!finalPorts.has(e)) finalPorts.set(e, {});
          const p = { idx: 0, count: 1 };
          if (isOut) finalPorts.get(e).out = p;
          else finalPorts.get(e).in = p;
        }
        return;
      }
      const items = new Array(group.length);
      for (let k = 0; k < group.length; k++) {
        const e = group[k];
        items[k] = {
          edge: e,
          effY: getEffectiveY(e, isOut),
          localY: getCenterY(isOut ? e.target : e.source),
        };
      }
      items.sort((a, b) => {
        const diff = a.effY - b.effY;
        if (Math.abs(diff) > 0.1) return diff;
        const localDiff = a.localY - b.localY;
        if (Math.abs(localDiff) > 0.1) return localDiff;
        const keyA = `${a.edge.source}->${a.edge.target}`;
        const keyB = `${b.edge.source}->${b.edge.target}`;
        return keyA.localeCompare(keyB);
      });
      for (let i = 0; i < items.length; i++) {
        const e = items[i].edge;
        if (!finalPorts.has(e)) finalPorts.set(e, {});
        const p = { idx: i, count: items.length };
        if (isOut) finalPorts.get(e).out = p;
        else finalPorts.get(e).in = p;
      }
    };
    process(outEdgesMap.get(node) || [], true);
    process(inEdgesMap.get(node) || [], false);
  });
  return finalPorts;
}

export const getEdgeSY = (e, r, port, isVirtual) =>
  e._forcedSY !== undefined
    ? e._forcedSY
    : e._forcedY !== undefined
      ? e._forcedY
      : getPortY(r, port, isVirtual);

export const getEdgeEY = (e, r, port, isVirtual) =>
  e._forcedEY !== undefined
    ? e._forcedEY
    : e._forcedY !== undefined
      ? e._forcedY
      : getPortY(r, port, isVirtual);

/**
 * Поиск «чистой полосы» для прямого транзита с локальным обходом карточек промежуточных слоев.
 */
export function findFreeTransitY(
  firstY,
  lastY,
  sourceId,
  targetId,
  rank,
  layers,
  rects,
  allocatedYByLayer = {},
  layerIntervals = null
) {
  const rS = rank[sourceId];
  const rT = rank[targetId];
  const banned = [];

  for (let r = rS + 1; r < rT; r++) {
    if (layerIntervals && layerIntervals[r]) {
      const ivs = layerIntervals[r];
      for (let k = 0; k < ivs.length; k++) banned.push(ivs[k]);
    } else {
      const colNodes = layers[r];
      if (!colNodes) continue;
      for (let k = 0; k < colNodes.length; k++) {
        const n = colNodes[k];
        if (n.startsWith("vnode-")) continue;
        const R = rects[n];
        if (!R) continue;
        banned.push([R.top, R.bottom]);
      }
    }
  }

  const isFree = (y) => {
    for (let k = 0; k < banned.length; k++) {
      if (y > banned[k][0] && y < banned[k][1]) return false;
    }
    for (let r = rS; r < rT; r++) {
      const allocs = allocatedYByLayer[r];
      if (!allocs) continue;
      for (let k = 0; k < allocs.length; k++) {
        if (Math.abs(allocs[k] - y) < TRANSIT_CLEARANCE) return false;
      }
    }
    return true;
  };

  // 1. Если прямой путь по firstY чист и свободен от других связей
  if (isFree(firstY)) return firstY;

  // 2. Если firstY заблокирован, но lastY свободен
  if (lastY !== undefined && isFree(lastY)) return lastY;

  // 3. Иначе ищем ближайшую свободную полосу
  let best = firstY;
  let bestDist = Infinity;
  const seenProbes = new Set();
  const probe = (y) => {
    if (seenProbes.has(y)) return;
    seenProbes.add(y);
    const d = Math.abs(y - firstY);
    if (d >= bestDist) return;
    if (!isFree(y)) return;
    bestDist = d;
    best = y;
  };

  for (let k = 0; k < banned.length; k++) {
    probe(banned[k][0] - TRANSIT_CLEARANCE);
    probe(banned[k][1] + TRANSIT_CLEARANCE);
  }

  for (let r = rS; r < rT; r++) {
    const allocs = allocatedYByLayer[r];
    if (!allocs) continue;
    for (let k = 0; k < allocs.length; k++) {
      const ay = allocs[k];
      probe(ay - TRANSIT_CLEARANCE);
      probe(ay + TRANSIT_CLEARANCE);
    }
  }

  return bestDist === Infinity ? firstY : best;
}

/**
 * Rule 15: Принудительные прямые горизонтальные линии для целых транзитных цепочек.
 */
export function applyStraightTransitChains(edges, outEdgesMap, finalPorts, rects, rank, layers) {
  const allocatedYByLayer = {};
  const layerIntervals = {};
  for (const rKey in layers) {
    const colNodes = layers[rKey];
    if (!colNodes) continue;
    const ivs = [];
    for (let k = 0; k < colNodes.length; k++) {
      const n = colNodes[k];
      if (n.startsWith("vnode-")) continue;
      const R = rects[n];
      if (R) ivs.push([R.top, R.bottom]);
    }
    layerIntervals[rKey] = ivs;
  }

  edges.forEach((startEdge) => {
    if (startEdge.source.startsWith("vnode-")) return;

    let chain = [startEdge];
    let currentEdge = startEdge;

    while (currentEdge.target.startsWith("vnode-")) {
      const nextEdges = outEdgesMap.get(currentEdge.target);
      if (!nextEdges || nextEdges.length === 0) break;
      currentEdge = nextEdges[0];
      chain.push(currentEdge);
    }
    if (chain.length <= 1) return;

    const firstEdge = chain[0];
    const lastEdge = chain[chain.length - 1];
    const pFirst = finalPorts.get(firstEdge);
    const pLast = finalPorts.get(lastEdge);

    const sR = rects[firstEdge.source];
    const tR = rects[lastEdge.target];
    if (!sR || !tR) return;

    const firstY = getPortY(sR, pFirst.out, false);
    const lastY = getPortY(tR, pLast.in, false);

    const transitY = findFreeTransitY(
      firstY,
      lastY,
      firstEdge.source,
      lastEdge.target,
      rank,
      layers,
      rects,
      allocatedYByLayer,
      layerIntervals
    );

    const rS = rank[firstEdge.source];
    const rT = rank[lastEdge.target];
    for (let r = rS; r < rT; r++) {
      if (!allocatedYByLayer[r]) allocatedYByLayer[r] = [];
      allocatedYByLayer[r].push(transitY);
    }

    chain.forEach((e, idx) => {
      if (idx === 0) {
        e._forcedEY = transitY;
      } else if (idx === chain.length - 1) {
        e._forcedSY = transitY;
        if (Math.abs(transitY - lastY) < 2) {
          e._forcedEY = transitY;
        }
      } else {
        e._forcedSY = transitY;
        e._forcedEY = transitY;
      }
    });
  });
}

/**
 * Отрисовка горизонтальной линии с "прыжками" (дугами) над вертикальными линиями
 */
export function drawHorizontalSegment(x1, x2, y, currentEdge, vSegments, isSortedByX = false) {
  if (Math.abs(x1 - x2) < 1) return "";
  const dir = x1 < x2 ? 1 : -1;
  const R = 5; // Радиус дуги (прыжка)
  const minStraight = 5; // Минимальная длина прямого участка перед дугой
  const pad = R + minStraight;
  const minBound = (dir === 1 ? x1 : x2) + pad;
  const maxBound = (dir === 1 ? x2 : x1) - pad;
  if (minBound >= maxBound) {
    return ` L ${x2} ${y}`;
  }

  let intersections = [];
  if (isSortedByX) {
    // Бинарный поиск первого вертикального сегмента с v.x > minBound
    let lo = 0;
    let hi = vSegments.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (vSegments[mid].x <= minBound) lo = mid + 1;
      else hi = mid;
    }
    for (let idx = lo; idx < vSegments.length; idx++) {
      const v = vSegments[idx];
      if (v.x >= maxBound) break;
      if (v.edge === currentEdge) continue;
      if (y > v.yMin + 5 && y < v.yMax - 5) {
        intersections.push(v.x);
      }
    }
    if (dir === -1 && intersections.length > 1) {
      intersections.reverse();
    }
  } else {
    for (let idx = 0; idx < vSegments.length; idx++) {
      const v = vSegments[idx];
      if (v.edge === currentEdge) continue;
      if (v.x > minBound && v.x < maxBound && y > v.yMin + 5 && y < v.yMax - 5) {
        intersections.push(v.x);
      }
    }
    if (intersections.length > 1) {
      intersections.sort((a, b) => (a - b) * dir);
    }
  }

  if (intersections.length === 0) {
    return ` L ${x2} ${y}`;
  }

  // Удаляем пересечения, которые слишком близко друг к другу (чтобы дуги не накладывались)
  let filteredIntersections = [];
  for (let i = 0; i < intersections.length; i++) {
    if (
      i === 0 ||
      Math.abs(
        intersections[i] -
          filteredIntersections[filteredIntersections.length - 1]
      ) >=
        R * 2
    ) {
      filteredIntersections.push(intersections[i]);
    }
  }

  let pathStr = "";
  const sweep = dir === 1 ? 1 : 0;
  for (let i = 0; i < filteredIntersections.length; i++) {
    const ix = filteredIntersections[i];
    pathStr += ` L ${ix - R * dir} ${y} A ${R} ${R} 0 0 ${sweep} ${ix + R * dir} ${y}`;
  }

  pathStr += ` L ${x2} ${y}`;
  return pathStr;
}

/**
 * Построение и отрисовка всех SVG-рёбер в графе
 */
export function renderEdges(canvas, svg, edges, rank, rects, finalPorts) {
  const edgesByGap = {};
  edges.forEach((e) => {
    const gk = `${rank[e.source]}_${rank[e.target]}`;
    if (!edgesByGap[gk]) edgesByGap[gk] = [];
    edgesByGap[gk].push(e);
  });

  const svgParts = [];
  for (const [, gapEdges] of Object.entries(edgesByGap)) {
    let maxR = -Infinity,
      minL = Infinity;
    for (let i = 0; i < gapEdges.length; i++) {
      const e = gapEdges[i];
      maxR = Math.max(maxR, rects[e.source].right);
      minL = Math.min(minL, rects[e.target].left);
      const p = finalPorts.get(e);
      const sIsVirtual = e.source.startsWith("vnode-");
      const tIsVirtual = e.target.startsWith("vnode-");
      const y1 = getEdgeSY(e, rects[e.source], p.out, sIsVirtual);
      const y2 = getEdgeEY(e, rects[e.target], p.in, tIsVirtual);
      e._sY = y1;
      e._eY = y2;
      e._yMin = Math.min(y1, y2);
      e._yMax = Math.max(y1, y2);
      e._nonHoriz = Math.abs(y1 - y2) >= 2;
      e._y1 = e._yMin - 1;
      e._y2 = e._yMax + 1;
      e._isHorizontal = !e._nonHoriz;
    }
    const midX = (maxR + minL) / 2;

    // Rule 11: Vertical Separation
    const verticalEdges = gapEdges.filter((e) => !e._isHorizontal);
    verticalEdges.sort((a, b) => {
      if (Math.abs(a._y1 - b._y1) > 1) return a._y1 - b._y1;
      return b._y2 - a._y2;
    });

    const K = verticalEdges.length;
    const edgeTracks = new Map();
    for (let i = 0; i < K; i++) {
      edgeTracks.set(verticalEdges[i], i);
    }

    // Non-crossing fan-in (Rule 12)
    const targetGroups = new Map();
    for (let i = 0; i < K; i++) {
      const e = verticalEdges[i];
      let grp = targetGroups.get(e.target);
      if (!grp) {
        grp = [];
        targetGroups.set(e.target, grp);
      }
      grp.push(e);
    }
    targetGroups.forEach((group) => {
      if (group.length < 2) return;

      const goingUp = [];
      const goingDown = [];
      const allTracks = new Array(group.length);
      for (let i = 0; i < group.length; i++) {
        const e = group[i];
        allTracks[i] = edgeTracks.get(e);
        if (e._sY > e._eY) goingUp.push(e);
        else if (e._sY < e._eY) goingDown.push(e);
      }

      allTracks.sort((a, b) => a - b);
      const nUp = goingUp.length;
      const tracksForUp = allTracks.slice(0, nUp);
      const tracksForDown = allTracks.slice(nUp);

      if (goingDown.length >= 1) {
        goingDown.sort((a, b) => a._eY - b._eY);
        for (let i = 0; i < goingDown.length; i++) {
          edgeTracks.set(goingDown[i], tracksForDown[i]);
        }
      }

      if (goingUp.length >= 1) {
        goingUp.sort((a, b) => b._eY - a._eY);
        for (let i = 0; i < goingUp.length; i++) {
          edgeTracks.set(goingUp[i], tracksForUp[i]);
        }
      }
    });

    // Non-crossing fan-out (Rule 12b)
    const sourceGroups = new Map();
    for (let i = 0; i < K; i++) {
      const e = verticalEdges[i];
      let grp = sourceGroups.get(e.source);
      if (!grp) {
        grp = [];
        sourceGroups.set(e.source, grp);
      }
      grp.push(e);
    }
    const fosCross = (a, b) => {
      const aRight = edgeTracks.get(a) < edgeTracks.get(b);
      const left = aRight ? b : a;
      const right = aRight ? a : b;
      const lEY = left._eY;
      const rSY = right._sY;
      if (!right._nonHoriz) return false;
      const tailCross = lEY > right._yMin + 5 && lEY < right._yMax - 5;
      const headCross = left._nonHoriz && rSY > left._yMin + 5 && rSY < left._yMax - 5;
      return tailCross || headCross;
    };
    sourceGroups.forEach((group) => {
      const glen = group.length;
      if (glen < 2) return;
      for (let pass = 0; pass < glen; pass++) {
        let swapped = false;
        for (let i = 0; i < glen; i++) {
          const ei = group[i];
          for (let j = i + 1; j < glen; j++) {
            const ej = group[j];
            if (!fosCross(ei, ej)) continue;
            const ta = edgeTracks.get(ei);
            const tb = edgeTracks.get(ej);
            edgeTracks.set(ei, tb);
            edgeTracks.set(ej, ta);
            if (fosCross(ei, ej)) {
              edgeTracks.set(ei, ta);
              edgeTracks.set(ej, tb);
            } else {
              swapped = true;
            }
          }
        }
        if (!swapped) break;
      }
    });

    // Вариант А: Оптимизация пересечений треков (все пары через предрасчёт матрицы и инкрементальную дельту)
    if (K > 1) {
      const sYArr = new Float64Array(K);
      const yMinArr = new Float64Array(K);
      const yMaxArr = new Float64Array(K);
      const eYArr = new Float64Array(K);
      const nonHorizArr = new Uint8Array(K);
      const tracks = new Int32Array(K);
      const trackToEdge = new Int32Array(K);

      for (let u = 0; u < K; u++) {
        const e = verticalEdges[u];
        sYArr[u] = e._sY;
        eYArr[u] = e._eY;
        yMinArr[u] = e._yMin;
        yMaxArr[u] = e._yMax;
        nonHorizArr[u] = e._nonHoriz ? 1 : 0;
        const t = edgeTracks.get(e);
        tracks[u] = t;
        trackToEdge[t] = u;
      }

      // cross[u * K + v] = countPairCrossings(verticalEdges[u] as eLeft, verticalEdges[v] as eRight)
      const cross = new Uint8Array(K * K);
      for (let u = 0; u < K; u++) {
        const lEY = eYArr[u];
        const lYmin = yMinArr[u];
        const lYmax = yMaxArr[u];
        const lNonH = nonHorizArr[u];
        const uOff = u * K;
        for (let v = 0; v < K; v++) {
          if (u === v) continue;
          let c = 0;
          if (nonHorizArr[v] && lEY > yMinArr[v] + 5 && lEY < yMaxArr[v] - 5) c++;
          if (lNonH && sYArr[v] > lYmin + 5 && sYArr[v] < lYmax - 5) c++;
          cross[uOff + v] = c;
        }
      }

      const diff = new Int8Array(K * K);
      for (let u = 0; u < K; u++) {
        const uOff = u * K;
        for (let v = 0; v < K; v++) {
          diff[uOff + v] = cross[uOff + v] - cross[v * K + u];
        }
      }

      for (let pass = 0; pass < K * 2; pass++) {
        let swappedInPass = false;
        for (let i = 0; i < K; i++) {
          for (let j = i + 1; j < K; j++) {
            const tA = tracks[i];
            const tB = tracks[j];
            if (tA === tB) continue;
            const tLo = tA < tB ? tA : tB;
            const tHi = tA < tB ? tB : tA;
            const u = trackToEdge[tLo];
            const v = trackToEdge[tHi];
            const uOff = u * K;
            const vOff = v * K;
            let delta = diff[uOff + v];
            for (let t = tLo + 1; t < tHi; t++) {
              const w = trackToEdge[t];
              delta += diff[uOff + w] - diff[vOff + w];
            }
            if (delta < 0) {
              tracks[u] = tHi;
              tracks[v] = tLo;
              trackToEdge[tLo] = v;
              trackToEdge[tHi] = u;
              swappedInPass = true;
            }
          }
        }
        if (!swappedInPass) break;
      }

      for (let u = 0; u < K; u++) {
        edgeTracks.set(verticalEdges[u], tracks[u]);
      }
    }

    // Rule 11b: Guaranteed Horizontal Clearance (No overlap between opposing source and target segments)
    if (K > 1) {
      const conflicts11b = [];
      for (let i = 0; i < K; i++) {
        const e1 = verticalEdges[i];
        const sY1 = e1._sY;
        const eY1 = e1._eY;
        for (let j = i + 1; j < K; j++) {
          const e2 = verticalEdges[j];
          const c1 = Math.abs(sY1 - e2._eY) < 8;
          const c2 = Math.abs(e2._sY - eY1) < 8;
          if (c1 || c2) {
            conflicts11b.push([e1, e2, c1, c2]);
          }
        }
      }

      if (conflicts11b.length > 0) {
        for (let pass = 0; pass < K; pass++) {
          let swapped = false;
          for (let k = 0; k < conflicts11b.length; k++) {
            const [e1, e2, c1, c2] = conflicts11b[k];
            if (c1) {
              const t1 = edgeTracks.get(e1);
              const t2 = edgeTracks.get(e2);
              // Source segment e1 must turn before target segment e2: cX(e1) < cX(e2) => t1 > t2
              if (t1 < t2) {
                edgeTracks.set(e1, t2);
                edgeTracks.set(e2, t1);
                swapped = true;
              }
            }
            if (c2) {
              const t1 = edgeTracks.get(e1);
              const t2 = edgeTracks.get(e2);
              // Source segment e2 must turn before target segment e1: cX(e2) < cX(e1) => t2 > t1
              if (t2 < t1) {
                edgeTracks.set(e1, t2);
                edgeTracks.set(e2, t1);
                swapped = true;
              }
            }
          }
          if (!swapped) break;
        }
      }
    }

    const safeZone = Math.max(0, (minL - maxR) / 2 - 10);
    const actualSpacing = K > 1
      ? Math.min(CHANNEL_SPACING, (safeZone * 2) / (K - 1))
      : CHANNEL_SPACING;

    for (let i = 0; i < K; i++) {
      const e = verticalEdges[i];
      const t = edgeTracks.get(e);
      const off = ((K - 1) * actualSpacing) / 2 - t * actualSpacing;
      e._cX = midX + off;
    }

    // Собираем все вертикальные сегменты в текущем зазоре для поиска пересечений
    const vSegments = [];
    for (let i = 0; i < gapEdges.length; i++) {
      const e = gapEdges[i];
      if (e._isHorizontal) e._cX = midX;
      const sR = rects[e.source];
      const tR = rects[e.target];
      const sY = e._sY;
      const eY = e._eY;
      e._finalSY = sY;
      e._finalEY = eY;
      e._sX = sR.right;
      e._eX = tR.left;
      e._isHorizontalFinal = Math.abs(sY - eY) < 2;
      if (!e._isHorizontalFinal) {
        vSegments.push({
          x: e._cX || (e._sX + e._eX) / 2,
          yMin: Math.min(sY, eY),
          yMax: Math.max(sY, eY),
          edge: e,
        });
      }
    }
    vSegments.sort((a, b) => a.x - b.x);

    for (let i = 0; i < gapEdges.length; i++) {
      const e = gapEdges[i];
      const sX = e._sX;
      const eX = e._eX;
      const sY = e._finalSY;
      const eY = e._finalEY;
      const isHorizontal = e._isHorizontalFinal;

      let path = `M ${sX} ${sY}`;
      if (isHorizontal) {
        path += drawHorizontalSegment(sX, eX, sY, e, vSegments, true);
        if (Math.abs(sY - eY) > 0.1) {
          path += ` L ${eX} ${eY}`;
        }
      } else {
        const breakX = e._cX || (sX + eX) / 2;
        path += drawHorizontalSegment(sX, breakX, sY, e, vSegments, true);
        path += ` L ${breakX} ${eY}`;
        path += drawHorizontalSegment(breakX, eX, eY, e, vSegments, true);
      }

      // Невидимая широкая зона клика + видимая линия ребра
      svgParts.push(
        `<path class="ln-edge-hit" d="${path}" fill="none" stroke="transparent" stroke-width="${EDGE_HIT_WIDTH}" stroke-linecap="round" stroke-linejoin="round" data-source="${e.source}" data-target="${e.target}"/>`,
        `<path class="ln-edge-line" d="${path}" fill="none" stroke="#94A3B8" stroke-width="2" data-source="${e.source}" data-target="${e.target}"/>`,
      );
    }
  }
  svg.innerHTML = svgParts.join("");

  svg.addEventListener("click", (e) => {
    const pathEl = e.target.closest("path");
    if (!pathEl || !svg.contains(pathEl)) return;
    if (!pathEl.dataset.source || !pathEl.dataset.target) return;
    e.stopPropagation();
    clearLineageHighlight();
    highlightLineageEdge(canvas, pathEl);
  });
}
