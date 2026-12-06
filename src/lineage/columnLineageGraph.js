/*
MODULE: src/lineage/columnLineageGraph.js
ROLE: Построение графа зависимостей и трассировка lineage-цепочек.

Содержит:
- getSources         — нормализация записи column_lineage к массиву источников
- buildLayersMap     — построение карты слоёв (tableId → depth) обходом upstream/downstream
- traceLineage       — трассировка подсвечиваемых колонок и линий от заданной колонки
- calcColumnEdgeCounts — подсчёт входящих/исходящих рёбер для каждой колонки (для адаптивных размеров)

Чистая логика: нет DOM, нет SVG, нет HTML.
*/

/**
 * Нормализует запись column_lineage к массиву источников.
 * Поддерживает оба формата:
 *   - старый: [ { source_table, source_column }, ... ]
 *   - новый:  { expression: "...", sources: [...] }
 *
 * @param {*} entry
 * @returns {Array<{source_table: string, source_column: string}>}
 */
export function getSources(entry) {
  if (!entry) return [];
  if (Array.isArray(entry)) return entry;
  if (typeof entry === "object" && Array.isArray(entry.sources)) return entry.sources;
  return [];
}

/**
 * Вычисляет направленные глубины от startId по заданному направлению ("upstream" или "downstream").
 * Использует итеративный 3-цветный DFS для безопасного отсечения циклов (back-edges)
 * и однократный топологический проход в обратном post-order за O(V + E).
 *
 * @param {string} startId
 * @param {"upstream"|"downstream"} dir
 * @param {number} step - -1 для upstream, +1 для downstream
 * @param {Function} getTableInfo
 * @returns {Map<string, number>}
 */
function computeDirectedDepths(startId, dir, step, getTableInfo) {
  // color: 0 = не посещён, 1 = в текущем стеке (серый), 2 = завершён (чёрный)
  const color = new Map();
  const dagEdges = new Map();
  const postOrder = [];

  const getNeighbors = (id) => {
    const info = getTableInfo(id);
    const list = info && info.lineage && info.lineage[dir];
    return Array.isArray(list) ? list : [];
  };

  color.set(startId, 1);
  dagEdges.set(startId, []);
  const stack = [{ id: startId, neighbors: getNeighbors(startId), idx: 0 }];

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.idx < top.neighbors.length) {
      const nextId = top.neighbors[top.idx++];
      if (!nextId || nextId === top.id) continue;
      const c = color.get(nextId) || 0;
      if (c === 1) {
        // Back-edge (цикл между таблицами) — пропускаем, чтобы граф оставался DAG
        continue;
      }
      dagEdges.get(top.id).push(nextId);
      if (c === 0) {
        color.set(nextId, 1);
        dagEdges.set(nextId, []);
        stack.push({ id: nextId, neighbors: getNeighbors(nextId), idx: 0 });
      }
    } else {
      color.set(top.id, 2);
      postOrder.push(top.id);
      stack.pop();
    }
  }

  // Обратный postOrder — топологический порядок DAG от startId
  const depths = new Map();
  depths.set(startId, 0);
  for (let i = postOrder.length - 1; i >= 0; i--) {
    const u = postOrder[i];
    const d = depths.get(u);
    if (d === undefined) continue;
    const nextDepth = d + step;
    const outs = dagEdges.get(u);
    if (!outs) continue;
    for (let j = 0; j < outs.length; j++) {
      const v = outs[j];
      const prev = depths.get(v);
      if (prev === undefined || (step < 0 ? prev > nextDepth : prev < nextDepth)) {
        depths.set(v, nextDepth);
      }
    }
  }

  return depths;
}

/**
 * Строит карту слоёв: tableId → depth (целое число).
 * Центральная таблица получает depth=0, upstream — отрицательные, downstream — положительные.
 *
 * @param {string} centerTableId - полный ID центральной таблицы "db.schema.name"
 * @param {Function} getTableInfo - (fullId) => tableInfo | null
 * @returns {Map<string, number>} layersMap
 */
export function buildLayersMap(centerTableId, getTableInfo) {
  const layersMap = new Map();
  layersMap.set(centerTableId, 0);

  const upDepths = computeDirectedDepths(centerTableId, "upstream", -1, getTableInfo);
  upDepths.forEach((depth, id) => {
    if (id !== centerTableId) {
      layersMap.set(id, depth);
    }
  });

  const downDepths = computeDirectedDepths(centerTableId, "downstream", 1, getTableInfo);
  downDepths.forEach((depth, id) => {
    if (id !== centerTableId && (!layersMap.has(id) || layersMap.get(id) < depth)) {
      layersMap.set(id, depth);
    }
  });

  return layersMap;
}

/**
 * Трассирует lineage-цепочку от заданной колонки — определяет,
 * какие колонки и линии должны быть подсвечены.
 *
 * Помимо метаданных column_lineage учитывает временные рёбра проброса
 * (фичи «Протянуть колонку» / «Протянуть таблицу»): копия подсвечивается
 * вместе с родительской колонкой, ребро проброса — с обоими концами.
 *
 * @param {string} startTableId - полный ID таблицы "db.schema.name"
 * @param {string} startColName - имя колонки (нижний регистр)
 * @param {Set<string>} displayedTables - множество всех отображаемых tableId
 * @param {Function} getTableInfo - (fullId) => tableInfo | null
 * @param {Array<{parentTableId: string, childTableId: string, columnName: string, childColumnName?: string}>} [propagationEdges] - рёбра проброса текущей вкладки
 * @returns {{ highlightedCols: Set<string>, highlightedLines: Set<string> }}
 */
export function traceLineage(startTableId, startColName, displayedTables, getTableInfo, propagationEdges) {
  const highlightedCols = new Set();
  const highlightedLines = new Set();

  // Предварительная индексация column_lineage и обратного графа по displayedTables за один проход
  const upstreamByTableCol = new Map();
  const downstreamAdj = new Map();

  displayedTables.forEach((tId) => {
    const tInfo = getTableInfo(tId);
    if (!tInfo || !tInfo.column_lineage) return;

    const colMap = new Map();
    upstreamByTableCol.set(tId, colMap);

    Object.entries(tInfo.column_lineage).forEach(([targetCol, entry]) => {
      const targetColLower = targetCol.toLowerCase();
      const sources = getSources(entry);
      const existing = colMap.get(targetColLower);
      colMap.set(targetColLower, existing ? existing.concat(sources) : sources);

      for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src || !src.source_table || src.source_column == null) continue;
        const srcTableId = src.source_table;
        if (!displayedTables.has(srcTableId)) continue;
        const srcColLower = String(src.source_column).toLowerCase();
        const adjKey = `${srcTableId}.${srcColLower}`;
        let list = downstreamAdj.get(adjKey);
        if (!list) {
          list = [];
          downstreamAdj.set(adjKey, list);
        }
        list.push({ targetTableId: tId, targetColLower });
      }
    });
  });

  const traceUpstream = (startTId, startCName) => {
    const queue = [{ tableId: startTId, colLower: startCName.toLowerCase() }];
    let qIdx = 0;
    while (qIdx < queue.length) {
      const { tableId, colLower } = queue[qIdx++];
      const colMap = upstreamByTableCol.get(tableId);
      if (!colMap) continue;
      const sources = colMap.get(colLower);
      if (!sources) continue;

      for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src || !src.source_table || src.source_column == null) continue;
        const srcTableId = src.source_table;
        if (!displayedTables.has(srcTableId)) continue;
        const srcColLower = String(src.source_column).toLowerCase();
        const srcColKey = `${srcTableId}.${srcColLower}`;
        const lineKey = `${srcColKey}->${tableId}.${colLower}`;
        highlightedLines.add(lineKey);

        if (!highlightedCols.has(srcColKey)) {
          highlightedCols.add(srcColKey);
          queue.push({ tableId: srcTableId, colLower: srcColLower });
        }
      }
    }
  };

  const traceDownstream = (startTId, startCName) => {
    const queue = [{ tableId: startTId, colLower: startCName.toLowerCase() }];
    let qIdx = 0;
    while (qIdx < queue.length) {
      const { tableId, colLower } = queue[qIdx++];
      const targets = downstreamAdj.get(`${tableId}.${colLower}`);
      if (!targets) continue;

      for (let i = 0; i < targets.length; i++) {
        const { targetTableId, targetColLower } = targets[i];
        const targetColKey = `${targetTableId}.${targetColLower}`;
        const lineKey = `${tableId}.${colLower}->${targetColKey}`;
        highlightedLines.add(lineKey);

        if (!highlightedCols.has(targetColKey)) {
          highlightedCols.add(targetColKey);
          queue.push({ tableId: targetTableId, colLower: targetColLower });
        }
      }
    }
  };

  const centerColKey = `${startTableId}.${startColName.toLowerCase()}`;
  highlightedCols.add(centerColKey);
  traceUpstream(startTableId, startColName.toLowerCase());
  traceDownstream(startTableId, startColName.toLowerCase());

  // ── Учёт рёбер проброса (Column/Table Propagation) ──────────────────────────
  // Фикспоинт-цикл: пока находятся новые пары «родитель ↔ копия», добавляем
  // колонки и рёбра проброса в подсветку и продолжаем от них обычную трассировку.
  if (Array.isArray(propagationEdges) && propagationEdges.length > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of propagationEdges) {
        if (!e || !e.parentTableId || !e.childTableId || !e.columnName) continue;

        const childColName = (e.childColumnName || e.columnName).toLowerCase();
        const parentColKey = `${e.parentTableId}.${e.columnName.toLowerCase()}`;
        const childColKey = `${e.childTableId}.${childColName}`;
        const propLineKey = `prop-${e.parentTableId}-${e.childTableId}-${e.columnName.toLowerCase()}`;

        if (!highlightedCols.has(parentColKey) && !highlightedCols.has(childColKey)) continue;

        if (!highlightedLines.has(propLineKey)) {
          highlightedLines.add(propLineKey);
          changed = true;
        }
        if (!highlightedCols.has(parentColKey)) {
          highlightedCols.add(parentColKey);
          changed = true;
          traceUpstream(e.parentTableId, e.columnName.toLowerCase());
        }
        if (!highlightedCols.has(childColKey)) {
          highlightedCols.add(childColKey);
          changed = true;
          traceDownstream(e.childTableId, childColName);
        }
      }
    }
  }

  return { highlightedCols, highlightedLines };
}

/**
 * Подсчитывает количество входящих и исходящих рёбер для каждой колонки.
 * Используется для расчёта адаптивной высоты (padding) ячеек колонок.
 *
 * @param {Set<string>} displayedTables
 * @param {Function} getTableInfo
 * @returns {{ columnSourceCounts: Object, columnTargetCounts: Object }}
 */
export function calcColumnEdgeCounts(displayedTables, getTableInfo) {
  const columnSourceCounts = {};
  const columnTargetCounts = {};

  displayedTables.forEach((targetTableId) => {
    const tInfo = getTableInfo(targetTableId);
    if (!tInfo || !tInfo.column_lineage) return;
    Object.entries(tInfo.column_lineage).forEach(([targetCol, entry]) => {
      const colKeyT = `${targetTableId}.${targetCol.toLowerCase()}`;
      getSources(entry).forEach((src) => {
        const sourceTableId = src.source_table;
        const sourceCol = src.source_column.toLowerCase();
        if (displayedTables.has(sourceTableId)) {
          const colKeyS = `${sourceTableId}.${sourceCol}`;
          columnSourceCounts[colKeyS] = (columnSourceCounts[colKeyS] || 0) + 1;
          columnTargetCounts[colKeyT] = (columnTargetCounts[colKeyT] || 0) + 1;
        }
      });
    });
  });

  return { columnSourceCounts, columnTargetCounts };
}
