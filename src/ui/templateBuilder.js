/* 
MODULE: src/ui/templateBuilder.js
ROLE: UI-компонент «Генератор шаблонов витрин» (Template Generator).
      Управляет состоянием конструктора, Drag & Drop приемом таблиц из боковой панели,
      интерактивным списком таблиц, генерацией и копированием SQL-скелета.
DESIGN: Полностью реактивное разделение State -> Render -> Actions для простого расширения.
*/

import {
  generateSqlTemplate,
  buildJoinPlan,
  buildHierarchyTree,
  getTableKey,
  canApplyTimelineSlicing,
  getTableColumnObjects,
  extractTimelineMasterKeyCols,
  resolveTimelineActiveTableKeys,
  TECHNICAL_COLUMN_NAMES
} from "../utils/sqlJoinInference.js";
import { copyText } from "../utils/helpers.js";
import { renderTreeCards } from "./templateBuilderTreeCards.js";
import { renderGraphView, drawGraphEdges } from "./templateBuilderGraphView.js";

// ============================================================================
// СОСТОЯНИЕ (State Store)
// ============================================================================

export const templateBuilderState = {
  isOpen: false,
  selectedTables: [], // Array<{ db, schema, table, fullId }>
  baseTableKey: null, // tableKey главной таблицы (FROM)
  userSelectedSources: {}, // Map<tableKey, sourceId> - пользовательский выбор источника связи
  userSelectedParents: {}, // Map<tableKey, parentTableKey> - пользовательский выбор родительской таблицы (ветвление JOIN)
  userTableFilters: {}, // Map<tableKey, string> - пользовательские WHERE-фильтры на таблицы
  expandedFilterKeys: {}, // Map<tableKey, boolean> - раскрытые строки фильтров в карточках
  viewMode: "graph", // "graph" (Граф соединений) | "tree" (Древовидный список)
  graphViewTransform: { scale: 1, tx: 0, ty: 0, initialized: false },
  defaultJoinType: "LEFT JOIN",
  enableTimelineSlicing: false, // Режим нарезки временных интервалов SCD2
  timelineAttributeMode: "all", // "all" (все поля) | "selected" (только выбранные поля)
  timelineSelectedColumns: {}, // Map<tableKey, Array<string>> - выбранные поля для нарезки
  timelineColumnFilter: "", // Строка быстрого поиска полей в Timeline Slicing
  timelineCollapsedTables: {}, // Map<tableKey, boolean> - свернутые секции таблиц в селекторе полей
  generatedSql: "",
  listeners: new Set(),

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  },

  notify() {
    for (const listener of this.listeners) {
      listener(this);
    }
  }
};

// Кеш узлов последнего построенного дерева для быстрой проверки циклов при Drag & Drop
let latestTreeNodesByKey = new Map();

/**
 * Проверяет, является ли candidateParentKey самой таблицей nodeKey или её потомком.
 */
function isHierarchyDescendant(candidateParentKey, nodeKey) {
  const cand = (candidateParentKey || "").toLowerCase();
  const node = (nodeKey || "").toLowerCase();
  if (!cand || !node) return false;
  if (cand === node) return true;

  if (latestTreeNodesByKey && latestTreeNodesByKey.has(node)) {
    const visited = new Set([node]);
    const queue = [latestTreeNodesByKey.get(node)];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const child of (cur?.children || [])) {
        if (child.key === cand) return true;
        if (!visited.has(child.key)) {
          visited.add(child.key);
          queue.push(child);
        }
      }
    }
    return false;
  }

  // Fallback по словарю userSelectedParents (например, при вызовах без DOM-рендера)
  let cur = cand;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const nextParent = templateBuilderState.userSelectedParents[cur]?.toLowerCase();
    if (!nextParent) break;
    if (nextParent === node) return true;
    cur = nextParent;
  }
  return false;
}

/**
 * Перепривязывает уже добавленную таблицу к выбранной карточке-родителю после Drag & Drop.
 */
function reassignTableParentViaDrop(nodeKey, tableName, targetParentKey) {
  const normKey = (nodeKey || "").toLowerCase();
  const normParent = (targetParentKey || "").toLowerCase();
  if (!normKey || !normParent) return false;

  if (normKey === templateBuilderState.baseTableKey) {
    showToast("Базовая таблица (★ FROM) не может быть дочерней — выберите другую базовую таблицу", "warning");
    return false;
  }

  if (isHierarchyDescendant(normParent, normKey)) {
    showToast("Нельзя прикрепить таблицу к самой себе или к своему потомку", "warning");
    return false;
  }

  const parentObj = templateBuilderState.selectedTables.find(t => getTableKey(t) === normParent);
  const parentLabel = parentObj ? parentObj.table : normParent;

  setTableParent(normKey, normParent);
  showToast(`Связь таблицы ${tableName} прикреплена к ${parentLabel}`, "success");
  return true;
}

// ============================================================================
// ДЕЙСТВИЯ (Actions)
// ============================================================================

/**
 * Добавляет таблицу в конструктор (при необходимости — сразу прикрепляя к parentKey).
 * @param {object} tableObj { db, schema, table }
 * @param {object} [options] { parentKey?: string }
 * @returns {boolean} true если добавлена/привязана, false при отмене
 */
export function addTableToBuilder(tableObj, options = {}) {
  if (!tableObj || !tableObj.table) return false;

  const key = getTableKey(tableObj);
  const parentKey = options?.parentKey ? options.parentKey.toLowerCase() : null;
  const exists = templateBuilderState.selectedTables.some(t => getTableKey(t) === key);
  if (exists) {
    if (parentKey) {
      return reassignTableParentViaDrop(key, tableObj.table, parentKey);
    }
    showToast(`Таблица ${tableObj.table} уже добавлена`, "warning");
    return false;
  }

  templateBuilderState.selectedTables.push({
    db: tableObj.db,
    schema: tableObj.schema,
    table: tableObj.table,
    fullId: `${tableObj.db}-${tableObj.schema}-${tableObj.table}`
  });

  // Если это первая таблица, делаем её базовой (FROM)
  let attachedParentLabel = null;
  if (templateBuilderState.selectedTables.length === 1) {
    templateBuilderState.baseTableKey = key;
  } else if (parentKey && parentKey !== key) {
    const parentObj = templateBuilderState.selectedTables.find(t => getTableKey(t) === parentKey);
    if (parentObj) {
      templateBuilderState.userSelectedParents[key] = parentKey;
      attachedParentLabel = parentObj.table;
    }
  }

  if (attachedParentLabel) {
    showToast(`Таблица ${tableObj.table} добавлена и прикреплена к ${attachedParentLabel}`, "success");
  } else {
    showToast(`Таблица ${tableObj.table} добавлена в шаблон`, "success");
  }

  // Если SQL уже был сгенерирован, обновляем его
  if (templateBuilderState.generatedSql) {
    generateTemplateSql();
  } else {
    templateBuilderState.notify();
  }

  return true;
}

/**
 * Удаляет таблицу из конструктора.
 * @param {string} tableKey 
 */
export function removeTableFromBuilder(tableKey) {
  const normKey = tableKey.toLowerCase();
  templateBuilderState.selectedTables = templateBuilderState.selectedTables.filter(
    t => getTableKey(t) !== normKey
  );
  delete templateBuilderState.userSelectedSources[normKey];
  delete templateBuilderState.userSelectedParents[normKey];
  delete templateBuilderState.userTableFilters[normKey];
  delete templateBuilderState.expandedFilterKeys[normKey];
  delete templateBuilderState.timelineSelectedColumns[normKey];
  delete templateBuilderState.timelineCollapsedTables[normKey];

  // Если у других таблиц удаляемая таблица была родителем, удаляем привязку
  for (const [k, p] of Object.entries(templateBuilderState.userSelectedParents)) {
    if (p === normKey) {
      delete templateBuilderState.userSelectedParents[k];
    }
  }

  if (templateBuilderState.baseTableKey === normKey) {
    templateBuilderState.baseTableKey = templateBuilderState.selectedTables.length > 0
      ? getTableKey(templateBuilderState.selectedTables[0])
      : null;
  }

  if (templateBuilderState.selectedTables.length === 0) {
    templateBuilderState.generatedSql = "";
    templateBuilderState.graphViewTransform = { scale: 1, tx: 0, ty: 0, initialized: false };
    templateBuilderState.notify();
  } else if (templateBuilderState.generatedSql) {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Устанавливает таблицу в качестве базовой (FROM).
 * @param {string} tableKey 
 */
export function setBaseTable(tableKey) {
  templateBuilderState.baseTableKey = tableKey.toLowerCase();
  if (templateBuilderState.generatedSql) {
    generateTemplateSql();
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Переключает источник связи для выбранной таблицы в плане соединения.
 * @param {string} tableKey 
 * @param {string} sourceId 
 */
export function setTableJoinSource(tableKey, sourceId) {
  if (!tableKey) return;
  templateBuilderState.userSelectedSources[tableKey.toLowerCase()] = sourceId;

  if (templateBuilderState.generatedSql) {
    generateTemplateSql();
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Устанавливает родительскую таблицу для ветвления JOIN (Join Tree).
 * @param {string} tableKey 
 * @param {string} parentKey 
 */
export function setTableParent(tableKey, parentKey) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  const normParent = parentKey ? parentKey.toLowerCase() : null;

  if (normParent) {
    templateBuilderState.userSelectedParents[normKey] = normParent;
  } else {
    delete templateBuilderState.userSelectedParents[normKey];
  }

  // Сбрасываем выбранный bridge-маршрут при ручной смене родителя
  if (templateBuilderState.userSelectedSources[normKey]?.startsWith("bridge:")) {
    delete templateBuilderState.userSelectedSources[normKey];
  }

  if (templateBuilderState.generatedSql) {
    generateTemplateSql();
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Добавляет промежуточную таблицу (или цепочку таблиц-мостов) и встраивает её
 * между родительской (parentKey) и целевой дочерней таблицей (childKey):
 * parentKey -> bridge_1 -> ... -> childKey.
 * @param {object} params
 */
export function insertIntermediateTables({ parentKey, childKey, bridgeTables = [], sourceMart = null } = {}) {
  if (!Array.isArray(bridgeTables) || bridgeTables.length === 0) return false;

  const normParent = parentKey ? parentKey.toLowerCase() : null;
  const normChild = childKey ? childKey.toLowerCase() : null;
  const addedNames = [];

  for (const bt of bridgeTables) {
    if (!bt || !bt.table) continue;
    const bKey = getTableKey(bt);
    const exists = templateBuilderState.selectedTables.some(t => getTableKey(t) === bKey);
    if (!exists) {
      templateBuilderState.selectedTables.push({
        db: bt.db || "dds",
        schema: bt.schema || "core",
        table: bt.table,
        fullId: `${bt.db || "dds"}-${bt.schema || "core"}-${bt.table}`
      });
      addedNames.push(bt.table);
    }
  }

  let prevKey = normParent;
  for (const bt of bridgeTables) {
    if (!bt || !bt.table) continue;
    const bKey = getTableKey(bt);
    if (prevKey && prevKey !== bKey && bKey !== templateBuilderState.baseTableKey) {
      templateBuilderState.userSelectedParents[bKey] = prevKey;
    }
    if (sourceMart) {
      templateBuilderState.userSelectedSources[bKey] = sourceMart;
    }
    prevKey = bKey;
  }

  if (normChild && prevKey && prevKey !== normChild && normChild !== templateBuilderState.baseTableKey) {
    templateBuilderState.userSelectedParents[normChild] = prevKey;
  }

  if (normChild) {
    if (sourceMart) {
      templateBuilderState.userSelectedSources[normChild] = sourceMart;
    } else if (templateBuilderState.userSelectedSources[normChild]?.startsWith("bridge:")) {
      delete templateBuilderState.userSelectedSources[normChild];
    }
  }

  const label = (addedNames.length > 0 ? addedNames : bridgeTables.map(b => b.table)).join(" → ");
  showToast(`Промежуточная таблица ${label} добавлена между родителем и текущей таблицей`, "success");

  if (templateBuilderState.generatedSql) {
    generateTemplateSql();
  } else {
    templateBuilderState.notify();
  }

  return true;
}

/**
 * Переключает режим отображения структуры соединений (tree: Древовидный список | graph: Граф связей).
 * @param {string} mode - "tree" | "graph"
 */
export function setTemplateViewMode(mode) {
  if (mode !== "tree" && mode !== "graph") return;
  templateBuilderState.viewMode = mode;
  templateBuilderState.notify();
}

/**
 * Проверяет, активен ли сейчас режим Timeline Slicing для текущего набора таблиц.
 */
function isTimelineSlicingActive(catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null) {
  return !!templateBuilderState.enableTimelineSlicing &&
    canApplyTimelineSlicing(templateBuilderState.selectedTables, catalogData);
}

/**
 * Возвращает список выбираемых колонок таблицы:
 * - в режиме Timeline Slicing — только бизнес-атрибуты (без технических SCD2 полей и мастер-ключа);
 * - в обычном SQL-режиме — все колонки таблицы (включая ключи и технические поля).
 */
function getSelectableColumnsForTable(tableObj, masterKeySet, catalogData, isSlicingActive = true) {
  const allCols = getTableColumnObjects(tableObj, catalogData);
  if (!isSlicingActive) {
    return allCols;
  }
  return allCols.filter(c => {
    const low = (c.name || "").toLowerCase();
    return low && !TECHNICAL_COLUMN_NAMES.has(low) && !masterKeySet.has(low);
  });
}

/**
 * Подсчитывает количество выбранных полей across выбранных таблиц для текущего режима генерации SQL.
 */
function countSelectedBusinessColumns(selectedTables, catalogData, isSlicingActive = isTimelineSlicingActive(catalogData)) {
  if (!selectedTables || selectedTables.length === 0) return 0;
  let masterKeySet = new Set();
  if (isSlicingActive) {
    const plan = buildJoinPlan(selectedTables, {
      catalogData,
      baseTableKey: templateBuilderState.baseTableKey,
      defaultJoinType: templateBuilderState.defaultJoinType,
      userSelectedSources: templateBuilderState.userSelectedSources,
      userSelectedParents: templateBuilderState.userSelectedParents
    });
    masterKeySet = new Set(extractTimelineMasterKeyCols(plan, catalogData).map(k => k.toLowerCase()));
  }
  let total = 0;
  for (const t of selectedTables) {
    const key = getTableKey(t);
    const chosen = templateBuilderState.timelineSelectedColumns[key];
    if (!Array.isArray(chosen) || chosen.length === 0) continue;
    const validCols = new Set(getSelectableColumnsForTable(t, masterKeySet, catalogData, isSlicingActive).map(c => c.name.toLowerCase()));
    for (const c of chosen) {
      const low = String(c).toLowerCase();
      if (validCols.size > 0 ? validCols.has(low) : (!isSlicingActive || (!TECHNICAL_COLUMN_NAMES.has(low) && !masterKeySet.has(low)))) {
        total++;
      }
    }
  }
  return total;
}

/**
 * Переключает режим гранулярности Timeline Slicing: "all" (все поля) | "selected" (только выбранные поля).
 */
export function setTimelineAttributeMode(mode) {
  if (mode !== "all" && mode !== "selected") return;
  if (templateBuilderState.timelineAttributeMode === mode) return;
  templateBuilderState.timelineAttributeMode = mode;

  if (templateBuilderState.generatedSql) {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Переключает выбор отдельной колонки таблицы для Timeline Slicing.
 */
export function toggleTimelineColumn(tableKey, colName) {
  if (!tableKey || !colName) return;
  const normKey = tableKey.toLowerCase();
  const current = templateBuilderState.timelineSelectedColumns[normKey] || [];
  const lowTarget = colName.toLowerCase();
  const existsIdx = current.findIndex(c => c.toLowerCase() === lowTarget);

  if (existsIdx >= 0) {
    const next = current.filter((_, idx) => idx !== existsIdx);
    if (next.length > 0) {
      templateBuilderState.timelineSelectedColumns[normKey] = next;
    } else {
      delete templateBuilderState.timelineSelectedColumns[normKey];
    }
  } else {
    templateBuilderState.timelineSelectedColumns[normKey] = [...current, colName];
  }

  if (templateBuilderState.generatedSql && templateBuilderState.timelineAttributeMode === "selected") {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Выбирает все доступные (или отфильтрованные поиском) бизнес-поля таблицы.
 */
export function selectAllTimelineColumns(tableKey) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  const tableObj = templateBuilderState.selectedTables.find(t => getTableKey(t) === normKey);
  if (!tableObj) return;

  const catalogData = window.catalogData || null;
  const isSlicing = isTimelineSlicingActive(catalogData);
  const masterKeySet = isSlicing
    ? new Set(
        extractTimelineMasterKeyCols(
          buildJoinPlan(templateBuilderState.selectedTables, {
            catalogData,
            baseTableKey: templateBuilderState.baseTableKey,
            defaultJoinType: templateBuilderState.defaultJoinType,
            userSelectedSources: templateBuilderState.userSelectedSources,
            userSelectedParents: templateBuilderState.userSelectedParents
          }),
          catalogData
        ).map(k => k.toLowerCase())
      )
    : new Set();
  const query = (templateBuilderState.timelineColumnFilter || "").trim().toLowerCase();

  const matchingCols = getSelectableColumnsForTable(tableObj, masterKeySet, catalogData, isSlicing)
    .filter(c => !query || c.name.toLowerCase().includes(query) || (c.description || "").toLowerCase().includes(query))
    .map(c => c.name);

  const existing = new Set((templateBuilderState.timelineSelectedColumns[normKey] || []).map(c => c.toLowerCase()));
  const merged = [...(templateBuilderState.timelineSelectedColumns[normKey] || [])];
  for (const name of matchingCols) {
    if (!existing.has(name.toLowerCase())) {
      merged.push(name);
      existing.add(name.toLowerCase());
    }
  }

  if (merged.length > 0) {
    templateBuilderState.timelineSelectedColumns[normKey] = merged;
  }

  if (templateBuilderState.generatedSql && templateBuilderState.timelineAttributeMode === "selected") {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Сбрасывает все выбранные поля для указанной таблицы.
 */
export function clearTimelineColumns(tableKey) {
  if (!tableKey) return;
  delete templateBuilderState.timelineSelectedColumns[tableKey.toLowerCase()];

  if (templateBuilderState.generatedSql && templateBuilderState.timelineAttributeMode === "selected") {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Очищает список добавленных таблиц.
 */
export function clearBuilderTables() {
  templateBuilderState.selectedTables = [];
  templateBuilderState.baseTableKey = null;
  templateBuilderState.userSelectedSources = {};
  templateBuilderState.userSelectedParents = {};
  templateBuilderState.userTableFilters = {};
  templateBuilderState.expandedFilterKeys = {};
  templateBuilderState.enableTimelineSlicing = false;
  templateBuilderState.timelineAttributeMode = "all";
  templateBuilderState.timelineSelectedColumns = {};
  templateBuilderState.timelineColumnFilter = "";
  templateBuilderState.timelineCollapsedTables = {};
  templateBuilderState.graphViewTransform = { scale: 1, tx: 0, ty: 0, initialized: false };
  templateBuilderState.generatedSql = "";
  templateBuilderState.notify();
}

/**
 * Синхронизирует координату left шторки конструктора с правым краем сайдбара.
 */
export function syncTemplateBuilderPosition() {
  const drawer = document.getElementById("template-builder-drawer");
  const sidebar = document.getElementById("sidebar");
  const resizer = document.getElementById("resizer");
  if (!drawer) return;

  if (sidebar) {
    const leftOffset = resizer ? resizer.getBoundingClientRect().right : sidebar.getBoundingClientRect().right;
    const finalLeft = Math.max(0, leftOffset);
    drawer.style.left = `${finalLeft}px`;
    document.documentElement.style.setProperty("--sidebar-width", `${finalLeft}px`);
  }
}

/**
 * Открывает или закрывает шторку конструктора.
 * @param {boolean} [forceState] 
 */
export function toggleTemplateBuilder(forceState) {
  const next = typeof forceState === "boolean" ? forceState : !templateBuilderState.isOpen;
  templateBuilderState.isOpen = next;

  const drawer = document.getElementById("template-builder-drawer");
  const headerBtn = document.getElementById("tb-header-toggle-btn");
  const edgeDropzone = document.getElementById("tb-edge-dropzone");

  document.body.classList.toggle("tb-builder-open", next);
  if (next && edgeDropzone) {
    edgeDropzone.classList.remove("tb-edge-active", "tb-drag-hover");
    edgeDropzone.style.left = "";
  }

  if (drawer) {
    drawer.style.width = ""; // Сбрасываем возможные inline-стили ширины
    if (next) {
      syncTemplateBuilderPosition();
    }
    drawer.classList.toggle("open", next);
    drawer.setAttribute("aria-hidden", (!next).toString());
  }

  if (headerBtn) {
    const hasDrafts = templateBuilderState.selectedTables.length > 0;
    headerBtn.style.display = hasDrafts ? "inline-flex" : "none";
    headerBtn.classList.toggle("active", next);
  }
}

/**
 * Открывает обучающее модальное окно Timeline Slicing.
 */
export function openTimelineSlicingHelpModal() {
  const modal = document.getElementById("tb-timeline-help-modal");
  if (!modal) return;
  modal.style.display = "flex";
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
}

/**
 * Закрывает обучающее модальное окно Timeline Slicing.
 */
export function closeTimelineSlicingHelpModal() {
  const modal = document.getElementById("tb-timeline-help-modal");
  if (!modal) return;
  modal.style.display = "none";
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
}

/**
 * Переключает видимость строки WHERE-фильтра для указанной таблицы.
 */
export function toggleTableFilterBox(tableKey, forceState) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  const next = typeof forceState === "boolean"
    ? forceState
    : !templateBuilderState.expandedFilterKeys[normKey];
  templateBuilderState.expandedFilterKeys[normKey] = next;
  templateBuilderState.notify();

  if (next) {
    requestAnimationFrame(() => {
      const inputs = document.querySelectorAll(".tb-filter-input");
      for (const inp of inputs) {
        if ((inp.getAttribute("data-key") || "").toLowerCase() === normKey) {
          inp.focus();
          const len = inp.value.length;
          if (typeof inp.setSelectionRange === "function") {
            inp.setSelectionRange(len, len);
          }
          break;
        }
      }
    });
  }
}

/**
 * Обновляет WHERE-фильтр для указанной таблицы.
 */
export function setTableFilter(tableKey, value, opts = {}) {
  if (!tableKey) return;
  const { liveInput = false } = opts || {};
  const normKey = tableKey.toLowerCase();
  const text = typeof value === "string" ? value : "";

  if (text.trim().length > 0) {
    templateBuilderState.userTableFilters[normKey] = text;
  } else {
    delete templateBuilderState.userTableFilters[normKey];
  }

  if (liveInput) {
    // При вводе текста не перерисовываем карточки таблиц, чтобы сохранить фокус и курсор в input
    if (templateBuilderState.generatedSql) {
      generateTemplateSql({ scrollToResult: false, skipNotify: true });
    }
    return;
  }

  if (templateBuilderState.generatedSql) {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Очищает и сворачивает WHERE-фильтр для указанной таблицы.
 */
export function clearTableFilter(tableKey) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  delete templateBuilderState.userTableFilters[normKey];
  delete templateBuilderState.expandedFilterKeys[normKey];

  if (templateBuilderState.generatedSql) {
    generateTemplateSql({ scrollToResult: false });
  } else {
    templateBuilderState.notify();
  }
}

/**
 * Запускает генерацию шаблона SQL.
 * @param {object} [opts] { scrollToResult: boolean, skipNotify: boolean }
 */
export function generateTemplateSql(opts = {}) {
  const { scrollToResult = true, skipNotify = false } = opts || {};

  if (templateBuilderState.selectedTables.length === 0) {
    showToast("Добавьте хотя бы одну таблицу для генерации шаблона", "warning");
    return;
  }

  const catalogData = window.catalogData || null;
  const isSlicing = isTimelineSlicingActive(catalogData);
  const isSelectedAttrMode = templateBuilderState.timelineAttributeMode === "selected";

  if (isSelectedAttrMode) {
    const selectedCount = countSelectedBusinessColumns(templateBuilderState.selectedTables, catalogData, isSlicing);
    if (selectedCount === 0) {
      if (scrollToResult) {
        showToast(
          isSlicing ? "Отметьте хотя бы одно поле для нарезки изменений" : "Отметьте хотя бы одно поле для SELECT",
          "warning"
        );
      } else {
        templateBuilderState.generatedSql = "";
        if (skipNotify) {
          renderOutput(document.getElementById("tb-result-container"));
        } else {
          templateBuilderState.notify();
        }
      }
      return;
    }
  }

  const sql = generateSqlTemplate(templateBuilderState.selectedTables, {
    catalogData: catalogData,
    baseTableKey: templateBuilderState.baseTableKey,
    defaultJoinType: templateBuilderState.defaultJoinType,
    userSelectedSources: templateBuilderState.userSelectedSources,
    userSelectedParents: templateBuilderState.userSelectedParents,
    enableTimelineSlicing: templateBuilderState.enableTimelineSlicing,
    timelineColumns: isSelectedAttrMode ? templateBuilderState.timelineSelectedColumns : null,
    selectedColumns: isSelectedAttrMode ? templateBuilderState.timelineSelectedColumns : null,
    userTableFilters: templateBuilderState.userTableFilters
  });

  templateBuilderState.generatedSql = sql;
  if (skipNotify) {
    renderOutput(document.getElementById("tb-result-container"));
  } else {
    templateBuilderState.notify();
  }

  // Автоскролл к сгенерированному SQL только по явному действию
  if (scrollToResult) {
    setTimeout(() => {
      const previewEl = document.getElementById("tb-sql-preview");
      if (previewEl) {
        previewEl.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 50);
  }
}

// ============================================================================
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ (Toasts & Helpers)
// ============================================================================

function showToast(message, type = "info") {
  const toast = document.createElement("div");
  toast.className = `tb-toast tb-toast--${type}`;
  toast.textContent = message;

  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("tb-toast--visible"));

  setTimeout(() => {
    toast.classList.remove("tb-toast--visible");
    setTimeout(() => toast.remove(), 300);
  }, 2400);
}

/**
 * Парсит идентификатор из ссылки дерева сайдбара (#db-schema-table).
 */
function parseTableFromHref(href) {
  if (!href) return null;
  const hash = href.startsWith("#") ? href.substring(1) : href;
  const parts = hash.split("-");
  if (parts.length >= 3) {
    return {
      db: parts[0],
      schema: parts[1],
      table: parts.slice(2).join("-")
    };
  }
  return null;
}

// ============================================================================
// DRAG & DROP КОНТРОЛЛЕР
// ============================================================================

function initDragAndDrop() {
  const sidebar = document.getElementById("sidebar");
  const edgeDropzone = document.getElementById("tb-edge-dropzone");
  const drawer = document.getElementById("template-builder-drawer");

  if (!sidebar) return;

  // 1. Делаем все ссылки таблиц в сайдбаре draggable
  sidebar.addEventListener("dragstart", (e) => {
    const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
    const link = targetEl?.closest("a[href^='#']");
    if (!link) return;

    const tableInfo = parseTableFromHref(link.getAttribute("href"));
    if (!tableInfo || tableInfo.db === "home") return;

    // Устанавливаем данные перетаскивания
    const payload = JSON.stringify(tableInfo);
    e.dataTransfer.setData("application/json", payload);
    e.dataTransfer.setData("text/plain", `${tableInfo.db}.${tableInfo.schema}.${tableInfo.table}`);
    e.dataTransfer.effectAllowed = "copy";

    // Визуальное оформление
    link.classList.add("tb-is-dragging");
    document.body.classList.add("tb-dragging-active");

    // Подсвечиваем краевую зону, если шторка закрыта
    if (!templateBuilderState.isOpen && edgeDropzone) {
      if (sidebar) {
        const rect = sidebar.getBoundingClientRect();
        edgeDropzone.style.left = `${Math.max(0, rect.right)}px`;
      }
      edgeDropzone.classList.add("tb-edge-active");
    }
  });

  sidebar.addEventListener("dragend", (e) => {
    const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
    const link = targetEl?.closest("a[href^='#']");
    if (link) link.classList.remove("tb-is-dragging");
    document.body.classList.remove("tb-dragging-active");

    if (edgeDropzone) {
      edgeDropzone.classList.remove("tb-edge-active", "tb-drag-hover");
      edgeDropzone.style.left = "";
    }
  });

  // 2. Обработчики для краевой зоны (когда панель закрыта)
  if (edgeDropzone) {
    edgeDropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      edgeDropzone.classList.add("tb-drag-hover");
    });

    edgeDropzone.addEventListener("dragleave", () => {
      edgeDropzone.classList.remove("tb-drag-hover");
    });

    edgeDropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      edgeDropzone.classList.remove("tb-drag-hover", "tb-edge-active");
      edgeDropzone.style.left = "";
      document.body.classList.remove("tb-dragging-active");

      const dataStr = e.dataTransfer.getData("application/json");
      if (dataStr) {
        try {
          const tableInfo = JSON.parse(dataStr);
          toggleTemplateBuilder(true);
          addTableToBuilder(tableInfo);
        } catch (err) {
          console.error("Ошибка парсинга Drag&Drop данных:", err);
        }
      }
    });
  }

  // 3. Обработчики для основной зоны сброса и карточек графа внутри шторки
  if (drawer) {
    let activeDropCard = null;
    let draggingNodeKey = null;

    const clearCardDropHighlight = () => {
      if (activeDropCard) {
        activeDropCard.classList.remove("tb-graph-card--drop-target", "tb-graph-card--drop-disabled");
        activeDropCard = null;
      }
    };

    const clearAllDragStates = () => {
      clearCardDropHighlight();
      const dz = document.getElementById("tb-dropzone");
      if (dz) dz.classList.remove("drag-hover");
      drawer.querySelectorAll(".tb-graph-card--dragging").forEach(el => {
        el.classList.remove("tb-graph-card--dragging");
      });
      draggingNodeKey = null;
      document.body.classList.remove("tb-dragging-active");
    };

    // Перетаскивание уже добавленной небазовой карточки графа за шапку на другую карточку
    drawer.addEventListener("dragstart", (e) => {
      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      const header = targetEl?.closest(".tb-graph-card-header[draggable='true']");
      if (!header) return;

      if (targetEl.closest("button, select, input, textarea, a")) {
        e.preventDefault();
        return;
      }

      const nodeKey = (header.getAttribute("data-drag-node-key") || "").toLowerCase();
      if (!nodeKey || nodeKey === templateBuilderState.baseTableKey) {
        e.preventDefault();
        return;
      }

      draggingNodeKey = nodeKey;
      e.dataTransfer.setData("application/x-tb-node-key", nodeKey);
      e.dataTransfer.setData("text/plain", nodeKey);
      e.dataTransfer.effectAllowed = "move";

      const card = header.closest(".tb-graph-card");
      if (card) card.classList.add("tb-graph-card--dragging");
      document.body.classList.add("tb-dragging-active");
    });

    drawer.addEventListener("dragend", () => {
      clearAllDragStates();
    });

    document.addEventListener("dragend", () => {
      clearAllDragStates();
    });

    drawer.addEventListener("dragover", (e) => {
      if (!drawer.classList.contains("open")) return;
      const types = e.dataTransfer?.types ? Array.from(e.dataTransfer.types) : [];
      const isInternalNodeDrag = !!draggingNodeKey || types.includes("application/x-tb-node-key");
      const isExternalTableDrag = types.includes("application/json") || types.includes("text/plain");
      if (!isInternalNodeDrag && !isExternalTableDrag) return;

      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      const card = targetEl?.closest(".tb-graph-card[data-key]") || null;
      const dz = document.getElementById("tb-dropzone");

      if (card) {
        const targetKey = (card.getAttribute("data-key") || "").toLowerCase();
        const invalid = isInternalNodeDrag && draggingNodeKey
          ? (draggingNodeKey === templateBuilderState.baseTableKey || isHierarchyDescendant(targetKey, draggingNodeKey))
          : false;

        if (activeDropCard && activeDropCard !== card) {
          activeDropCard.classList.remove("tb-graph-card--drop-target", "tb-graph-card--drop-disabled");
        }
        activeDropCard = card;

        if (invalid) {
          card.classList.remove("tb-graph-card--drop-target");
          card.classList.add("tb-graph-card--drop-disabled");
          e.dataTransfer.dropEffect = "none";
        } else {
          e.preventDefault();
          card.classList.remove("tb-graph-card--drop-disabled");
          card.classList.add("tb-graph-card--drop-target");
          e.dataTransfer.dropEffect = isInternalNodeDrag ? "move" : "copy";
        }

        if (dz) dz.classList.remove("drag-hover");
        return;
      }

      clearCardDropHighlight();
      if (!isInternalNodeDrag) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (dz) dz.classList.add("drag-hover");
      }
    });

    drawer.addEventListener("dragleave", (e) => {
      if (!drawer.contains(e.relatedTarget)) {
        clearCardDropHighlight();
        const dz = document.getElementById("tb-dropzone");
        if (dz) dz.classList.remove("drag-hover");
      }
    });

    drawer.addEventListener("drop", (e) => {
      e.preventDefault();
      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      const card = targetEl?.closest(".tb-graph-card[data-key]") || null;
      const targetKey = card ? (card.getAttribute("data-key") || "").toLowerCase() : null;
      const nodeKey = (e.dataTransfer.getData("application/x-tb-node-key") || draggingNodeKey || "").toLowerCase();
      const dataStr = e.dataTransfer.getData("application/json");

      clearAllDragStates();

      if (nodeKey) {
        if (targetKey) {
          const existingObj = templateBuilderState.selectedTables.find(t => getTableKey(t) === nodeKey);
          reassignTableParentViaDrop(nodeKey, existingObj ? existingObj.table : nodeKey, targetKey);
        }
        return;
      }

      if (dataStr) {
        try {
          const tableInfo = JSON.parse(dataStr);
          addTableToBuilder(tableInfo, targetKey ? { parentKey: targetKey } : {});
        } catch (err) {
          console.error("Ошибка парсинга Drag&Drop данных:", err);
        }
      }
    });
  }
}

// ============================================================================
// РЕНДЕРИНГ ШТОРКИ И КОМПОНЕНТОВ (DOM Renderer)
// ============================================================================

export function renderTableList(container) {
  if (!container) return;
  const tables = templateBuilderState.selectedTables;

  if (tables.length === 0) {
    latestTreeNodesByKey = new Map();
    container.innerHTML = `
      <div class="tb-empty-state">
        <svg class="tb-empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
          <rect x="3" y="3" width="18" height="18" rx="3" stroke-dasharray="3 3"></rect>
          <path d="M12 8v8M8 12h8"></path>
        </svg>
        <div class="tb-empty-title">Таблицы ещё не добавлены</div>
        <div class="tb-empty-hint">Зажмите левую кнопку мыши на любой таблице в сайдбаре слева и перетащите её сюда</div>
      </div>
    `;
    return;
  }

  // Строим текущий план соединения и иерархическое дерево
  const plan = buildJoinPlan(tables, {
    catalogData: window.catalogData || null,
    baseTableKey: templateBuilderState.baseTableKey,
    defaultJoinType: templateBuilderState.defaultJoinType,
    userSelectedSources: templateBuilderState.userSelectedSources,
    userSelectedParents: templateBuilderState.userSelectedParents
  });

  const tree = buildHierarchyTree(plan.fromTable, plan.joinPlan, plan.aliasMap);
  latestTreeNodesByKey = tree.nodesByKey || new Map();
  const viewMode = templateBuilderState.viewMode || "graph";

  // Рендерим панель переключения режима и контейнер для содержимого
  container.innerHTML = `
    <div class="tb-view-mode-bar">
      <span class="tb-view-mode-title">Вид структуры:</span>
      <div class="tb-view-mode-toggle" role="radiogroup" aria-label="Вид структуры соединений">
        <label class="tb-view-mode-pill ${viewMode === 'graph' ? 'active' : ''}" title="Интерактивный граф-диаграмма связей">
          <input type="radio" name="tb-view-mode" value="graph" ${viewMode === 'graph' ? 'checked' : ''} onchange="window.setTemplateViewMode('graph')">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="3" width="6" height="4" rx="1"></rect>
            <rect x="2" y="17" width="6" height="4" rx="1"></rect>
            <rect x="16" y="17" width="6" height="4" rx="1"></rect>
            <path d="M12 7v4M5 17v-2a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2"></path>
          </svg>
          <span>Граф связей (схема)</span>
        </label>
        <label class="tb-view-mode-pill ${viewMode === 'tree' ? 'active' : ''}" title="Иерархический список карточек с отступами и ветвлением">
          <input type="radio" name="tb-view-mode" value="tree" ${viewMode === 'tree' ? 'checked' : ''} onchange="window.setTemplateViewMode('tree')">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="8" y1="6" x2="21" y2="6"></line>
            <line x1="8" y1="12" x2="21" y2="12"></line>
            <line x1="8" y1="18" x2="21" y2="18"></line>
            <line x1="3" y1="6" x2="3.01" y2="6"></line>
            <line x1="3" y1="12" x2="3.01" y2="12"></line>
            <line x1="3" y1="18" x2="3.01" y2="18"></line>
          </svg>
          <span>Древовидный список</span>
        </label>
      </div>
    </div>
    <div id="tb-view-content" class="tb-view-content"></div>
  `;

  const viewContent = container.querySelector("#tb-view-content");
  if (!viewContent) return;

  const callbacks = {
    tables,
    plan,
    tree,
    catalogData: window.catalogData || null,
    state: templateBuilderState,
    viewTransform: templateBuilderState.graphViewTransform,
    onSetParent: (childKey, parentKey) => setTableParent(childKey, parentKey),
    onSetSource: (tblKey, srcId) => setTableJoinSource(tblKey, srcId),
    onSetBase: (tblKey) => setBaseTable(tblKey),
    onRemove: (tblKey) => removeTableFromBuilder(tblKey),
    onAddMissing: (db, schema, table, meta) => {
      if (meta?.parentKey && meta?.childKey) {
        insertIntermediateTables({
          parentKey: meta.parentKey,
          childKey: meta.childKey,
          bridgeTables: [{ db, schema, table }],
          sourceMart: meta.sourceMart || null
        });
      } else {
        addTableToBuilder({ db, schema, table });
      }
    },
    onInsertBridge: (payload) => insertIntermediateTables(payload),
    onToggleFilter: (tblKey) => toggleTableFilterBox(tblKey),
    onChangeFilter: (tblKey, val, isLive) => setTableFilter(tblKey, val, { liveInput: isLive }),
    onClearFilter: (tblKey) => clearTableFilter(tblKey)
  };

  // Делегируем отрисовку соответствующему изолированному модулю
  if (viewMode === "graph") {
    renderGraphView(viewContent, callbacks);
  } else {
    renderTreeCards(viewContent, callbacks);
  }
}

function renderOutput(container) {
  if (!container) return;
  const sql = templateBuilderState.generatedSql;

  if (!sql) {
    container.innerHTML = "";
    container.style.display = "none";
    return;
  }

  container.style.display = "block";
  container.innerHTML = `
    <div class="tb-result-box">
      <div class="tb-result-header">
        <div class="tb-result-title">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="16 18 22 12 16 6"></polyline>
            <polyline points="8 6 2 12 8 18"></polyline>
          </svg>
          Сгенерированный скелет скрипта
        </div>
        <div class="tb-result-actions">
          <button type="button" class="tb-action-btn tb-action-btn--primary" id="tb-copy-sql-btn" onclick="window.copyTemplateSql(this)">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            Копировать SQL
          </button>
        </div>
      </div>
      <pre class="tb-code-block" id="tb-sql-preview"><code>${escapeHtml(sql)}</code></pre>
    </div>
  `;
}

function escapeHtml(str) {
  if (typeof str !== "string") return str == null ? "" : String(str);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function ensureTimelineAttrRoot(settingsGrid) {
  let root = document.getElementById("tb-tl-attr-root");
  if (!root && settingsGrid) {
    root = document.createElement("div");
    root.id = "tb-tl-attr-root";
    root.className = "tb-tl-attr-root";
    settingsGrid.appendChild(root);
  } else if (root && settingsGrid && root.parentElement !== settingsGrid) {
    settingsGrid.appendChild(root);
  }
  if (root && !root.dataset.tlBound) {
    root.dataset.tlBound = "1";

    root.addEventListener("change", (e) => {
      if (e.target && e.target.name === "tb-tl-attr-mode") {
        setTimelineAttributeMode(e.target.value);
      }
    });

    root.addEventListener("input", (e) => {
      if (e.target && e.target.id === "tb-tl-attr-search") {
        templateBuilderState.timelineColumnFilter = e.target.value || "";
        const clearBtn = root.querySelector('[data-tl-action="clear-search"]');
        if (clearBtn) {
          clearBtn.classList.toggle("is-visible", templateBuilderState.timelineColumnFilter.length > 0);
        }
        renderTimelineAttributeList(root);
      }
    });

    root.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-tl-action]");
      if (!btn) return;
      const action = btn.dataset.tlAction;
      const tblKey = btn.dataset.tableKey;

      if (action === "clear-search") {
        templateBuilderState.timelineColumnFilter = "";
        const searchInput = root.querySelector("#tb-tl-attr-search");
        if (searchInput) {
          searchInput.value = "";
          searchInput.focus();
        }
        btn.classList.remove("is-visible");
        renderTimelineAttributeList(root);
      } else if (action === "toggle-col") {
        toggleTimelineColumn(tblKey, btn.dataset.col);
      } else if (action === "select-all-cols") {
        e.stopPropagation();
        selectAllTimelineColumns(tblKey);
      } else if (action === "clear-table-cols") {
        e.stopPropagation();
        clearTimelineColumns(tblKey);
      } else if (action === "toggle-collapse") {
        if (!tblKey) return;
        const normKey = tblKey.toLowerCase();
        templateBuilderState.timelineCollapsedTables[normKey] = !templateBuilderState.timelineCollapsedTables[normKey];
        renderTimelineAttributeList(root);
      }
    });
  }
  return root;
}

function renderTimelineAttributeList(root) {
  if (!root) return;
  const tablesContainer = root.querySelector("#tb-tl-attr-tables");
  const summaryEl = root.querySelector("#tb-tl-attr-summary");
  const modeCountEl = root.querySelector(".tb-tl-mode-count");
  const catalogData = window.catalogData || null;
  const isSlicing = isTimelineSlicingActive(catalogData);
  const totalSelected = countSelectedBusinessColumns(templateBuilderState.selectedTables, catalogData, isSlicing);

  if (modeCountEl) {
    modeCountEl.textContent = totalSelected > 0 ? `${totalSelected}` : "";
    modeCountEl.classList.toggle("is-visible", totalSelected > 0);
  }

  if (summaryEl) {
    if (totalSelected > 0) {
      summaryEl.className = "tb-tl-attr-summary tb-tl-attr-summary--active";
      summaryEl.textContent = isSlicing
        ? `Отслеживается полей: ${totalSelected}`
        : `Выбрано полей: ${totalSelected}`;
    } else {
      summaryEl.className = "tb-tl-attr-summary tb-tl-attr-summary--warn";
      summaryEl.textContent = "Выберите хотя бы 1 поле";
    }
  }

  if (!tablesContainer) return;

  const prevScrollTop = tablesContainer.scrollTop;
  const tables = templateBuilderState.selectedTables;
  const plan = buildJoinPlan(tables, {
    catalogData,
    baseTableKey: templateBuilderState.baseTableKey,
    defaultJoinType: templateBuilderState.defaultJoinType,
    userSelectedSources: templateBuilderState.userSelectedSources,
    userSelectedParents: templateBuilderState.userSelectedParents
  });
  const tree = buildHierarchyTree(plan.fromTable, plan.joinPlan, plan.aliasMap);
  const fromKeyCols = isSlicing ? extractTimelineMasterKeyCols(plan, catalogData) : [];
  const masterKeySet = new Set(fromKeyCols.map(k => k.toLowerCase()));
  const activeTableKeys = resolveTimelineActiveTableKeys(plan, templateBuilderState.timelineSelectedColumns, catalogData, {
    allowTechnicalAndKeys: !isSlicing
  });
  const query = (templateBuilderState.timelineColumnFilter || "").trim().toLowerCase();

  let html = "";
  for (const node of tree.flatTreeList) {
    const t = node.table;
    const key = node.key;
    const layer = (t.db || "dds").toLowerCase();
    const isBase = node.isBase || key === plan.fromKey;
    const isCollapsed = !!templateBuilderState.timelineCollapsedTables[key];

    const selectableCols = getSelectableColumnsForTable(t, masterKeySet, catalogData, isSlicing);
    const chosenList = templateBuilderState.timelineSelectedColumns[key] || [];
    const chosenSet = new Set(chosenList.map(c => c.toLowerCase()));

    const checkedCount = selectableCols.filter(c => chosenSet.has(c.name.toLowerCase())).length;
    const isActiveInSql = activeTableKeys.has(key);

    const filteredCols = selectableCols.filter(c => {
      if (!query) return true;
      return c.name.toLowerCase().includes(query) || (c.description || "").toLowerCase().includes(query);
    });

    let statusHtml = "";
    if (checkedCount > 0) {
      statusHtml = `<span class="tb-tl-tbl-status tb-tl-tbl-status--active">${checkedCount} выбр.</span>`;
    } else if (!isBase && isActiveInSql) {
      statusHtml = `<span class="tb-tl-tbl-status tb-tl-tbl-status--bridge" title="Промежуточная таблица-мост или INNER JOIN: участвует в соединении, поля в SELECT не выводятся">мост</span>`;
    } else if (!isBase) {
      const idleText = isSlicing ? "не влияет" : "пропущена";
      const idleTitle = isSlicing
        ? "0 полей выбрано — эта таблица не дробит шкалу и не ограничивает срез"
        : "0 полей выбрано — LEFT JOIN этой таблицы будет исключён из скрипта";
      statusHtml = `<span class="tb-tl-tbl-status tb-tl-tbl-status--idle" title="${idleTitle}">${idleText}</span>`;
    } else if (isSlicing) {
      statusHtml = `<span class="tb-tl-tbl-status tb-tl-tbl-status--bridge" title="Базовая таблица FROM — поставляет мастер-ключ сущности">ключ FROM</span>`;
    } else {
      statusHtml = `<span class="tb-tl-tbl-status tb-tl-tbl-status--bridge" title="Базовая таблица FROM">база FROM</span>`;
    }

    html += `
      <div class="tb-tl-tbl-block ${isCollapsed ? 'is-collapsed' : ''}" data-table-key="${escapeHtml(key)}">
        <div class="tb-tl-tbl-header">
          <button type="button" class="tb-tl-tbl-toggle" data-tl-action="toggle-collapse" data-table-key="${escapeHtml(key)}" title="Свернуть или развернуть поля таблицы">
            <span class="tb-tl-chevron">${isCollapsed ? '▸' : '▾'}</span>
            <span class="tb-layer-badge tb-layer-badge--${escapeHtml(layer)}">${escapeHtml(layer.toUpperCase())}</span>
            <span class="tb-tl-tbl-name">${escapeHtml(t.table)}</span>
            ${node.alias ? `<span class="tb-alias-pill">${escapeHtml(node.alias)}</span>` : ''}
            ${statusHtml}
          </button>
          <div class="tb-tl-tbl-actions">
            <button type="button" class="tb-tl-mini-btn" data-tl-action="select-all-cols" data-table-key="${escapeHtml(key)}" title="Выбрать все поля${query ? ' (по фильтру)' : ''}">Все</button>
            <button type="button" class="tb-tl-mini-btn" data-tl-action="clear-table-cols" data-table-key="${escapeHtml(key)}" title="Снять выбор с полей таблицы">Сброс</button>
          </div>
        </div>
    `;

    if (!isCollapsed) {
      html += `<div class="tb-tl-attr-chips">`;
      if (isSlicing && isBase && !query) {
        for (const mk of fromKeyCols) {
          html += `
            <span class="tb-tl-col-chip tb-tl-col-chip--key" title="Мастер-ключ сущности: всегда включается автоматически из i.${escapeHtml(mk)}">
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"></path>
              </svg>
              <span>${escapeHtml(mk)}</span>
            </span>
          `;
        }
      }

      if (filteredCols.length > 0) {
        for (const col of filteredCols) {
          const isSelected = chosenSet.has(col.name.toLowerCase());
          const tooltipParts = [];
          if (col.type) tooltipParts.push(`[${col.type}]`);
          if (col.description) tooltipParts.push(col.description);
          else tooltipParts.push(col.name);

          html += `
            <button type="button"
                    class="tb-tl-col-chip ${isSelected ? 'is-selected' : ''}"
                    data-tl-action="toggle-col"
                    data-table-key="${escapeHtml(key)}"
                    data-col="${escapeHtml(col.name)}"
                    title="${escapeHtml(tooltipParts.join(' '))}"
                    aria-pressed="${isSelected ? 'true' : 'false'}">
              <span class="tb-tl-chip-box" aria-hidden="true">${isSelected ? '✓' : ''}</span>
              <span class="tb-tl-chip-name">${escapeHtml(col.name)}</span>
            </button>
          `;
        }
      } else if (selectableCols.length === 0) {
        html += `<span class="tb-tl-empty-match">${isSlicing ? "Нет дополнительных бизнес-полей" : "Нет данных о колонках"}</span>`;
      } else {
        html += `<span class="tb-tl-empty-match">Нет полей по фильтру «${escapeHtml(query)}»</span>`;
      }

      html += `</div>`;
    }

    html += `</div>`;
  }

  tablesContainer.innerHTML = html;
  tablesContainer.scrollTop = prevScrollTop;
}

function renderTimelineAttributePanel(root) {
  if (!root) return;
  if (!templateBuilderState.selectedTables || templateBuilderState.selectedTables.length === 0) {
    root.innerHTML = "";
    root.dataset.mode = "";
    root.dataset.renderKey = "";
    root.classList.remove("is-open");
    return;
  }

  root.classList.add("is-open");
  const catalogData = window.catalogData || null;
  const isSlicing = isTimelineSlicingActive(catalogData);
  const mode = templateBuilderState.timelineAttributeMode || "all";
  const renderKey = `${mode}:${isSlicing ? "slicing" : "normal"}`;
  const totalSelected = countSelectedBusinessColumns(templateBuilderState.selectedTables, catalogData, isSlicing);
  const needsRebuild = root.dataset.renderKey !== renderKey || !root.querySelector(".tb-tl-mode-row");

  if (needsRebuild) {
    root.dataset.mode = mode;
    root.dataset.renderKey = renderKey;
    const filterVal = escapeHtml(templateBuilderState.timelineColumnFilter || "");
    const hasFilter = (templateBuilderState.timelineColumnFilter || "").length > 0;
    const modeLabel = isSlicing ? "Гранулярность нарезки:" : "Выбор полей (SELECT):";
    const allTitle = isSlicing
      ? "Стандартный режим: выводить все поля таблиц и резать по всем версиям"
      : "Стандартный режим: выводить все поля каждой таблицы (alias.*)";
    const selectedTitle = isSlicing
      ? "Нарезка и склейка интервалов строго по изменениям выбранных полей"
      : "Включить в SELECT только отмеченные колонки выбранных таблиц";
    const footerHtml = isSlicing
      ? `Мастер-ключ и поля истории (<code>dwh_start_date</code>, <code>dwh_end_date</code>, <code>is_active</code>, <code>is_deleted</code>, <code>source_system_id</code>) добавляются автоматически; смежные неизменные интервалы схлопываются (<code>Gaps &amp; Islands</code>).`
      : `В <code>SELECT</code> попадут только отмеченные поля (одноименные колонки разных таблиц автоматически получат алиас <code>alias_column</code>). Таблицы <code>LEFT JOIN</code> без выбранных полей и зависимых узлов исключаются.`;

    let html = `
      <div class="tb-tl-mode-row">
        <span class="tb-tl-mode-label">${modeLabel}</span>
        <div class="tb-tl-mode-toggle" role="radiogroup" aria-label="Режим выбора полей">
          <label class="tb-tl-mode-pill ${mode === 'all' ? 'active' : ''}" title="${allTitle}">
            <input type="radio" name="tb-tl-attr-mode" value="all" ${mode === 'all' ? 'checked' : ''}>
            <span>Все поля таблиц</span>
          </label>
          <label class="tb-tl-mode-pill ${mode === 'selected' ? 'active' : ''}" title="${selectedTitle}">
            <input type="radio" name="tb-tl-attr-mode" value="selected" ${mode === 'selected' ? 'checked' : ''}>
            <span>Только выбранные поля</span>
            <span class="tb-tl-mode-count ${totalSelected > 0 ? 'is-visible' : ''}">${totalSelected > 0 ? totalSelected : ''}</span>
          </label>
        </div>
      </div>
    `;

    if (mode === "selected") {
      html += `
        <div class="tb-tl-attr-body">
          <div class="tb-tl-attr-toolbar">
            <div class="tb-tl-attr-search-wrap">
              <svg class="tb-tl-attr-search-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input type="text"
                     id="tb-tl-attr-search"
                     class="tb-tl-attr-search-input"
                     placeholder="Поиск поля по имени или описанию..."
                     value="${filterVal}"
                     autocomplete="off">
              <button type="button"
                      class="tb-tl-attr-search-clear ${hasFilter ? 'is-visible' : ''}"
                      data-tl-action="clear-search"
                      title="Очистить поиск">✕</button>
            </div>
            <span id="tb-tl-attr-summary" class="tb-tl-attr-summary"></span>
          </div>
          <div id="tb-tl-attr-tables" class="tb-tl-attr-tables"></div>
          <div class="tb-tl-attr-footer">${footerHtml}</div>
        </div>
      `;
    }

    root.innerHTML = html;
  } else {
    root.querySelectorAll(".tb-tl-mode-pill").forEach(pill => {
      const inp = pill.querySelector('input[type="radio"]');
      if (inp) {
        const isCur = inp.value === mode;
        inp.checked = isCur;
        pill.classList.toggle("active", isCur);
      }
    });
  }

  renderTimelineAttributeList(root);
}

function updateBuilderUI() {
  const count = templateBuilderState.selectedTables.length;
  const countEl = document.getElementById("tb-table-count");
  if (countEl) {
    countEl.textContent = count.toString();
  }

  const headerBtn = document.getElementById("tb-header-toggle-btn");
  const headerBadge = document.getElementById("tb-header-badge");

  if (headerBtn) {
    // Показываем кнопку в шапке ТОЛЬКО если есть хотя бы 1 таблица в заготовках
    headerBtn.style.display = count > 0 ? "inline-flex" : "none";
    headerBtn.classList.toggle("active", templateBuilderState.isOpen);
  }
  if (headerBadge) {
    headerBadge.textContent = count > 0 ? count.toString() : "";
    headerBadge.style.display = count > 0 ? "inline-flex" : "none";
  }

  const listContainer = document.getElementById("tb-tables-list");
  renderTableList(listContainer);

  // Управление видимостью чек-бокса Timeline Slicing и панели выбора полей
  const timelineGroup = document.getElementById("tb-timeline-group");
  const timelineCheckbox = document.getElementById("tb-timeline-checkbox");
  const settingsGrid = timelineGroup?.closest(".tb-settings-grid") || document.querySelector("#template-builder-drawer .tb-settings-grid");
  const canSlicing = canApplyTimelineSlicing(templateBuilderState.selectedTables, window.catalogData);

  if (timelineGroup) {
    if (canSlicing) {
      timelineGroup.style.display = "flex";
      timelineGroup.classList.add("tb-visible");
      if (timelineCheckbox) {
        timelineCheckbox.checked = !!templateBuilderState.enableTimelineSlicing;
      }
    } else {
      timelineGroup.style.display = "none";
      timelineGroup.classList.remove("tb-visible");
      templateBuilderState.enableTimelineSlicing = false;
      if (timelineCheckbox) {
        timelineCheckbox.checked = false;
      }
    }
  }

  const tlAttrRoot = ensureTimelineAttrRoot(settingsGrid);
  if (tlAttrRoot) {
    renderTimelineAttributePanel(tlAttrRoot);
  }

  const resultContainer = document.getElementById("tb-result-container");
  renderOutput(resultContainer);
}

// ============================================================================
// ИЗМЕНЕНИЕ ШИРИНЫ ШТОРКИ МЫШЬЮ (Resizer)
// ============================================================================

function initDrawerResizer() {
  const drawer = document.getElementById("template-builder-drawer");
  const resizer = document.getElementById("tb-resizer");
  if (!drawer || !resizer) return;

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;

  resizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    isResizing = true;
    startX = e.clientX;
    startWidth = drawer.offsetWidth;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    resizer.classList.add("is-resizing");
    drawer.classList.add("tb-is-resizing-drawer");
  });

  document.addEventListener("mousemove", (e) => {
    if (!isResizing) return;
    const delta = startX - e.clientX;
    let newWidth = startWidth + delta;
    const minWidth = 360;
    const maxWidth = Math.min(window.innerWidth - 80, 1200);
    if (newWidth < minWidth) newWidth = minWidth;
    if (newWidth > maxWidth) newWidth = maxWidth;
    drawer.style.width = `${newWidth}px`;
  });

  document.addEventListener("mouseup", () => {
    if (isResizing) {
      isResizing = false;
      document.body.style.cursor = "default";
      document.body.style.userSelect = "auto";
      resizer.classList.remove("is-resizing");
      drawer.classList.remove("tb-is-resizing-drawer");
    }
  });
}

// ============================================================================
// ИНИЦИАЛИЗАЦИЯ
// ============================================================================

export function initTemplateBuilder() {
  // Подписываемся на обновления состояния
  templateBuilderState.subscribe(updateBuilderUI);

  // Инициализируем Drag and Drop
  initDragAndDrop();

  // Инициализируем изменение ширины панели мышью (ползунок/ресайзер)
  initDrawerResizer();

  const joinTypeSelect = document.getElementById("tb-join-type-select");
  if (joinTypeSelect) {
    joinTypeSelect.addEventListener("change", (e) => {
      templateBuilderState.defaultJoinType = e.target.value;
      if (templateBuilderState.generatedSql) {
        generateTemplateSql();
      }
    });
  }

  const timelineCheckbox = document.getElementById("tb-timeline-checkbox");
  if (timelineCheckbox) {
    timelineCheckbox.addEventListener("change", (e) => {
      templateBuilderState.enableTimelineSlicing = e.target.checked;
      if (templateBuilderState.generatedSql) {
        generateTemplateSql({ scrollToResult: false });
      } else {
        templateBuilderState.notify();
      }
    });
  }

  // Кнопка справки Timeline Slicing (?)
  const helpBtn = document.getElementById("tb-timeline-help-btn");
  if (helpBtn) {
    helpBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openTimelineSlicingHelpModal();
    });
  }

  // Закрытие модального окна справки при клике на оверлей вне карточки
  const helpModal = document.getElementById("tb-timeline-help-modal");
  if (helpModal) {
    helpModal.addEventListener("click", (e) => {
      if (e.target === helpModal) {
        closeTimelineSlicingHelpModal();
      }
    });
  }

  // Закрытие по нажатию клавиши Escape
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const modal = document.getElementById("tb-timeline-help-modal");
      if (modal && (modal.classList.contains("open") || modal.style.display !== "none")) {
        e.preventDefault();
        closeTimelineSlicingHelpModal();
        return;
      }
      if (templateBuilderState.isOpen) {
        e.preventDefault();
        toggleTemplateBuilder(false);
      }
    }
  });

  // Синхронизация ширины/позиции шторки при ресайзе окна
  window.addEventListener("resize", () => {
    if (templateBuilderState.isOpen) {
      syncTemplateBuilderPosition();
      if (templateBuilderState.viewMode === "graph") {
        const viewContent = document.getElementById("tb-view-content");
        if (viewContent) {
          const plan = buildJoinPlan(templateBuilderState.selectedTables, {
            catalogData: window.catalogData || null,
            baseTableKey: templateBuilderState.baseTableKey,
            defaultJoinType: templateBuilderState.defaultJoinType,
            userSelectedSources: templateBuilderState.userSelectedSources,
            userSelectedParents: templateBuilderState.userSelectedParents
          });
          const tree = buildHierarchyTree(plan.fromTable, plan.joinPlan, plan.aliasMap);
          drawGraphEdges(viewContent, tree);
        }
      }
    }
  });

  // Закрытие панели при клике мышкой вне шторки:
  // ПРАВИЛО: Никакой клик в левой боковой панели (сайдбаре) не должен сворачивать правую панель.
  // Только клики в центральной рабочей области (.content) должны сворачивать правую панель.
  let mouseDownTarget = null;

  document.addEventListener("mousedown", (e) => {
    mouseDownTarget = e.target;
  });

  document.addEventListener("click", (e) => {
    if (!templateBuilderState.isOpen) return;
    const drawer = document.getElementById("template-builder-drawer");
    if (!drawer) return;

    // 1. Если клик или нажатие мыши началось внутри панели — не закрываем
    if (drawer.contains(e.target) || (mouseDownTarget && drawer.contains(mouseDownTarget))) {
      return;
    }

    // 2. Если клик по кнопке в шапке (у неё собственный обработчик toggle)
    if (e.target.closest("#tb-header-toggle-btn")) return;

    // 3. Если клик по тосту или краевой зоне
    if (e.target.closest(".tb-toast") || e.target.closest("#tb-edge-dropzone")) return;

    // 4. Если в этот момент происходил ресайз или перетаскивание таблицы
    if (document.body.classList.contains("tb-dragging-active") || drawer.classList.contains("tb-is-resizing-drawer")) {
      return;
    }

    // 5. ЖЕСТКОЕ ПРАВИЛО: никакой клик в левой боковой панели не должен сворачивать правую панель
    // Проверяем как по DOM-структуре (#sidebar, #sidebarToggleBtn, #resizer),
    // так и геометрически по координатам левой панели (на случай динамических элементов или скроллбара)
    const sidebar = document.getElementById("sidebar");
    if (e.target.closest("#sidebar") || e.target.closest("#sidebarToggleBtn") || e.target.closest("#resizer") ||
      (mouseDownTarget && (mouseDownTarget.closest("#sidebar") || mouseDownTarget.closest("#sidebarToggleBtn") || mouseDownTarget.closest("#resizer")))) {
      return;
    }
    if (sidebar) {
      const sidebarRect = sidebar.getBoundingClientRect();
      if (e.clientX <= (sidebarRect.right + 10)) {
        return;
      }
    }

    // 6. Только клики в центральной рабочей области (.content) сворачивают правую панель
    const contentArea = document.querySelector(".content");
    if (contentArea && contentArea.contains(e.target)) {
      toggleTemplateBuilder(false);
    }
  });

  // Первоначальный рендер
  updateBuilderUI();
}

// Экспортируем в глобальную область для вызовов из HTML
window.toggleTemplateBuilder = toggleTemplateBuilder;
window.setTemplateBaseTable = setBaseTable;
window.removeTableFromTemplateBuilder = removeTableFromBuilder;
window.clearBuilderTables = clearBuilderTables;
window.setTableJoinSource = setTableJoinSource;
window.setTemplateTableParent = setTableParent;
window.setTemplateViewMode = setTemplateViewMode;
window.toggleTableFilterBox = toggleTableFilterBox;
window.setTableFilter = setTableFilter;
window.clearTableFilter = clearTableFilter;
window.addMissingTable = function (db, schema, table) {
  addTableToBuilder({ db, schema, table });
};
window.generateTemplateSql = generateTemplateSql;
window.openTimelineSlicingHelpModal = openTimelineSlicingHelpModal;
window.closeTimelineSlicingHelpModal = closeTimelineSlicingHelpModal;
window.copyTemplateSql = function (btn) {
  const sql = templateBuilderState.generatedSql;
  if (!sql) return;
  copyText(sql, btn);
};
