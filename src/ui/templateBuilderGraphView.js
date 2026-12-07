/* 
MODULE: src/ui/templateBuilderGraphView.js
ROLE: Интерактивный граф соединений (Graph View) для Генератора шаблонов.
      Отображает корневую таблицу (FROM) сверху и ветвящиеся дочерние таблицы с соединительными SVG-линиями,
      портами связей и возможностью быстрого переключения родительской таблицы в узле.
*/

import { getTableKey, getJoinStatus } from "../utils/sqlJoinInference.js";
import { renderTableFilterRow, attachTableFilterEvents } from "./tableFilterControl.js";

const GRAPH_TOOL_ICONS = {
  zoomOut: `<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
  zoomIn: `<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
  fit: `<svg viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 15v6h-6M3 9V3h6"/></svg>`,
};

let activeGraphPanCleanup = null;

/**
 * Возвращает координаты и размеры элемента относительно root в неискажённой системе (до CSS transform).
 */
export function getLocalRect(el, root) {
  let x = el.offsetLeft || 0;
  let y = el.offsetTop || 0;
  let p = el.offsetParent;
  while (p && p !== root && (!root || typeof root.contains !== "function" || root.contains(p))) {
    x += p.offsetLeft || 0;
    y += p.offsetTop || 0;
    p = p.offsetParent;
  }
  return {
    left: x,
    top: y,
    width: el.offsetWidth || 0,
    height: el.offsetHeight || 0,
    right: x + (el.offsetWidth || 0),
    bottom: y + (el.offsetHeight || 0),
  };
}

/**
 * Экранирует HTML-спецсимволы.
 */
function escapeHtml(str) {
  if (typeof str !== "string") return str == null ? "" : String(str);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getTableDescription(tableObj, catalogData) {
  if (!tableObj || !catalogData) return "";
  const dbData = catalogData[tableObj.db] || catalogData[tableObj.db?.toLowerCase()] || catalogData[tableObj.db?.toUpperCase()];
  if (!dbData) return "";
  const schemaData = dbData[tableObj.schema] || dbData[tableObj.schema?.toLowerCase()] || dbData[tableObj.schema?.toUpperCase()];
  if (!schemaData) return "";
  const tblData = schemaData[tableObj.table] || schemaData[tableObj.table?.toLowerCase()] || schemaData[tableObj.table?.toUpperCase()];
  return typeof tblData?.description === "string" ? tblData.description.trim() : "";
}

/**
 * Находит все ключи узлов, являющихся потомками (дети, внуки и т.д.) для заданного узла,
 * чтобы исключить их из списка выбора родителя (защита от циклов).
 * @param {string} nodeKey 
 * @param {Map<string, object>} nodesByKey 
 * @returns {Set<string>}
 */
function getDescendantKeys(nodeKey, nodesByKey) {
  const descendants = new Set();
  const queue = [nodeKey];
  while (queue.length > 0) {
    const curKey = queue.shift();
    const cur = nodesByKey.get(curKey);
    if (cur && Array.isArray(cur.children)) {
      for (const child of cur.children) {
        if (!descendants.has(child.key)) {
          descendants.add(child.key);
          queue.push(child.key);
        }
      }
    }
  }
  return descendants;
}

/**
 * Рекурсивно генерирует HTML для поддерева узлов графа.
 */
function renderGraphNodeBranch(node, context) {
  const { nodesByKey, baseKey, state, catalogData } = context;
  const isSimpleMode = state?.uiMode === "simple";
  const key = node.key;
  const isBase = node.isBase || key === baseKey;
  const t = node.table;
  const layer = (t.db || "dds").toLowerCase();
  const planItem = node.joinInfo;
  const sources = planItem?.availableSources || [];
  const missingTables = planItem?.missingTables || [];
  const bridgeSuggestions = planItem?.bridgeSuggestions || [];
  const hasChildren = Array.isArray(node.children) && node.children.length > 0;
  const tableDesc = isSimpleMode ? getTableDescription(t, catalogData) : "";

  // Допустимые родители
  const invalidParents = getDescendantKeys(key, nodesByKey);
  invalidParents.add(key);

  const eligibleParents = [];
  for (const [candKey, candNode] of nodesByKey.entries()) {
    if (!invalidParents.has(candKey)) {
      eligibleParents.push(candNode);
    }
  }

  const currentParentKey = node.parentKey || (planItem?.joinedWith ? getTableKey(planItem.joinedWith) : "");
  const parentNode = currentParentKey ? nodesByKey.get(currentParentKey) : null;
  const parentTableName = parentNode?.table?.table || planItem?.joinedWith?.table || "";
  const rawJoinType = (planItem?.joinType || "LEFT JOIN").toUpperCase();
  const joinTypeLabel = rawJoinType === "INNER JOIN" ? "JOIN" : rawJoinType;
  const activeCondition = (planItem?.condition || "").trim();
  const joinStatus = getJoinStatus(planItem, isBase);
  const cardStatusClass = joinStatus === "unresolved"
    ? "tb-graph-card--unresolved"
    : (joinStatus === "warning" ? "tb-graph-card--warning" : "");
  const portStatusClass = joinStatus === "unresolved"
    ? "tb-graph-port--error"
    : (joinStatus === "warning" ? "tb-graph-port--warning" : "");
  const portTitle = joinStatus === "unresolved"
    ? "Связь не найдена (TODO) — запрос не запустится без условия ON"
    : (joinStatus === "warning"
      ? "Требуется промежуточная таблица для корректного JOIN"
      : "Входное соединение (от родителя)");
  const condHasTodo = activeCondition.includes("/* TODO");
  const condPillClass = joinStatus === "unresolved"
    ? "tb-graph-condition-pill--error"
    : (joinStatus === "warning" && condHasTodo ? "tb-graph-condition-pill--warning" : "");
  const condBadgeLabel = joinStatus === "unresolved"
    ? `${joinTypeLabel} · НЕТ ON`
    : (joinStatus === "warning" && condHasTodo ? `${joinTypeLabel} · МОСТ` : joinTypeLabel);

  const renderBridgeAndMissingHtml = () => {
    if (bridgeSuggestions.length > 0) {
      return `
          <div class="tb-graph-bridge-list">
            ${bridgeSuggestions.map(b => {
      const bridgeNames = b.bridgeTables.map(m => m.table).join(" → ");
      const payloadJson = escapeHtml(JSON.stringify({
        parentKey: currentParentKey,
        childKey: key,
        bridgeTables: b.bridgeTables.map(m => ({ db: m.db, schema: m.schema, table: m.table })),
        sourceMart: b.sourceMart || null
      }));
      const martText = b.sourceMart
        ? `из ${b.sourceMart}`
        : (b.stepSources && b.stepSources.length > 0 ? `из ${b.stepSources[0]}` : "");
      const tagTitle = martText ? `${b.previewChain} (${martText})` : b.previewChain;
      return `
                <div class="tb-graph-missing-row tb-graph-missing-row--bridge">
                  <span class="tb-graph-missing-tag" title="${escapeHtml(tagTitle)}">⚠️ Через: ${escapeHtml(bridgeNames)}</span>
                  <button type="button" class="tb-btn-add-missing tb-btn-add-missing--compact tb-btn-insert-bridge"
                          data-bridge-payload="${payloadJson}"
                          title="Вставить ${escapeHtml(bridgeNames)} между родителем и ${escapeHtml(t.table)}">
                    + Добавить промежуточную таблицу
                  </button>
                </div>
              `;
    }).join("")}
          </div>
        `;
    }
    if (missingTables.length > 0) {
      return `
          <div class="tb-graph-missing-row tb-graph-missing-row--bridge">
            <span class="tb-graph-missing-tag" title="В условии используется промежуточная таблица">⚠️ ${missingTables.map(m => m.table).join(", ")}</span>
            <button type="button" class="tb-btn-add-missing tb-btn-add-missing--compact" 
                    data-db="${escapeHtml(missingTables[0].db)}" data-schema="${escapeHtml(missingTables[0].schema)}" data-table="${escapeHtml(missingTables[0].table)}"
                    data-parent-key="${escapeHtml(currentParentKey)}" data-child-key="${escapeHtml(key)}"
                    data-source-mart="${escapeHtml(planItem?.sourceMart || '')}"
                    title="Вставить ${escapeHtml(missingTables[0].table)} между родителем и ${escapeHtml(t.table)}">
              + Добавить промежуточную таблицу
            </button>
          </div>
        `;
    }
    return "";
  };

  let html = `
    <div class="tb-graph-branch ${isBase ? 'tb-graph-branch--root' : ''}" data-branch-key="${escapeHtml(key)}">
      <div class="tb-graph-node-wrapper">
        <div class="tb-graph-card ${isBase ? 'tb-graph-card--base' : ''} ${isSimpleMode ? 'tb-graph-card--simple' : ''} ${cardStatusClass}" 
             id="tb-gnode-${escapeHtml(key.replace(/[^a-zA-Z0-9_]/g, '_'))}"
             data-key="${escapeHtml(key)}"
             data-table-name="${escapeHtml(t.table)}">
          
          ${!isBase ? `<div class="tb-graph-port tb-graph-port--top ${portStatusClass}" title="${escapeHtml(portTitle)}"></div>` : ''}

          <div class="tb-graph-card-header" ${!isBase && !isSimpleMode ? `draggable="true" data-drag-node-key="${escapeHtml(key)}" title="Потяните за шапку на другую карточку, чтобы перепривязать связь"` : ''}>
            <div class="tb-graph-card-meta">
              <div class="tb-graph-card-left">
                <span class="tb-layer-badge tb-layer-badge--${escapeHtml(layer)}">${escapeHtml(layer.toUpperCase())}</span>
                ${isSimpleMode
                  ? (isBase ? `<span class="tb-simple-base-badge" title="Основная таблица запроса (FROM)">Основная</span>` : '')
                  : `<span class="tb-graph-schema">${escapeHtml(t.schema)}</span>${node.alias ? `<span class="tb-alias-pill" title="SQL-алиас">${escapeHtml(node.alias)}</span>` : ''}`}
              </div>
              <div class="tb-graph-card-right">
                ${!isSimpleMode ? `
                <button type="button" class="tb-btn-base ${isBase ? 'active' : ''}" 
                        data-action="set-base" data-key="${escapeHtml(key)}"
                        title="${isBase ? 'Базовая таблица (FROM)' : 'Сделать базовой таблицей (FROM)'}">
                  ${isBase ? '★ FROM' : 'Сделать FROM'}
                </button>` : ''}
                <button type="button" class="tb-btn-remove" 
                        data-action="remove-table" data-key="${escapeHtml(key)}"
                        title="Удалить из шаблона">
                  ✕
                </button>
              </div>
            </div>
            <div class="tb-graph-card-title-row">
              <strong class="tb-graph-table" title="${escapeHtml(t.db)}.${escapeHtml(t.schema)}.${escapeHtml(t.table)}">${escapeHtml(t.table)}</strong>
              ${joinStatus === "unresolved" ? `<span class="tb-join-status-badge tb-join-status-badge--error" title="Условие ON не найдено — скрипт без правки не запустится">Нет связи</span>` : (joinStatus === "warning" ? `<span class="tb-join-status-badge tb-join-status-badge--warning" title="Для запуска требуется промежуточная таблица">Нужен мост</span>` : '')}
            </div>
            ${tableDesc ? `<div class="tb-graph-desc" title="${escapeHtml(tableDesc)}">${escapeHtml(tableDesc)}</div>` : ''}
          </div>
  `;

  if (isSimpleMode) {
    const activeFilterText = (state?.userTableFilters?.[key] || "").trim();
    const hasBridgeOrMissing = bridgeSuggestions.length > 0 || missingTables.length > 0;
    const needsBody = !isBase || Boolean(activeFilterText);

    if (needsBody) {
      html += `<div class="tb-graph-card-body tb-graph-card-body--simple">`;
      if (!isBase) {
        if (joinStatus === "ok") {
          html += `
            <div class="tb-simple-join-ok" title="${escapeHtml(joinTypeLabel)} ON ${escapeHtml(activeCondition)}">
              <span class="tb-simple-join-check" aria-hidden="true">✓</span>
              <span>Связана${parentTableName ? ` с <strong>${escapeHtml(parentTableName)}</strong>` : ''}</span>
            </div>
          `;
        } else if (joinStatus === "warning" && hasBridgeOrMissing) {
          html += renderBridgeAndMissingHtml();
        } else {
          html += `
            <div class="tb-graph-fallback-hint tb-graph-fallback-hint--error" role="alert">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
              </svg>
              <span>Связь с таблицей автоматически не найдена</span>
            </div>
            ${hasBridgeOrMissing ? renderBridgeAndMissingHtml() : ''}
            <button type="button" class="tb-simple-expert-link" data-action="switch-to-expert" data-key="${escapeHtml(key)}">
              Настроить связь вручную (Эксперт) →
            </button>
          `;
        }
      }
      if (activeFilterText) {
        html += `<div class="tb-simple-filter-pill" title="${escapeHtml(activeFilterText)}">Фильтр: <code>${escapeHtml(activeFilterText)}</code></div>`;
      }
      html += `</div>`;
    }
  } else if (!isBase) {
    html += `
      <div class="tb-graph-card-body">
        ${activeCondition ? `
          <div class="tb-graph-condition-pill ${condPillClass}" title="${escapeHtml(joinTypeLabel)} ON ${escapeHtml(activeCondition)}">
            <span class="tb-graph-join-type">${escapeHtml(condBadgeLabel)}</span>
            <code class="tb-graph-condition-code">${escapeHtml(activeCondition)}</code>
          </div>
        ` : ''}

        <div class="tb-graph-parent-row">
          <label class="tb-graph-label">Соединить с:</label>
          <select class="tb-graph-parent-select" data-key="${escapeHtml(key)}">
            ${eligibleParents.map(p => {
      const isSelected = p.key === currentParentKey;
      const pLayer = (p.table.db || "").toUpperCase();
      const pFrom = p.isBase ? " (★ FROM)" : "";
      return `<option value="${escapeHtml(p.key)}" ${isSelected ? 'selected' : ''}>
                ${escapeHtml(p.table.table)} [${escapeHtml(pLayer)}]${pFrom} (${escapeHtml(p.alias)})
              </option>`;
    }).join("")}
          </select>
        </div>

        ${sources.length > 0 ? `
          <div class="tb-graph-source-row">
            <label class="tb-graph-label">Связь:</label>
            <select class="tb-graph-source-select" data-key="${escapeHtml(key)}">
              ${sources.map(s => {
      const optTitle = escapeHtml(s.rawCondition || s.label);
      const optText = `${s.isDefault ? '★ ' : ''}${escapeHtml(s.label)} [${escapeHtml(s.statusTag)}]`;
      return `<option value="${escapeHtml(s.id)}" ${s.isSelected ? 'selected' : ''} title="${optTitle}">${optText}</option>`;
    }).join("")}
            </select>
          </div>
        ` : (bridgeSuggestions.length === 0 ? `
          <div class="tb-graph-fallback-hint tb-graph-fallback-hint--error" role="alert">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
              <line x1="12" y1="9" x2="12" y2="13"></line>
              <line x1="12" y1="17" x2="12.01" y2="17"></line>
            </svg>
            <span><strong>Связь не найдена</strong> — без условия <code>ON</code> скрипт в таком виде не запустится</span>
          </div>
  ` : '')}

        ${renderBridgeAndMissingHtml()}

        ${renderTableFilterRow({ key, alias: node.alias, table: t, state, catalogData, compact: true }) || `
          <button type="button" class="tb-graph-filter-trigger" data-action="toggle-filter" data-key="${escapeHtml(key)}" title="Добавить WHERE-фильтр на эту таблицу">
            <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2">
              <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
            </svg>
            <span>+ Фильтр (WHERE)</span>
          </button>
        `}
      </div>
  `;
  } else {
    const baseFilterHtml = renderTableFilterRow({ key, alias: node.alias, table: t, state, catalogData, compact: true });
    html += baseFilterHtml
      ? `<div class="tb-graph-card-body tb-graph-card-body--base-filter">${baseFilterHtml}</div>`
      : `
        <button type="button" class="tb-graph-filter-trigger tb-graph-filter-trigger--base" data-action="toggle-filter" data-key="${escapeHtml(key)}" title="Добавить WHERE-фильтр на базовую таблицу FROM">
          <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2">
            <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
          </svg>
          <span>+ Фильтр (WHERE)</span>
        </button>
      `;
  }

  html += `
          ${hasChildren ? `<div class="tb-graph-port tb-graph-port--bottom" title="Выходные соединения к дочерним таблицам"></div>` : ''}
        </div> <!-- .tb-graph-card -->
      </div> <!-- .tb-graph-node-wrapper -->
  `;

  // Рекурсивный рендер дочерних веток
  if (hasChildren) {
    html += `<div class="tb-graph-children">`;
    for (const child of node.children) {
      html += renderGraphNodeBranch(child, context);
    }
    html += `</div>`;
  }

  html += `</div> <!-- .tb-graph-branch -->`;
  return html;
}

/**
 * Рендерит интерактивный граф связей (Вариант 2: Graph View).
 * @param {HTMLElement} container - DOM-контейнер для вставки
 * @param {object} params - параметры и колбэки
 */
export function renderGraphView(container, params) {
  if (!container) return;

  const {
    tables = [],
    plan = null,
    tree = null,
    catalogData = null,
    state = {},
    viewTransform = state.graphViewTransform || { scale: 1, tx: 0, ty: 0, initialized: false },
    onSetParent,
    onSetSource,
    onSetBase,
    onRemove,
    onAddMissing,
    onInsertBridge,
    onToggleFilter,
    onChangeFilter,
    onClearFilter,
    onSwitchToExpert
  } = params;

  if (!tree || !tree.root) {
    if (typeof activeGraphPanCleanup === "function") {
      activeGraphPanCleanup();
      activeGraphPanCleanup = null;
    }
    container.innerHTML = `<div class="tb-graph-empty">Нет данных для отображения графа</div>`;
    return;
  }

  const { root, nodesByKey } = tree;
  const baseKey = state.baseTableKey;
  const isSimpleMode = state?.uiMode === "simple";
  const headerHintText = isSimpleMode
    ? "Простой режим: перетащите таблицы из меню слева или добавьте их со страницы таблицы — связи подбираются автоматически."
    : "Граф соединений: перетащите таблицу из сайдбара на карточку (или карточку за шапку на другую), чтобы прикрепить связь к нужному узлу.";

  let html = `
    <div class="tb-graph-view-container" id="tb-graph-view-container">
      <div class="tb-graph-header-hint">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="18" cy="5" r="3"></circle>
          <circle cx="6" cy="12" r="3"></circle>
          <circle cx="18" cy="19" r="3"></circle>
          <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
          <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
        </svg>
        <span>${headerHintText}</span>
      </div>

      <div class="tb-graph-stage">
        <div class="lineage-toolbar tb-graph-toolbar" role="toolbar" aria-label="Масштабирование графа">
          <button type="button" class="ln-tool-btn" data-tool="zoom-out" title="Уменьшить">${GRAPH_TOOL_ICONS.zoomOut}</button>
          <button type="button" class="ln-tool-btn" data-tool="zoom-in" title="Увеличить">${GRAPH_TOOL_ICONS.zoomIn}</button>
          <button type="button" class="ln-tool-btn" data-tool="fit" title="Вписать экран">${GRAPH_TOOL_ICONS.fit}</button>
        </div>

        <div class="tb-graph-viewport" id="tb-graph-viewport">
          <div class="tb-graph-content" id="tb-graph-content">
            <div class="tb-graph-canvas" id="tb-graph-canvas">
              <!-- SVG-холст для соединительных стрелок -->
              <svg class="tb-graph-svg-canvas" id="tb-graph-svg-canvas">
                <defs>
                  <marker id="tb-graph-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#1a73e8"></path>
                  </marker>
                  <marker id="tb-graph-arrow-error" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#ef4444"></path>
                  </marker>
                  <marker id="tb-graph-arrow-warning" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#f59e0b"></path>
                  </marker>
                </defs>
                <g id="tb-graph-svg-edges"></g>
              </svg>

              <div class="tb-graph-tree-root">
                ${renderGraphNodeBranch(root, { nodesByKey, baseKey, state, catalogData })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  container.innerHTML = html;

  // Навешиваем обработчики кликов и селектов
  attachGraphEvents(container, {
    tree,
    catalogData,
    onSetParent,
    onSetSource,
    onSetBase,
    onRemove,
    onAddMissing,
    onInsertBridge,
    onToggleFilter,
    onChangeFilter,
    onClearFilter,
    onSwitchToExpert
  });

  // Инициализируем Pan & Zoom (аналогично Lineage)
  const panZoomCtrl = initGraphPanAndZoom(container, viewTransform);

  // Запускаем отрисовку SVG-линий связей
  scheduleGraphLinesRedraw(container, tree, viewTransform, panZoomCtrl);
}

/**
 * Инициализация Pan & Zoom и кнопок масштабирования (аналогично Table/Column Lineage).
 */
function initGraphPanAndZoom(container, viewTransform) {
  if (typeof activeGraphPanCleanup === "function") {
    activeGraphPanCleanup();
    activeGraphPanCleanup = null;
  }

  const viewport = container.querySelector("#tb-graph-viewport");
  const content = container.querySelector("#tb-graph-content");
  const canvas = container.querySelector("#tb-graph-canvas");
  if (!viewport || !content || !canvas) return null;

  const applyTransform = (smooth = false) => {
    content.style.transition = smooth ? "transform 0.1s ease-out" : "none";
    content.style.transform = `translate(${viewTransform.tx}px, ${viewTransform.ty}px) scale(${viewTransform.scale})`;
  };

  applyTransform(false);

  const zoomAtPoint = (nextScale, anchorX, anchorY, smooth = true) => {
    const clamped = Math.max(0.1, Math.min(4, nextScale));
    const prevScale = viewTransform.scale || 1;
    viewTransform.tx = anchorX - (anchorX - viewTransform.tx) * (clamped / prevScale);
    viewTransform.ty = anchorY - (anchorY - viewTransform.ty) * (clamped / prevScale);
    viewTransform.scale = clamped;
    viewTransform.initialized = true;
    applyTransform(smooth);
  };

  const fitToViewport = (smooth = true) => {
    const pad = 40;
    const sw = canvas.offsetWidth || canvas.scrollWidth;
    const sh = canvas.offsetHeight || canvas.scrollHeight;
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (!sw || !sh || !vw || !vh) return;
    const newScale = Math.max(0.1, Math.min((vw - pad) / sw, (vh - pad) / sh, 1));
    viewTransform.scale = newScale;
    viewTransform.tx = (vw - sw * newScale) / 2;
    viewTransform.ty = (vh - sh * newScale) / 2;
    viewTransform.initialized = true;
    applyTransform(smooth);
  };

  const onWheel = (e) => {
    e.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    zoomAtPoint(viewTransform.scale * factor, mouseX, mouseY, true);
  };
  viewport.addEventListener("wheel", onWheel, { passive: false });

  let isPanning = false;
  let startX = 0;
  let startY = 0;

  const stopPanning = () => {
    if (!isPanning) return;
    isPanning = false;
    viewport.classList.remove("is-panning");
  };

  const onMouseDown = (e) => {
    if (e.button !== 0) return;
    if (
      e.target.closest(
        "button, select, input, textarea, a, label, [draggable='true'], .tb-graph-condition-pill, .tb-filter-row, .tb-filter-suggest, .lineage-toolbar"
      )
    ) {
      return;
    }
    isPanning = true;
    startX = e.clientX - viewTransform.tx;
    startY = e.clientY - viewTransform.ty;
    viewport.classList.add("is-panning");
    content.style.transition = "none";
  };

  const onMouseMove = (e) => {
    if (!isPanning) return;
    viewTransform.tx = e.clientX - startX;
    viewTransform.ty = e.clientY - startY;
    viewTransform.initialized = true;
    applyTransform(false);
  };

  viewport.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", stopPanning);
  window.addEventListener("blur", stopPanning);

  container.querySelectorAll(".tb-graph-toolbar .ln-tool-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.tool;
      if (tool === "zoom-in") {
        zoomAtPoint(viewTransform.scale * 1.25, viewport.clientWidth / 2, viewport.clientHeight / 2, true);
      } else if (tool === "zoom-out") {
        zoomAtPoint(viewTransform.scale * 0.8, viewport.clientWidth / 2, viewport.clientHeight / 2, true);
      } else if (tool === "fit") {
        fitToViewport(true);
      }
    });
  });

  activeGraphPanCleanup = () => {
    stopPanning();
    viewport.removeEventListener("wheel", onWheel);
    viewport.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", stopPanning);
    window.removeEventListener("blur", stopPanning);
  };

  return { applyTransform, viewport, canvas };
}

function attachGraphEvents(container, callbacks) {
  const { tree, catalogData, onSetParent, onSetSource, onSetBase, onRemove, onAddMissing, onInsertBridge, onToggleFilter, onChangeFilter, onClearFilter, onSwitchToExpert } = callbacks;

  container.querySelectorAll(".tb-graph-parent-select").forEach(sel => {
    sel.addEventListener("change", () => {
      const key = sel.getAttribute("data-key");
      const parentKey = sel.value;
      if (onSetParent) onSetParent(key, parentKey);
    });
  });

  container.querySelectorAll(".tb-graph-source-select").forEach(sel => {
    sel.addEventListener("change", () => {
      const key = sel.getAttribute("data-key");
      const sourceId = sel.value;
      if (onSetSource) onSetSource(key, sourceId);
    });
  });

  container.querySelectorAll('button[data-action="set-base"]').forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-key");
      if (onSetBase) onSetBase(key);
    });
  });

  container.querySelectorAll('button[data-action="remove-table"]').forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-key");
      if (onRemove) onRemove(key);
    });
  });

  container.querySelectorAll('button[data-action="switch-to-expert"]').forEach(btn => {
    btn.addEventListener("click", () => {
      if (onSwitchToExpert) onSwitchToExpert();
    });
  });

  container.querySelectorAll(".tb-btn-insert-bridge").forEach(btn => {
    btn.addEventListener("click", () => {
      const raw = btn.getAttribute("data-bridge-payload");
      if (raw && onInsertBridge) {
        try {
          onInsertBridge(JSON.parse(raw));
        } catch (e) {
          console.error("Failed to parse bridge payload:", e);
        }
      }
    });
  });

  container.querySelectorAll(".tb-btn-add-missing:not(.tb-btn-insert-bridge)").forEach(btn => {
    btn.addEventListener("click", () => {
      const db = btn.getAttribute("data-db");
      const schema = btn.getAttribute("data-schema");
      const table = btn.getAttribute("data-table");
      const parentKey = btn.getAttribute("data-parent-key");
      const childKey = btn.getAttribute("data-child-key");
      const sourceMart = btn.getAttribute("data-source-mart") || null;
      if (onAddMissing) onAddMissing(db, schema, table, { parentKey, childKey, sourceMart });
    });
  });

  attachTableFilterEvents(container, { onToggleFilter, onChangeFilter, onClearFilter, tree, catalogData });
}

/**
 * Отрисовывает SVG-кривые между родительскими и дочерними узлами.
 */
export function drawGraphEdges(container, tree) {
  if (!container || !tree || !tree.flatTreeList) return;
  const canvas = container.querySelector("#tb-graph-canvas") || container.querySelector("#tb-graph-viewport");
  const svg = container.querySelector("#tb-graph-svg-canvas");
  const edgesGroup = container.querySelector("#tb-graph-svg-edges");
  if (!canvas || !svg || !edgesGroup) return;

  const svgWidth = Math.max(canvas.scrollWidth || 0, canvas.offsetWidth || 0);
  const svgHeight = Math.max(canvas.scrollHeight || 0, canvas.offsetHeight || 0);
  if (svgWidth > 0) svg.setAttribute("width", String(svgWidth));
  if (svgHeight > 0) svg.setAttribute("height", String(svgHeight));

  let edgesHtml = "";

  for (const node of tree.flatTreeList) {
    if (node.isBase || !node.parentKey) continue;

    const parentId = `tb-gnode-${node.parentKey.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const childId = `tb-gnode-${node.key.replace(/[^a-zA-Z0-9_]/g, '_')}`;

    const parentEl = canvas.querySelector(`#${parentId}`);
    const childEl = canvas.querySelector(`#${childId}`);

    if (!parentEl || !childEl) continue;

    const pRect = getLocalRect(parentEl, canvas);
    const cRect = getLocalRect(childEl, canvas);

    // Координаты нижнего центра родителя
    const x1 = pRect.left + pRect.width / 2;
    const y1 = pRect.bottom;

    // Координаты верхнего центра потомка
    const x2 = cRect.left + cRect.width / 2;
    const y2 = cRect.top;

    // Гладкая кубическая кривая Безье
    const deltaY = Math.max(20, Math.abs(y2 - y1) * 0.5);
    const cp1Y = y1 + deltaY;
    const cp2Y = y2 - deltaY;

    const d = `M ${x1} ${y1} C ${x1} ${cp1Y}, ${x2} ${cp2Y}, ${x2} ${y2}`;
    const joinStatus = getJoinStatus(node.joinInfo, node.isBase);
    const edgeClass = joinStatus === "unresolved"
      ? "tb-graph-edge-path tb-graph-edge-path--unresolved"
      : (joinStatus === "warning" ? "tb-graph-edge-path tb-graph-edge-path--warning" : "tb-graph-edge-path");
    const strokeColor = joinStatus === "unresolved"
      ? "#ef4444"
      : (joinStatus === "warning" ? "#f59e0b" : "#1a73e8");
    const markerId = joinStatus === "unresolved"
      ? "tb-graph-arrow-error"
      : (joinStatus === "warning" ? "tb-graph-arrow-warning" : "tb-graph-arrow");
    const dashAttr = joinStatus !== "ok" ? `stroke-dasharray="6 4"` : "";

    edgesHtml += `
      <path class="${edgeClass}"
            d="${d}"
            fill="none"
            stroke="${strokeColor}"
            stroke-width="2.5"
            ${dashAttr}
            marker-end="url(#${markerId})" />
    `;
  }

  edgesGroup.innerHTML = edgesHtml;
}

function scheduleGraphLinesRedraw(container, tree, viewTransform = null, panZoomCtrl = null) {
  requestAnimationFrame(() => {
    if (viewTransform && !viewTransform.initialized && panZoomCtrl) {
      const { viewport, canvas, applyTransform } = panZoomCtrl;
      const vw = viewport.clientWidth;
      const sw = canvas.offsetWidth || canvas.scrollWidth;
      if (vw > 0 && sw > 0) {
        viewTransform.tx = sw > vw ? (vw - sw) / 2 : 0;
        viewTransform.ty = 0;
        viewTransform.initialized = true;
        applyTransform(false);
      }
    }
    drawGraphEdges(container, tree);
    // Повторный прогон после возможного reflow шрифтов
    setTimeout(() => drawGraphEdges(container, tree), 80);
  });
}

