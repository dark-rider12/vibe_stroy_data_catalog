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
  getScdFilterCapabilities,
  TECHNICAL_COLUMN_NAMES
} from "../utils/sqlJoinInference.js";
import { parseSqlToBuilderState, normalizeDateTimeCastType, isDateLikeValue } from "../utils/sqlToBuilderParser.js";
import { copyText } from "../utils/helpers.js";
import { renderGraphView, drawGraphEdges } from "./templateBuilderGraphView.js";

// ============================================================================
// СОСТОЯНИЕ (State Store)
// ============================================================================

const TB_UI_MODE_STORAGE_KEY = "tb_ui_mode";

function readInitialUiMode() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(TB_UI_MODE_STORAGE_KEY);
      if (saved === "expert" || saved === "simple") {
        return saved;
      }
    }
  } catch {
    // Игнорируем ограничения доступа к localStorage (file:// или private mode)
  }
  return "simple";
}

export const templateBuilderState = {
  isOpen: false,
  uiMode: readInitialUiMode(), // "simple" | "expert"
  isSimpleSettingsExpanded: false,
  selectedTables: [], // Array<{ db, schema, table, fullId }>
  baseTableKey: null, // tableKey главной таблицы (FROM)
  userSelectedSources: {}, // Map<tableKey, sourceId> - пользовательский выбор источника связи
  userSelectedParents: {}, // Map<tableKey, parentTableKey> - пользовательский выбор родительской таблицы (ветвление JOIN)
  userTableFilters: {}, // Map<tableKey, string> - пользовательские WHERE-фильтры на таблицы
  expandedFilterKeys: {}, // Map<tableKey, boolean> - раскрытые строки фильтров в карточках
  graphViewTransform: { scale: 1, tx: 0, ty: 0, initialized: false },
  defaultJoinType: "LEFT JOIN",
  enableTimelineSlicing: false, // Режим нарезки временных интервалов SCD2
  timelineAttributeMode: "all", // "all" (все поля) | "selected" (только выбранные поля)
  timelineSelectedColumns: {}, // Map<tableKey, Array<string>> - выбранные поля для нарезки
  timelineColumnFilter: "", // Строка быстрого поиска полей в Timeline Slicing
  timelineCollapsedTables: {}, // Map<tableKey, boolean> - свернутые секции таблиц в селекторе полей
  filterIsActiveOnly: false, // Добавлять is_active = true для таблиц-измерений DDS (SCD2)
  factDateSliceColumns: {}, // Map<fromTableKey, columnName> - выбранное поле даты факта DDS для BETWEEN
  enableDmReportDateSlice: false, // Добавлять report_date BETWEEN dwh_start_date AND dwh_end_date для витрин DM
  userCustomConditions: {}, // Map<tableKey, { parentKey, joinType, conditionTemplate }> — ON-условия из импортированного SQL
  importWarnings: null, // Array<string> | null — предупреждения последнего импорта SQL
  computedColumns: [], // Array<{ id, alias, kind: "boolean"|"number", value, expression }> — расчётные поля-константы в SELECT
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

  // Автоматически обновляем SQL без прыжка скролла
  syncSqlAndNotify();

  return true;
}

/**
 * Открывает Генератор шаблонов с указанной таблицей:
 * - если в шаблоне ещё нет таблиц — начинает шаблон с неё (FROM) и открывает шторку;
 * - если в шаблоне уже есть таблицы — добавляет её в граф связей к последней добавленной таблице и открывает шторку;
 * - если таблица уже в шаблоне — просто открывает шторку.
 * @param {object} tableObj { db, schema, table }
 * @returns {boolean}
 */
export function openOrAddTableToBuilder(tableObj) {
  if (!tableObj || !tableObj.table) return false;

  const key = getTableKey(tableObj);
  const existing = templateBuilderState.selectedTables;
  const alreadyExists = existing.some(t => getTableKey(t) === key);

  let addOptions = {};
  if (!alreadyExists && existing.length > 0) {
    const lastTable = existing[existing.length - 1];
    const lastKey = getTableKey(lastTable);
    if (lastKey && lastKey !== key) {
      addOptions = { parentKey: lastKey };
    }
  }

  toggleTemplateBuilder(true);

  if (alreadyExists) {
    showToast(`Таблица ${tableObj.table} уже в шаблоне`, "info");
    return false;
  }

  return addTableToBuilder(tableObj, addOptions);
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
  delete templateBuilderState.factDateSliceColumns[normKey];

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
  } else {
    syncSqlAndNotify();
  }
}

/**
 * Устанавливает таблицу в качестве базовой (FROM).
 * @param {string} tableKey 
 */
export function setBaseTable(tableKey) {
  templateBuilderState.baseTableKey = tableKey.toLowerCase();
  syncSqlAndNotify();
}

/**
 * Переключает источник связи для выбранной таблицы в плане соединения.
 * @param {string} tableKey 
 * @param {string} sourceId 
 */
export function setTableJoinSource(tableKey, sourceId) {
  if (!tableKey) return;
  templateBuilderState.userSelectedSources[tableKey.toLowerCase()] = sourceId;

  syncSqlAndNotify();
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

  syncSqlAndNotify();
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

  syncSqlAndNotify();

  return true;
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

  syncSqlAndNotify();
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

  if (templateBuilderState.timelineAttributeMode === "selected") {
    syncSqlAndNotify();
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

  if (templateBuilderState.timelineAttributeMode === "selected") {
    syncSqlAndNotify();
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

  if (templateBuilderState.timelineAttributeMode === "selected") {
    syncSqlAndNotify();
  } else {
    templateBuilderState.notify();
  }
}

// ============================================================================
// РАСЧЁТНЫЕ ПОЛЯ-КОНСТАНТЫ (computedColumns)
// ============================================================================

const NEW_COMPUTED_EDITOR_ID = "__new__";
let activeComputedEditorId = null;
let computedColumnSeq = 0;

function nextComputedColumnId() {
  computedColumnSeq += 1;
  return `cc_ui_${computedColumnSeq}`;
}

/**
 * Приводит ввод пользователя к внутреннему представлению расчётного поля.
 * @returns {{id:string, alias:string, kind:string, value:boolean|string, castType?:string|null, expression:string}|null}
 */
function normalizeComputedColumnInput(input, forcedId = null) {
  if (!input || typeof input !== "object") return null;
  const alias = String(input.alias || "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) return null;

  const kind = input.kind === "number"
    ? "number"
    : (input.kind === "date" ? "date" : "boolean");

  if (kind === "date") {
    const raw = String(input.value ?? "").trim();
    if (!isDateLikeValue(raw)) return null;
    const rawCast = String(input.castType ?? "").trim();
    const castType = rawCast ? normalizeDateTimeCastType(rawCast) : null;
    if (rawCast && !castType) return null;
    const literal = `'${raw.replace(/'/g, "''")}'`;
    return {
      id: forcedId || input.id || nextComputedColumnId(),
      alias,
      kind,
      value: raw,
      castType,
      expression: castType ? `${literal}::${castType}` : literal
    };
  }

  if (kind === "number") {
    const raw = String(input.value ?? "").trim();
    if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(raw)) return null;
    return {
      id: forcedId || input.id || nextComputedColumnId(),
      alias,
      kind,
      value: raw,
      expression: raw
    };
  }

  const raw = input.value;
  const boolValue = raw === true || raw === "true" || raw === 1 || raw === "1";
  return {
    id: forcedId || input.id || nextComputedColumnId(),
    alias,
    kind,
    value: boolValue,
    expression: boolValue ? "true" : "false"
  };
}

/**
 * Добавляет расчётное поле-константу. При совпадении имени обновляет существующее.
 * @returns {boolean}
 */
export function addComputedColumn(input = {}) {
  const normalized = normalizeComputedColumnInput(input);
  if (!normalized) return false;

  const existing = (templateBuilderState.computedColumns || [])
    .find(c => c.alias.toLowerCase() === normalized.alias.toLowerCase());
  if (existing) {
    return updateComputedColumn(existing.id, normalized);
  }

  templateBuilderState.computedColumns = [...(templateBuilderState.computedColumns || []), normalized];
  syncSqlAndNotify();
  return true;
}

/**
 * Обновляет расчётное поле по id.
 * @returns {boolean}
 */
export function updateComputedColumn(id, patch = {}) {
  const list = templateBuilderState.computedColumns || [];
  const idx = list.findIndex(c => c.id === id);
  if (idx < 0) return false;

  const merged = normalizeComputedColumnInput({ ...list[idx], ...patch }, list[idx].id);
  if (!merged) return false;

  // Не допускаем дубль имени: если новый алиас занят другим полем — отклоняем
  const duplicate = list.some((c, i) => i !== idx && c.alias.toLowerCase() === merged.alias.toLowerCase());
  if (duplicate) return false;

  const next = list.slice();
  next[idx] = merged;
  templateBuilderState.computedColumns = next;
  syncSqlAndNotify();
  return true;
}

/**
 * Удаляет расчётное поле по id.
 * @returns {boolean}
 */
export function removeComputedColumn(id) {
  const list = templateBuilderState.computedColumns || [];
  const next = list.filter(c => c.id !== id);
  if (next.length === list.length) return false;
  templateBuilderState.computedColumns = next;
  syncSqlAndNotify();
  return true;
}

/**
 * Возвращает нижний регистр имён расчётных полей, совпадающих с реальными колонками таблиц.
 */
function getComputedConflictNames(list) {
  const result = new Set();
  if (!Array.isArray(list) || list.length === 0) return result;
  const aliasSet = new Set(list.map(c => c.alias.toLowerCase()));
  const catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null;
  for (const t of templateBuilderState.selectedTables || []) {
    for (const col of getTableColumnObjects(t, catalogData)) {
      const low = (col.name || "").toLowerCase();
      if (aliasSet.has(low)) result.add(low);
    }
  }
  return result;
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
  templateBuilderState.filterIsActiveOnly = false;
  templateBuilderState.factDateSliceColumns = {};
  templateBuilderState.enableDmReportDateSlice = false;
  templateBuilderState.userCustomConditions = {};
  templateBuilderState.importWarnings = null;
  templateBuilderState.computedColumns = [];
  templateBuilderState.isSimpleSettingsExpanded = false;
  templateBuilderState.graphViewTransform = { scale: 1, tx: 0, ty: 0, initialized: false };
  templateBuilderState.generatedSql = "";
  templateBuilderState.notify();
}

/**
 * Переключает режим отображения интерфейса конструктора: "simple" | "expert".
 * @param {string} mode
 */
export function setBuilderUiMode(mode) {
  if (mode !== "simple" && mode !== "expert") return;
  if (templateBuilderState.uiMode === mode) return;
  templateBuilderState.uiMode = mode;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(TB_UI_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Игнорируем ограничения доступа к localStorage
  }
  templateBuilderState.notify();
}

/**
 * Сворачивает или разворачивает панель дополнительных настроек в простом режиме.
 * @param {boolean} [forceState]
 */
export function toggleSimpleSettings(forceState) {
  const next = typeof forceState === "boolean"
    ? forceState
    : !templateBuilderState.isSimpleSettingsExpanded;
  templateBuilderState.isSimpleSettingsExpanded = next;
  templateBuilderState.notify();
}

/**
 * Плавно прокручивает содержимое конструктора к предпросмотру сгенерированного SQL.
 */
export function scrollToTemplateSqlPreview() {
  if (!templateBuilderState.generatedSql && templateBuilderState.selectedTables.length > 0) {
    generateTemplateSql({ scrollToResult: true });
    return;
  }
  const previewEl = document.getElementById("tb-sql-preview") || document.getElementById("tb-result-container");
  if (previewEl && typeof previewEl.scrollIntoView === "function") {
    previewEl.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/**
 * Копирует сгенерированный SQL (или предварительно перегенерирует его, если таблица добавлена).
 * @param {HTMLElement} [btn]
 */
export function copyTemplateSql(btn) {
  if (!templateBuilderState.generatedSql && templateBuilderState.selectedTables.length > 0) {
    generateTemplateSql({ scrollToResult: false });
  }
  const sql = templateBuilderState.generatedSql;
  if (!sql) {
    if (templateBuilderState.selectedTables.length > 0) {
      if (templateBuilderState.uiMode === "simple" && !templateBuilderState.isSimpleSettingsExpanded) {
        templateBuilderState.isSimpleSettingsExpanded = true;
        templateBuilderState.notify();
      }
      generateTemplateSql({ scrollToResult: true });
    }
    return;
  }
  copyText(sql, btn);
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

function syncSqlAndNotify({ skipNotify = false } = {}) {
  if (templateBuilderState.selectedTables.length > 0) {
    generateTemplateSql({ scrollToResult: false, skipNotify });
  } else {
    templateBuilderState.generatedSql = "";
    if (!skipNotify) {
      templateBuilderState.notify();
    }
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
    if (templateBuilderState.selectedTables.length > 0) {
      generateTemplateSql({ scrollToResult: false, skipNotify: true });
    }
    return;
  }

  syncSqlAndNotify();
}

/**
 * Очищает и сворачивает WHERE-фильтр для указанной таблицы.
 */
export function clearTableFilter(tableKey) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  delete templateBuilderState.userTableFilters[normKey];
  delete templateBuilderState.expandedFilterKeys[normKey];

  syncSqlAndNotify();
}

/**
 * Переключает фильтр актуальных версий (is_active = true) для таблиц-измерений DDS (SCD2).
 */
export function setFilterIsActiveOnly(enabled) {
  const next = !!enabled;
  templateBuilderState.filterIsActiveOnly = next;
  if (next) {
    templateBuilderState.enableDmReportDateSlice = false;
    templateBuilderState.factDateSliceColumns = {};
  }
  syncSqlAndNotify();
}

/**
 * Выбирает date/timestamp-колонку таблицы-факта DDS (FROM) для условия BETWEEN в джойнах DDS-измерений.
 */
export function setFactDateSliceColumn(tableKey, colName) {
  if (!tableKey) return;
  const normKey = tableKey.toLowerCase();
  const trimmed = typeof colName === "string" ? colName.trim() : "";
  if (trimmed) {
    templateBuilderState.factDateSliceColumns[normKey] = trimmed;
    templateBuilderState.filterIsActiveOnly = false;
    templateBuilderState.enableDmReportDateSlice = false;
  } else {
    delete templateBuilderState.factDateSliceColumns[normKey];
  }
  syncSqlAndNotify();
}

/**
 * Переключает условие report_date BETWEEN dwh_start_date AND dwh_end_date для витрины DM (FROM).
 */
export function setDmReportDateSlice(enabled) {
  const next = !!enabled;
  templateBuilderState.enableDmReportDateSlice = next;
  if (next) {
    templateBuilderState.filterIsActiveOnly = false;
    templateBuilderState.factDateSliceColumns = {};
  }
  syncSqlAndNotify();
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
    const hasComputed = !isSlicing && (templateBuilderState.computedColumns || []).length > 0;
    if (selectedCount === 0 && !hasComputed) {
      if (scrollToResult) {
        showToast(
          isSlicing ? "Отметьте хотя бы одно поле для нарезки изменений" : "Отметьте хотя бы одно поле для SELECT",
          "warning"
        );
      } else {
        templateBuilderState.generatedSql = "";
        if (skipNotify) {
          renderOutput(document.getElementById("tb-result-container"));
          syncDrawerStickyFooter();
        } else {
          templateBuilderState.notify();
        }
      }
      return;
    }
  }

  const activeBaseKey = (
    templateBuilderState.baseTableKey &&
    templateBuilderState.selectedTables.some(t => getTableKey(t) === templateBuilderState.baseTableKey)
  )
    ? templateBuilderState.baseTableKey
    : getTableKey(templateBuilderState.selectedTables[0]);
  const factDateSliceColumn = activeBaseKey
    ? (templateBuilderState.factDateSliceColumns[activeBaseKey] || "")
    : "";

  const sql = generateSqlTemplate(templateBuilderState.selectedTables, {
    catalogData: catalogData,
    baseTableKey: templateBuilderState.baseTableKey,
    defaultJoinType: templateBuilderState.defaultJoinType,
    userSelectedSources: templateBuilderState.userSelectedSources,
    userSelectedParents: templateBuilderState.userSelectedParents,
    userCustomConditions: templateBuilderState.userCustomConditions,
    enableTimelineSlicing: templateBuilderState.enableTimelineSlicing,
    timelineColumns: isSelectedAttrMode ? templateBuilderState.timelineSelectedColumns : null,
    selectedColumns: isSelectedAttrMode ? templateBuilderState.timelineSelectedColumns : null,
    userTableFilters: templateBuilderState.userTableFilters,
    filterIsActiveOnly: isSlicing ? false : !!templateBuilderState.filterIsActiveOnly,
    factDateSliceColumn: isSlicing ? "" : factDateSliceColumn,
    enableDmReportDateSlice: isSlicing ? false : !!templateBuilderState.enableDmReportDateSlice,
    computedColumns: isSlicing ? [] : (templateBuilderState.computedColumns || [])
  });

  templateBuilderState.generatedSql = sql;
  if (skipNotify) {
    renderOutput(document.getElementById("tb-result-container"));
    syncDrawerStickyFooter();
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
// ИМПОРТ SQL В КОНСТРУКТОР (SQL → Граф)
// ============================================================================

/**
 * Разбирает существующий SQL-скрипт витрины в состояние конструктора и открывает шторку.
 * @param {string} rawSql — исходный текст скрипта (может содержать CTAS/INSERT/SELECT)
 * @param {object} [options] — { contextDb?: string }
 */
export function importSqlToTemplateBuilder(rawSql, options = {}) {
  const catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null;
  const result = parseSqlToBuilderState(rawSql, catalogData, options);

  if (!result.ok) {
    const features = result.unsupportedFeatures?.length
      ? `\n• ${result.unsupportedFeatures.join("\n• ")}`
      : "";
    showToast(`Нельзя разобрать скрипт: ${result.reason}${features}`, "warning");
    return false;
  }

  const patch = result.statePatch;

  // Сбрасываем текущее состояние и применяем патч
  templateBuilderState.selectedTables = patch.selectedTables || [];
  templateBuilderState.baseTableKey = patch.baseTableKey || null;
  templateBuilderState.defaultJoinType = patch.defaultJoinType || "LEFT JOIN";
  templateBuilderState.userSelectedParents = patch.userSelectedParents || {};
  templateBuilderState.userSelectedSources = patch.userSelectedSources || {};
  templateBuilderState.userCustomConditions = patch.userCustomConditions || {};
  templateBuilderState.userTableFilters = patch.userTableFilters || {};
  // Режим выбора колонок: если импортированный скрипт явно перечислил колонки,
  // переводим конструктор в режим "selected", чтобы сразу показать точный набор полей из скрипта.
  // Если скрипт содержал только звездочки (SELECT * / alias.*), остаётся режим "all".
  templateBuilderState.timelineAttributeMode = patch.timelineAttributeMode === "selected" ? "selected" : "all";
  templateBuilderState.timelineSelectedColumns = patch.timelineSelectedColumns || {};
  templateBuilderState.computedColumns = (patch.computedColumns || [])
    .map(c => normalizeComputedColumnInput(c, c?.id))
    .filter(Boolean);
  activeComputedEditorId = null;

  // Сбрасываем производные состояния
  templateBuilderState.expandedFilterKeys = {};
  templateBuilderState.enableTimelineSlicing = false;
  templateBuilderState.timelineColumnFilter = "";
  templateBuilderState.timelineCollapsedTables = {};
  templateBuilderState.filterIsActiveOnly = false;
  templateBuilderState.factDateSliceColumns = {};
  templateBuilderState.enableDmReportDateSlice = false;
  templateBuilderState.graphViewTransform = { scale: 1, tx: 0, ty: 0, initialized: false };

  // Сохраняем предупреждения импорта для показа баннера
  templateBuilderState.importWarnings = (result.warnings && result.warnings.length > 0)
    ? result.warnings
    : null;

  toggleTemplateBuilder(true);
  syncSqlAndNotify();

  return true;
}

/**
 * Закрывает баннер отчёта об импорте.
 */
export function dismissImportBanner() {
  templateBuilderState.importWarnings = null;
  const banner = document.getElementById("tb-import-banner");
  if (banner) banner.remove();
}

/**
 * Рендерит или скрывает баннер-сводку об импорте SQL внутри шторки конструктора.
 */
function renderImportBanner(drawerEl) {
  if (!drawerEl) return;

  const existing = document.getElementById("tb-import-banner");
  const warnings = templateBuilderState.importWarnings;

  if (!warnings) {
    if (existing) existing.remove();
    return;
  }

  const listHtml = warnings
    .map(w => `<li class="tb-import-banner-item">${escapeHtml(w)}</li>`)
    .join("");

  const html = `
    <div id="tb-import-banner" class="tb-import-banner" role="alert">
      <div class="tb-import-banner-header">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        <strong>Скрипт разобран — проверьте предупреждения</strong>
        <button type="button" class="tb-import-banner-close" onclick="window.dismissImportBanner()" title="Закрыть">✕</button>
      </div>
      <ul class="tb-import-banner-list">${listHtml}</ul>
    </div>
  `;

  if (existing) {
    existing.outerHTML = html;
  } else {
    // Вставляем перед списком таблиц
    const listContainer = drawerEl.querySelector("#tb-tables-list");
    if (listContainer) {
      listContainer.insertAdjacentHTML("beforebegin", html);
    }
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
    userSelectedParents: templateBuilderState.userSelectedParents,
    userCustomConditions: templateBuilderState.userCustomConditions
  });

  const tree = buildHierarchyTree(plan.fromTable, plan.joinPlan, plan.aliasMap);
  latestTreeNodesByKey = tree.nodesByKey || new Map();

  container.innerHTML = `<div id="tb-view-content" class="tb-view-content"></div>`;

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
    onClearFilter: (tblKey) => clearTableFilter(tblKey),
    onSwitchToExpert: () => setBuilderUiMode("expert")
  };

  renderGraphView(viewContent, callbacks);
}

export function renderOutput(container) {
  if (!container) return;
  const sql = templateBuilderState.generatedSql;

  if (!sql) {
    container.innerHTML = "";
    container.style.display = "none";
    return;
  }

  const hasTodoSql = sql.includes("/* TODO");
  const warningBannerHtml = hasTodoSql
    ? `
      <div class="tb-result-warning" role="alert">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2">
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
          <line x1="12" y1="9" x2="12" y2="13"></line>
          <line x1="12" y1="17" x2="12.01" y2="17"></line>
        </svg>
        <span><strong>Скрипт в таком виде не запустится:</strong> для части таблиц не найдены условия <code>ON</code> (<code>/* TODO */</code>). Укажите ключи вручную, выберите другую родительскую таблицу или добавьте промежуточную таблицу.</span>
      </div>
    `
    : "";

  container.style.display = "block";
  container.innerHTML = `
    <div class="tb-result-box ${hasTodoSql ? 'tb-result-box--warning' : ''}">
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
      ${warningBannerHtml}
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

function ensureScdFiltersRoot(settingsGrid, tlAttrRoot = null) {
  let root = document.getElementById("tb-scd-filters-root");
  if (!root && settingsGrid) {
    root = document.createElement("div");
    root.id = "tb-scd-filters-root";
    root.className = "tb-scd-filters-root";
    if (tlAttrRoot && tlAttrRoot.parentElement === settingsGrid) {
      settingsGrid.insertBefore(root, tlAttrRoot);
    } else {
      settingsGrid.appendChild(root);
    }
  } else if (root && settingsGrid) {
    if (tlAttrRoot && tlAttrRoot.parentElement === settingsGrid) {
      if (root.parentElement !== settingsGrid || root.nextElementSibling !== tlAttrRoot) {
        settingsGrid.insertBefore(root, tlAttrRoot);
      }
    } else if (root.parentElement !== settingsGrid) {
      settingsGrid.appendChild(root);
    }
  }

  if (root && !root.dataset.scdBound) {
    root.dataset.scdBound = "1";
    root.addEventListener("change", (e) => {
      const target = e.target;
      if (!target) return;
      if (target.id === "tb-is-active-checkbox") {
        setFilterIsActiveOnly(target.checked);
      } else if (target.id === "tb-fact-date-select") {
        setFactDateSliceColumn(target.dataset.fromKey, target.value);
      } else if (target.id === "tb-dm-report-date-checkbox") {
        setDmReportDateSlice(target.checked);
      }
    });
  }

  return root;
}

function renderScdFiltersPanel(root, catalogData, isSlicing) {
  if (!root) return;
  const tables = templateBuilderState.selectedTables;
  if (!tables || tables.length === 0) {
    templateBuilderState.filterIsActiveOnly = false;
    templateBuilderState.enableDmReportDateSlice = false;
    root.innerHTML = "";
    root.dataset.renderKey = "";
    root.classList.remove("is-open");
    return;
  }

  const plan = buildJoinPlan(tables, {
    catalogData,
    baseTableKey: templateBuilderState.baseTableKey,
    defaultJoinType: templateBuilderState.defaultJoinType,
    userSelectedSources: templateBuilderState.userSelectedSources,
    userSelectedParents: templateBuilderState.userSelectedParents
  });
  const caps = getScdFilterCapabilities(plan, catalogData);

  if (!caps.hasAnyDdsDim) {
    templateBuilderState.filterIsActiveOnly = false;
  }
  if (!caps.dmReportDateCol) {
    templateBuilderState.enableDmReportDateSlice = false;
  }

  const showIsActive = caps.hasAnyDdsDim;
  const showFactDate = caps.fromDateColumns.length > 0;
  const showDmReportDate = Boolean(caps.dmReportDateCol);

  if (!showIsActive && !showFactDate && !showDmReportDate) {
    root.innerHTML = "";
    root.dataset.renderKey = "";
    root.classList.remove("is-open");
    return;
  }

  root.classList.add("is-open");

  const fromKey = plan.fromKey || getTableKey(plan.fromTable);
  const fromAlias = plan.fromAlias || "t";
  const rawSelectedFactCol = templateBuilderState.factDateSliceColumns[fromKey] || "";
  const matchedFactCol = caps.fromDateColumns.find(
    c => c.name.toLowerCase() === rawSelectedFactCol.toLowerCase()
  );
  const selectedFactCol = matchedFactCol ? matchedFactCol.name : "";
  if (rawSelectedFactCol && !matchedFactCol) {
    delete templateBuilderState.factDateSliceColumns[fromKey];
  }

  const dmReportChecked = !isSlicing && showDmReportDate && !!templateBuilderState.enableDmReportDateSlice;
  const hasActiveBetween = !isSlicing && (Boolean(selectedFactCol) || dmReportChecked);
  if (hasActiveBetween && templateBuilderState.filterIsActiveOnly) {
    templateBuilderState.filterIsActiveOnly = false;
  }
  const isActiveChecked = !isSlicing && !hasActiveBetween && !!templateBuilderState.filterIsActiveOnly;

  // Взаимное скрытие: при активном BETWEEN скрываем is_active = true, при активном is_active = true скрываем BETWEEN
  const renderIsActive = showIsActive && !hasActiveBetween;
  const renderFactDate = showFactDate && !isActiveChecked;
  const renderDmReportDate = showDmReportDate && !isActiveChecked;

  const renderKey = [
    renderIsActive ? "1" : "0",
    renderFactDate ? "1" : "0",
    renderDmReportDate ? "1" : "0",
    caps.fromIsDdsDim ? "1" : "0",
    caps.hasJoinedDdsDim ? "1" : "0",
    isSlicing ? "1" : "0",
    isActiveChecked ? "1" : "0",
    fromKey,
    fromAlias,
    caps.fromDateColumns.map(c => `${c.name}:${c.type}`).join(","),
    selectedFactCol,
    caps.dmReportDateCol || "",
    dmReportChecked ? "1" : "0"
  ].join("|");

  if (root.dataset.renderKey === renderKey) {
    return;
  }
  root.dataset.renderKey = renderKey;

  const cardsHtml = [];

  if (renderIsActive) {
    let isActiveHint = "";
    if (isSlicing) {
      isActiveHint = "Не применяется при включённом <code>Timeline Slicing</code> — нарезка использует все версии истории.";
    } else if (caps.fromIsDdsDim && caps.hasJoinedDdsDim) {
      isActiveHint = `Добавит <code>${escapeHtml(fromAlias)}.is_active = true</code> в <code>WHERE</code> и <code>&lt;dim&gt;.is_active = true</code> во все <code>JOIN</code> с DDS-измерениями.`;
    } else if (caps.fromIsDdsDim) {
      isActiveHint = `Добавит <code>WHERE ${escapeHtml(fromAlias)}.is_active = true</code> для основной таблицы <code>FROM</code>.`;
    } else {
      isActiveHint = "Добавит <code>&lt;dim&gt;.is_active = true</code> во все условия <code>JOIN</code> с DDS-измерениями.";
    }

    cardsHtml.push(`
      <div class="tb-scd-filter-card ${isActiveChecked ? 'is-active' : ''} ${isSlicing ? 'is-disabled' : ''}">
        <div class="tb-timeline-header-line">
          <label class="tb-checkbox-label" for="tb-is-active-checkbox">
            <input type="checkbox"
                   id="tb-is-active-checkbox"
                   class="tb-checkbox"
                   ${isActiveChecked ? 'checked' : ''}
                   ${isSlicing ? 'disabled' : ''}>
            <span class="tb-checkbox-text">
              <span>Только актуальные записи</span>
              <code class="tb-scd-code">is_active = true</code>
              <span class="tb-timeline-badge">DDS SCD2</span>
            </span>
          </label>
        </div>
        <div class="tb-timeline-hint">${isActiveHint}</div>
      </div>
    `);
  }

  if (renderFactDate) {
    const factDateHint = selectedFactCol
      ? `Во все <code>JOIN</code> с DDS-измерениями добавлено: <code>${escapeHtml(fromAlias)}.${escapeHtml(selectedFactCol)} BETWEEN &lt;dim&gt;.dwh_start_date AND &lt;dim&gt;.dwh_end_date</code>`
      : `Выберите <code>date</code>/<code>timestamp</code>-поле таблицы <code>${escapeHtml(plan.fromTable.table)}</code> — добавит <code>&lt;поле&gt; BETWEEN dwh_start_date AND dwh_end_date</code> во все <code>JOIN</code> с DDS-измерениями.`;

    cardsHtml.push(`
      <div class="tb-scd-filter-card ${selectedFactCol ? 'is-active' : ''}">
        <div class="tb-scd-card-header">
          <label class="tb-scd-card-title" for="tb-fact-date-select">
            <span>Срез DDS-измерений на дату факта</span>
            <span class="tb-timeline-badge">BETWEEN</span>
          </label>
        </div>
        <div class="tb-scd-select-row">
          <select id="tb-fact-date-select"
                  class="tb-select tb-scd-select"
                  data-from-key="${escapeHtml(fromKey)}">
            <option value="">— Не применять (без среза по дате) —</option>
            ${caps.fromDateColumns.map(col => {
              const isSel = col.name.toLowerCase() === selectedFactCol.toLowerCase();
              const title = col.description
                ? `${col.name} (${col.type}) — ${col.description}`
                : `${col.name} (${col.type})`;
              return `<option value="${escapeHtml(col.name)}" ${isSel ? 'selected' : ''} title="${escapeHtml(title)}">${escapeHtml(col.name)} (${escapeHtml(col.type)})</option>`;
            }).join("")}
          </select>
        </div>
        <div class="tb-timeline-hint tb-scd-hint--flush">${factDateHint}</div>
      </div>
    `);
  }

  if (renderDmReportDate) {
    cardsHtml.push(`
      <div class="tb-scd-filter-card ${dmReportChecked ? 'is-active' : ''}">
        <div class="tb-timeline-header-line">
          <label class="tb-checkbox-label" for="tb-dm-report-date-checkbox">
            <input type="checkbox"
                   id="tb-dm-report-date-checkbox"
                   class="tb-checkbox"
                   ${dmReportChecked ? 'checked' : ''}>
            <span class="tb-checkbox-text">
              <span>Срез DDS-измерений по</span>
              <code class="tb-scd-code">${escapeHtml(caps.dmReportDateCol)}</code>
              <span class="tb-timeline-badge">BETWEEN</span>
            </span>
          </label>
        </div>
        <div class="tb-timeline-hint">
          Добавит <code>${escapeHtml(fromAlias)}.${escapeHtml(caps.dmReportDateCol)} BETWEEN &lt;dim&gt;.dwh_start_date AND &lt;dim&gt;.dwh_end_date</code> во все <code>JOIN</code> с DDS-измерениями.
        </div>
      </div>
    `);
  }

  root.innerHTML = cardsHtml.join("");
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
        return;
      }
      const editor = e.target?.closest?.(".tb-computed-editor");
      if (editor) {
        if (e.target.matches?.('[data-computed-field="kind"]')) {
          syncComputedEditorKind(editor);
        } else {
          updateComputedEditorPreview(editor);
        }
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
        return;
      }
      const editor = e.target?.closest?.(".tb-computed-editor");
      if (editor) {
        updateComputedEditorPreview(editor);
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
      } else if (action === "computed-add") {
        activeComputedEditorId = NEW_COMPUTED_EDITOR_ID;
        renderComputedColumnsSection(root);
      } else if (action === "computed-edit") {
        activeComputedEditorId = btn.dataset.computedId || null;
        renderComputedColumnsSection(root);
      } else if (action === "computed-cancel") {
        activeComputedEditorId = null;
        renderComputedColumnsSection(root);
      } else if (action === "computed-save") {
        saveComputedEditor(root);
      } else if (action === "computed-delete") {
        const id = btn.dataset.computedId;
        activeComputedEditorId = null;
        if (id) removeComputedColumn(id);
        renderComputedColumnsSection(root);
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

function getComputedEditorKind(editor) {
  const raw = editor?.querySelector?.('[data-computed-field="kind"]')?.value;
  return raw === "number" ? "number" : (raw === "date" ? "date" : "boolean");
}

function getComputedEditorCastType(editor) {
  return normalizeDateTimeCastType(editor?.querySelector?.('[data-computed-field="cast"]')?.value);
}

function buildEditorDateExpression(value, castType) {
  const literal = `'${String(value).replace(/'/g, "''")}'`;
  return castType ? `${literal}::${castType}` : literal;
}

function updateComputedEditorPreview(editor) {
  if (!editor || typeof editor.querySelector !== "function") return;
  const preview = editor.querySelector("[data-computed-preview]");
  if (!preview) return;
  const alias = editor.querySelector('[data-computed-field="alias"]')?.value?.trim() || "field_name";
  const kind = getComputedEditorKind(editor);

  let expr;
  if (kind === "date") {
    const value = editor.querySelector('[data-computed-field="value-date"]')?.value || "";
    expr = buildEditorDateExpression(value, getComputedEditorCastType(editor));
  } else if (kind === "number") {
    const raw = editor.querySelector('[data-computed-field="value-number"]')?.value || "";
    expr = String(raw).trim() || "0";
  } else {
    const raw = editor.querySelector('[data-computed-field="value-bool"]')?.value || "false";
    expr = raw === "true" ? "true" : "false";
  }

  preview.textContent = `${expr} AS ${alias}`;
}

function syncComputedEditorKind(editor) {
  if (!editor || typeof editor.querySelector !== "function") return;
  const kind = getComputedEditorKind(editor);
  const valueRow = editor.querySelector("[data-computed-value-row]");
  if (valueRow) {
    valueRow.classList.toggle("is-number", kind === "number");
    valueRow.classList.toggle("is-date", kind === "date");
  }
  updateComputedEditorPreview(editor);
}

function saveComputedEditor(root) {
  const editor = root?.querySelector?.(".tb-computed-editor");
  if (!editor) return;
  const alias = editor.querySelector('[data-computed-field="alias"]')?.value || "";
  const kind = getComputedEditorKind(editor);

  const payload = { alias, kind };
  if (kind === "date") {
    payload.value = editor.querySelector('[data-computed-field="value-date"]')?.value || "";
    payload.castType = getComputedEditorCastType(editor);
  } else if (kind === "number") {
    payload.value = editor.querySelector('[data-computed-field="value-number"]')?.value || "";
  } else {
    payload.value = editor.querySelector('[data-computed-field="value-bool"]')?.value || "false";
  }

  const isNew = activeComputedEditorId === NEW_COMPUTED_EDITOR_ID;
  const ok = isNew
    ? addComputedColumn(payload)
    : updateComputedColumn(activeComputedEditorId, payload);

  if (!ok) {
    showToast("Укажите имя поля (латиница, цифры, _) и корректное значение", "warning");
    return;
  }
  activeComputedEditorId = null;
  renderComputedColumnsSection(root);
}

/**
 * Рендерит секцию «Расчётные поля» с чипами и (при необходимости) редактором.
 */
export function renderComputedColumnsSection(root) {
  const section = root?.querySelector?.("#tb-computed-section");
  if (!section) return;

  const list = templateBuilderState.computedColumns || [];
  const conflicts = getComputedConflictNames(list);
  const isSlicing = isTimelineSlicingActive(window.catalogData || null);

  const chips = list.map(item => {
    const isOverride = conflicts.has(item.alias.toLowerCase());
    const baseTitle = isOverride
      ? `Расчётное поле ${item.alias} заменяет одноимённую колонку таблицы в SELECT`
      : `Изменить расчётное поле ${item.alias}`;
    const title = `${baseTitle}\n${item.expression} AS ${item.alias}`;
    const valueText = item.kind === "date" && item.castType
      ? `${item.value} :: ${item.castType}`
      : String(item.value);
    return `
      <button type="button"
              class="tb-computed-chip ${isOverride ? "is-override" : ""} ${item.kind === "date" ? "is-date" : ""}"
              data-tl-action="computed-edit"
              data-computed-id="${escapeHtml(item.id)}"
              title="${escapeHtml(title)}">
        <span class="tb-computed-fn" aria-hidden="true">ƒ</span>
        <span class="tb-computed-chip-name">${escapeHtml(item.alias)}</span>
        <span class="tb-computed-chip-eq">=</span>
        <span class="tb-computed-chip-value">${escapeHtml(valueText)}</span>
        <span class="tb-computed-edit-icon" aria-hidden="true">✎</span>
      </button>
    `;
  }).join("");

  let editorHtml = "";
  if (activeComputedEditorId) {
    const isNew = activeComputedEditorId === NEW_COMPUTED_EDITOR_ID;
    const item = isNew ? null : list.find(c => c.id === activeComputedEditorId);
    if (!isNew && !item) {
      activeComputedEditorId = null;
    } else {
      const kind = item?.kind === "number"
        ? "number"
        : (item?.kind === "date" ? "date" : "boolean");
      const alias = item?.alias || "";
      const boolValue = item && (item.value === true || item.value === "true") ? "true" : "false";
      const numberValue = item && item.kind === "number" ? String(item.value) : "0";
      const dateValue = item && item.kind === "date" ? String(item.value) : "1900-01-01 00:00:00";
      const castType = item && item.kind === "date" ? (item.castType || "") : "";
      let previewExpr = item ? item.expression : "true";
      if (!item) {
        if (kind === "date") previewExpr = buildEditorDateExpression(dateValue, normalizeDateTimeCastType(castType));
        else if (kind === "number") previewExpr = "0";
      }
      const editorId = isNew ? NEW_COMPUTED_EDITOR_ID : item.id;
      const valueRowClass = kind === "number" ? "is-number" : (kind === "date" ? "is-date" : "");
      editorHtml = `
        <div class="tb-computed-editor" data-computed-editor-id="${escapeHtml(editorId)}">
          <div class="tb-computed-editor-row">
            <label class="tb-computed-field">
              <span>Имя поля</span>
              <input type="text" data-computed-field="alias" value="${escapeHtml(alias)}" placeholder="is_active" autocomplete="off">
            </label>
            <label class="tb-computed-field tb-computed-field--kind">
              <span>Тип</span>
              <select data-computed-field="kind">
                <option value="boolean" ${kind === "boolean" ? "selected" : ""}>Флаг</option>
                <option value="number" ${kind === "number" ? "selected" : ""}>Число</option>
                <option value="date" ${kind === "date" ? "selected" : ""}>Дата</option>
              </select>
            </label>
          </div>
          <div class="tb-computed-editor-row tb-computed-editor-value ${valueRowClass}" data-computed-value-row>
            <label class="tb-computed-field tb-computed-field--bool">
              <span>Значение</span>
              <select data-computed-field="value-bool">
                <option value="true" ${boolValue === "true" ? "selected" : ""}>true</option>
                <option value="false" ${boolValue === "false" ? "selected" : ""}>false</option>
              </select>
            </label>
            <label class="tb-computed-field tb-computed-field--number">
              <span>Значение</span>
              <input type="text" data-computed-field="value-number" value="${escapeHtml(numberValue)}" placeholder="0" inputmode="decimal" autocomplete="off">
            </label>
            <label class="tb-computed-field tb-computed-field--date">
              <span>Значение</span>
              <input type="text" data-computed-field="value-date" value="${escapeHtml(dateValue)}" placeholder="1900-01-01 00:00:00" autocomplete="off">
            </label>
            <label class="tb-computed-field tb-computed-field--cast">
              <span>Приведение</span>
              <select data-computed-field="cast">
                <option value="" ${castType === "" ? "selected" : ""}>без приведения</option>
                <option value="date" ${castType === "date" ? "selected" : ""}>date</option>
                <option value="timestamp" ${castType === "timestamp" ? "selected" : ""}>timestamp</option>
                <option value="timestamptz" ${castType === "timestamptz" ? "selected" : ""}>timestamptz</option>
                <option value="time" ${castType === "time" ? "selected" : ""}>time</option>
              </select>
            </label>
          </div>
          <div class="tb-computed-editor-preview" data-computed-preview>${escapeHtml(previewExpr)} AS ${escapeHtml(alias || "field_name")}</div>
          <div class="tb-computed-editor-actions">
            ${item
              ? `<button type="button" class="tb-computed-btn tb-computed-btn--danger" data-tl-action="computed-delete" data-computed-id="${escapeHtml(item.id)}">Удалить</button>`
              : `<span></span>`}
            <button type="button" class="tb-computed-btn" data-tl-action="computed-cancel">Отмена</button>
            <button type="button" class="tb-computed-btn tb-computed-btn--primary" data-tl-action="computed-save">Готово</button>
          </div>
        </div>
      `;
    }
  }

  const emptyHint = list.length === 0 && !editorHtml
    ? `<span class="tb-computed-empty">Нет расчётных полей</span>`
    : "";

  const slicingNote = isSlicing && list.length > 0
    ? `<div class="tb-computed-note">В Timeline Slicing расчётные поля не добавляются в SQL — технические поля и даты вычисляются автоматически.</div>`
    : "";

  section.innerHTML = `
    <div class="tb-computed-header">
      <span class="tb-computed-title">Расчётные поля <span class="tb-computed-hint">ƒ — константа в SELECT</span></span>
      <button type="button" class="tb-computed-add" data-tl-action="computed-add">+ Константа</button>
    </div>
    <div class="tb-computed-chips">${chips}${emptyHint}</div>
    ${editorHtml}
    ${slicingNote}
  `;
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

    html += `<div id="tb-computed-section" class="tb-computed-section"></div>`;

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
  renderComputedColumnsSection(root);
}

function getActiveSettingsSummary() {
  const tags = [];
  const catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null;
  const isSlicing = isTimelineSlicingActive(catalogData);

  if (templateBuilderState.defaultJoinType === "JOIN") {
    tags.push("INNER JOIN");
  }
  if (templateBuilderState.enableTimelineSlicing && canApplyTimelineSlicing(templateBuilderState.selectedTables, catalogData)) {
    tags.push("Timeline Slicing");
  }
  if (!isSlicing && templateBuilderState.filterIsActiveOnly) {
    tags.push("is_active = true");
  }
  if (!isSlicing && Object.values(templateBuilderState.factDateSliceColumns || {}).some(v => typeof v === "string" && v.trim())) {
    tags.push("BETWEEN (факт)");
  }
  if (!isSlicing && templateBuilderState.enableDmReportDateSlice) {
    tags.push("report_date BETWEEN");
  }
  if (templateBuilderState.timelineAttributeMode === "selected") {
    const colCount = countSelectedBusinessColumns(templateBuilderState.selectedTables, catalogData, isSlicing);
    tags.push(`Поля: ${colCount}`);
  }
  if ((templateBuilderState.computedColumns || []).length > 0) {
    tags.push(`Константы: ${templateBuilderState.computedColumns.length}`);
  }

  return { count: tags.length, summary: tags.join(" · ") };
}

function formatRuTableCount(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} таблица`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} таблицы`;
  return `${n} таблиц`;
}

function syncDrawerHeaderModeToggle() {
  const drawer = document.getElementById("template-builder-drawer");
  if (!drawer) return;
  const header = typeof drawer.querySelector === "function"
    ? drawer.querySelector(".tb-drawer-header")
    : null;
  if (!header) return;

  let toggleEl = document.getElementById("tb-ui-mode-toggle");
  if (!toggleEl && typeof document.createElement === "function") {
    toggleEl = document.createElement("div");
    toggleEl.id = "tb-ui-mode-toggle";
    toggleEl.className = "tb-ui-mode-toggle";
    toggleEl.setAttribute?.("role", "tablist");
    toggleEl.setAttribute?.("aria-label", "Режим интерфейса генератора");
    toggleEl.innerHTML = `
      <button type="button" class="tb-ui-mode-btn" data-tb-mode="simple" title="Упрощённый режим: описание таблиц, базовые связи и быстрое копирование SQL">Простой</button>
      <button type="button" class="tb-ui-mode-btn" data-tb-mode="expert" title="Экспертный режим: выбор родителя, источника связи, фильтры WHERE и все настройки">Эксперт</button>
    `;
    const headerActions = header.querySelector?.(".tb-header-actions");
    if (headerActions && typeof header.insertBefore === "function") {
      header.insertBefore(toggleEl, headerActions);
    } else {
      header.appendChild(toggleEl);
    }
  }

  if (!toggleEl) return;

  if (!toggleEl.dataset?.modeBound && typeof toggleEl.addEventListener === "function") {
    if (toggleEl.dataset) toggleEl.dataset.modeBound = "1";
    toggleEl.addEventListener("click", (e) => {
      const btn = e.target?.closest?.(".tb-ui-mode-btn");
      if (!btn) return;
      const nextMode = btn.dataset?.tbMode || btn.getAttribute?.("data-tb-mode");
      if (nextMode) {
        setBuilderUiMode(nextMode);
      }
    });
  }

  const currentMode = templateBuilderState.uiMode === "expert" ? "expert" : "simple";
  drawer.classList?.toggle("tb-mode--simple", currentMode === "simple");
  drawer.classList?.toggle("tb-mode--expert", currentMode === "expert");

  const buttons = toggleEl.querySelectorAll?.(".tb-ui-mode-btn") || [];
  buttons.forEach((btn) => {
    const btnMode = btn.dataset?.tbMode || btn.getAttribute?.("data-tb-mode");
    const isActive = btnMode === currentMode;
    btn.classList?.toggle("active", isActive);
    btn.setAttribute?.("aria-selected", isActive ? "true" : "false");
  });
}

function syncSettingsSectionCollapse() {
  const drawer = document.getElementById("template-builder-drawer");
  if (!drawer || typeof drawer.querySelector !== "function") return;
  const settingsSection = drawer.querySelector(".tb-settings-section");
  if (!settingsSection) return;

  const isSimple = templateBuilderState.uiMode !== "expert";
  const hasTables = templateBuilderState.selectedTables.length > 0;
  let collapseBtn = document.getElementById("tb-settings-collapse-btn");

  if (!collapseBtn && typeof document.createElement === "function") {
    collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.id = "tb-settings-collapse-btn";
    collapseBtn.className = "tb-settings-collapse-btn";
    const settingsGrid = settingsSection.querySelector?.(".tb-settings-grid");
    if (settingsGrid && typeof settingsSection.insertBefore === "function") {
      settingsSection.insertBefore(collapseBtn, settingsGrid);
    } else {
      settingsSection.appendChild(collapseBtn);
    }
  }

  if (!collapseBtn) return;

  if (!collapseBtn.dataset?.collapseBound && typeof collapseBtn.addEventListener === "function") {
    if (collapseBtn.dataset) collapseBtn.dataset.collapseBound = "1";
    collapseBtn.addEventListener("click", () => {
      toggleSimpleSettings();
    });
  }

  if (!isSimple) {
    settingsSection.classList?.remove("tb-settings--collapsible", "tb-settings--collapsed", "tb-settings--empty-hidden");
    collapseBtn.classList?.remove("is-visible");
    return;
  }

  settingsSection.classList?.add("tb-settings--collapsible");
  settingsSection.classList?.toggle("tb-settings--empty-hidden", !hasTables);
  collapseBtn.classList?.toggle("is-visible", hasTables);
  if (!hasTables) {
    settingsSection.classList?.remove("tb-settings--collapsed");
    return;
  }

  const isExpanded = !!templateBuilderState.isSimpleSettingsExpanded;
  settingsSection.classList?.toggle("tb-settings--collapsed", !isExpanded);
  collapseBtn.classList?.toggle("is-expanded", isExpanded);
  collapseBtn.setAttribute?.("aria-expanded", isExpanded ? "true" : "false");

  const { count, summary } = getActiveSettingsSummary();
  const badgeHtml = count > 0
    ? `<span class="tb-settings-active-badge" title="${escapeHtml(summary)}">${escapeHtml(summary)}</span>`
    : "";
  collapseBtn.innerHTML = `
    <span class="tb-settings-collapse-left">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="3"></circle>
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
      </svg>
      <span>Дополнительные настройки</span>
      ${badgeHtml}
    </span>
    <span class="tb-settings-collapse-right">
      <span>${isExpanded ? "Свернуть" : "Развернуть"}</span>
      <svg class="tb-settings-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="6 9 12 15 18 9"></polyline>
      </svg>
    </span>
  `;
}

export function syncDrawerStickyFooter() {
  const drawer = document.getElementById("template-builder-drawer");
  if (!drawer) return;

  drawer.classList?.add("tb-has-sticky-footer");

  let footerEl = document.getElementById("tb-drawer-footer");
  if (!footerEl && typeof document.createElement === "function") {
    footerEl = document.createElement("div");
    footerEl.id = "tb-drawer-footer";
    footerEl.className = "tb-drawer-footer";
    drawer.appendChild(footerEl);
  }
  if (!footerEl) return;

  if (!footerEl.dataset?.footerBound && typeof footerEl.addEventListener === "function") {
    if (footerEl.dataset) footerEl.dataset.footerBound = "1";
    footerEl.addEventListener("click", (e) => {
      const previewBtn = e.target?.closest?.("#tb-footer-preview-btn");
      if (previewBtn) {
        scrollToTemplateSqlPreview();
        return;
      }
      const copyBtn = e.target?.closest?.("#tb-footer-copy-btn");
      if (copyBtn) {
        copyTemplateSql(copyBtn);
      }
    });
  }

  const count = templateBuilderState.selectedTables.length;
  if (count === 0) {
    footerEl.classList?.remove("is-visible");
    footerEl.innerHTML = "";
    return;
  }

  footerEl.classList?.add("is-visible");
  const sql = templateBuilderState.generatedSql || "";
  const catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null;
  const isSlicing = isTimelineSlicingActive(catalogData);
  const isSelectedAttrMode = templateBuilderState.timelineAttributeMode === "selected";
  const selectedColCount = isSelectedAttrMode
    ? countSelectedBusinessColumns(templateBuilderState.selectedTables, catalogData, isSlicing)
    : 0;
  const needsColSelection = isSelectedAttrMode && selectedColCount === 0;
  const hasTodo = sql.includes("/* TODO");

  let statusClass = "tb-footer-status--ready";
  let statusText = `✓ SQL готов · ${formatRuTableCount(count)}`;
  if (needsColSelection) {
    statusClass = "tb-footer-status--warning";
    statusText = "Отметьте поля для формирования SQL";
  } else if (hasTodo) {
    statusClass = "tb-footer-status--warning";
    statusText = "Есть несвязанные таблицы (TODO)";
  }

  const previewBtnHtml = sql
    ? `<button type="button" class="tb-footer-preview-btn" id="tb-footer-preview-btn" title="Прокрутить к полному тексту SQL">Показать код ↓</button>`
    : "";
  const copyBtnClass = needsColSelection
    ? "tb-action-btn tb-action-btn--primary tb-footer-copy-btn tb-footer-copy-btn--muted"
    : "tb-action-btn tb-action-btn--primary tb-footer-copy-btn";

  footerEl.innerHTML = `
    <div class="tb-footer-status ${statusClass}">
      <span class="tb-footer-status-dot"></span>
      <span class="tb-footer-status-text">${escapeHtml(statusText)}</span>
    </div>
    <div class="tb-footer-actions">
      ${previewBtnHtml}
      <button type="button" class="${copyBtnClass}" id="tb-footer-copy-btn"${needsColSelection ? ' title="Отметьте хотя бы одно поле в настройках"' : ""}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
        </svg>
        Копировать SQL
      </button>
    </div>
  `;
}

export function updateBuilderUI() {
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

  syncDrawerHeaderModeToggle();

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
  const scdFiltersRoot = ensureScdFiltersRoot(settingsGrid, tlAttrRoot);
  if (scdFiltersRoot) {
    renderScdFiltersPanel(scdFiltersRoot, window.catalogData || null, isTimelineSlicingActive(window.catalogData || null));
  }
  if (tlAttrRoot) {
    renderTimelineAttributePanel(tlAttrRoot);
  }

  syncSettingsSectionCollapse();

  const joinTypeRadios = document.querySelectorAll('input[name="tb-join-type"]');
  joinTypeRadios.forEach((radio) => {
    radio.checked = radio.value === templateBuilderState.defaultJoinType;
  });

  const resultContainer = document.getElementById("tb-result-container");
  renderOutput(resultContainer);
  syncDrawerStickyFooter();

  const drawer = document.getElementById("template-builder-drawer");
  renderImportBanner(drawer);

  syncAllTablePageBuilderButtons();
}

const TB_TABLE_ACTION_ICON = `<svg viewBox="0 0 24 24" class="tb-btn-icon" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19.439 7.85c0-1.02-.83-1.85-1.85-1.85h-2.18a2.5 2.5 0 0 0-4.818 0H8.41a1.85 1.85 0 0 0-1.85 1.85v2.18a2.5 2.5 0 0 1 0 4.818v2.18c0 1.02.83 1.85 1.85 1.85h2.18a2.5 2.5 0 0 1 4.818 0h2.18c1.02 0 1.85-.83 1.85-1.85v-2.18a2.5 2.5 0 0 0 0-4.818v-2.18z"></path></svg>`;

/**
 * Извлекает { db, schema, table } из DOM-элемента .table-view (через data-* или id).
 */
export function resolveTableInfoFromElement(tableDiv, catalogData = (typeof window !== "undefined" ? window.catalogData : null) || null) {
  if (!tableDiv) return null;
  const dsDb = tableDiv.dataset?.db;
  const dsSchema = tableDiv.dataset?.schema;
  const dsTable = tableDiv.dataset?.table;
  if (dsDb && dsSchema && dsTable) {
    return { db: dsDb, schema: dsSchema, table: dsTable };
  }

  const rawId = tableDiv.id || "";
  if (!rawId) return null;

  if (catalogData && typeof catalogData === "object") {
    const parts = rawId.split("-");
    if (parts.length >= 3) {
      const dbCand = parts[0];
      const schemaCand = parts[1];
      const tblCand = parts.slice(2).join("-");
      if (catalogData[dbCand]?.[schemaCand]?.[tblCand]) {
        return { db: dbCand, schema: schemaCand, table: tblCand };
      }
    }
    for (const [dbName, schemas] of Object.entries(catalogData)) {
      if (!schemas || typeof schemas !== "object") continue;
      for (const [schemaName, tables] of Object.entries(schemas)) {
        if (!tables || typeof tables !== "object") continue;
        for (const tableName of Object.keys(tables)) {
          if (`${dbName}-${schemaName}-${tableName}` === rawId) {
            return { db: dbName, schema: schemaName, table: tableName };
          }
        }
      }
    }
  }

  return parseTableFromHref(rawId);
}

/**
 * Создаёт или синхронизирует кнопку быстрого старта / добавления в Генератор шаблонов
 * в панели действий вкладки «Колонки» слева от строки поиска (.col-filter).
 */
export function syncTablePageBuilderButton(tableDiv) {
  if (!tableDiv || typeof tableDiv.querySelector !== "function") return null;
  const tableInfo = resolveTableInfoFromElement(tableDiv);
  if (!tableInfo || !tableInfo.table) return null;

  const colFilter = tableDiv.querySelector(".pane-cols .col-filter") || tableDiv.querySelector(".col-filter");
  const actionsContainer = colFilter ? colFilter.parentElement : tableDiv.querySelector(".pane-cols .table-actions");
  if (!actionsContainer) return null;

  let btn = actionsContainer.querySelector(".tb-table-action-btn") || tableDiv.querySelector(".tb-table-action-btn");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tb-table-action-btn";
  }

  if (btn.parentElement !== actionsContainer) {
    if (typeof actionsContainer.insertBefore === "function") {
      actionsContainer.insertBefore(btn, colFilter || null);
    } else {
      actionsContainer.appendChild(btn);
    }
  }

  if (!btn.dataset.tbBound) {
    btn.dataset.tbBound = "1";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openOrAddTableToBuilder({
        db: btn.dataset.db || tableInfo.db,
        schema: btn.dataset.schema || tableInfo.schema,
        table: btn.dataset.table || tableInfo.table
      });
    });
  }

  btn.dataset.db = tableInfo.db;
  btn.dataset.schema = tableInfo.schema;
  btn.dataset.table = tableInfo.table;

  const key = getTableKey(tableInfo);
  const selected = templateBuilderState.selectedTables;
  const alreadyAdded = selected.some(t => getTableKey(t) === key);

  btn.classList.remove("tb-table-action-btn--append", "tb-table-action-btn--added");

  if (alreadyAdded) {
    btn.classList.add("tb-table-action-btn--added");
    btn.title = `Таблица ${tableInfo.table} уже в шаблоне — нажмите, чтобы открыть Генератор шаблонов`;
    btn.innerHTML = `${TB_TABLE_ACTION_ICON}<span>В шаблоне ✓</span>`;
  } else if (selected.length > 0) {
    const lastTable = selected[selected.length - 1];
    btn.classList.add("tb-table-action-btn--append");
    btn.title = `Добавить ${tableInfo.table} в Генератор шаблонов и соединить с ${lastTable.table}`;
    btn.innerHTML = `${TB_TABLE_ACTION_ICON}<span>+ В шаблон</span><span class="tb-table-action-target">к ${escapeHtml(lastTable.table)}</span>`;
  } else {
    btn.title = `Открыть Генератор шаблонов с таблицей ${tableInfo.table} (FROM)`;
    btn.innerHTML = `${TB_TABLE_ACTION_ICON}<span>В генератор шаблонов</span>`;
  }

  return btn;
}

export function syncAllTablePageBuilderButtons() {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  document.querySelectorAll(".table-view").forEach(div => syncTablePageBuilderButton(div));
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

  const joinTypeRadios = document.querySelectorAll('input[name="tb-join-type"]');
  joinTypeRadios.forEach((radio) => {
    radio.addEventListener("change", (e) => {
      if (!e.target.checked) return;
      templateBuilderState.defaultJoinType = e.target.value;
      syncSqlAndNotify();
    });
  });

  const timelineCheckbox = document.getElementById("tb-timeline-checkbox");
  if (timelineCheckbox) {
    timelineCheckbox.addEventListener("change", (e) => {
      templateBuilderState.enableTimelineSlicing = e.target.checked;
      syncSqlAndNotify();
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
  });

  // Левый клик по таблице в боковой панели (#tree или поиск сайдбара) скрывает шторку конструктора
  // и позволяет сразу перейти на страницу выбранной таблицы (черновик в конструкторе сохраняется).
  // Клики по <details>/<summary>, поиску, скроллбару и Drag & Drop шторку не закрывают.
  const sidebarEl = document.getElementById("sidebar");
  if (sidebarEl) {
    sidebarEl.addEventListener("click", (e) => {
      if (!templateBuilderState.isOpen) return;
      if ((e.button !== undefined && e.button !== 0) || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (document.body?.classList?.contains("tb-dragging-active")) return;

      const targetEl = e.target?.nodeType === 1 ? e.target : (e.target?.parentElement || e.target);
      const tableTarget = targetEl?.closest?.("#tree a[href^='#'], .sidebar-dropdown-item[data-href]");
      if (!tableTarget) return;

      const href = tableTarget.getAttribute?.("href") || tableTarget.dataset?.href || "";
      if (!href || href === "#home") return;

      toggleTemplateBuilder(false);
    }, true);
  }

  // Закрытие панели при клике мышкой вне шторки:
  // ПРАВИЛО: клик по папкам/поиску/скроллбару левой боковой панели не должен сворачивать правую панель.
  // Только клики в центральной рабочей области (.content) или переход по таблице в сайдбаре сворачивают её.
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

    // 2. Если клик по кнопке в шапке или на странице таблицы (у них собственный обработчик)
    if (e.target.closest("#tb-header-toggle-btn") || e.target.closest(".tb-table-action-btn") || e.target.closest(".tb-parse-script-btn")) return;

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
window.toggleTableFilterBox = toggleTableFilterBox;
window.setTableFilter = setTableFilter;
window.clearTableFilter = clearTableFilter;
window.setFilterIsActiveOnly = setFilterIsActiveOnly;
window.setFactDateSliceColumn = setFactDateSliceColumn;
window.setDmReportDateSlice = setDmReportDateSlice;
window.addMissingTable = function (db, schema, table) {
  addTableToBuilder({ db, schema, table });
};
window.openOrAddTableToTemplateBuilder = function (db, schema, table) {
  return openOrAddTableToBuilder({ db, schema, table });
};
window.generateTemplateSql = generateTemplateSql;
window.setBuilderUiMode = setBuilderUiMode;
window.toggleSimpleSettings = toggleSimpleSettings;
window.scrollToTemplateSqlPreview = scrollToTemplateSqlPreview;
window.openTimelineSlicingHelpModal = openTimelineSlicingHelpModal;
window.closeTimelineSlicingHelpModal = closeTimelineSlicingHelpModal;
window.copyTemplateSql = copyTemplateSql;
window.importSqlToTemplateBuilder = importSqlToTemplateBuilder;
window.dismissImportBanner = dismissImportBanner;
