/*
MODULE: src/ui/tableFilterControl.js
ROLE: Общий компактный контрол добавления WHERE-фильтра на карточку таблицы
      в Конструкторе шаблонов (переиспользуется в Tree Cards и Graph View).
*/

import { getTableColumnObjects, TECHNICAL_COLUMN_NAMES } from "../utils/sqlJoinInference.js";

function escapeHtml(str) {
  if (typeof str !== "string") return str == null ? "" : String(str);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Формирует подсказку и пример колонки для placeholder поля фильтра.
 */
function buildFilterHints(tableObj, alias, catalogData) {
  const cols = getTableColumnObjects(tableObj, catalogData);
  const bizCols = cols.filter(c => c.name && !TECHNICAL_COLUMN_NAMES.has(c.name.toLowerCase()));
  const sampleCol = bizCols.find(c => !c.name.toLowerCase().endsWith("_id")) || bizCols[0];
  const colNamesPreview = bizCols.slice(0, 10).map(c => c.name).join(", ");
  const hasMore = bizCols.length > 10 ? " ..." : "";

  const placeholder = sampleCol
    ? `напр.: ${sampleCol.name} = '...' (алиас ${alias || "t"} опционален)`
    : `условие WHERE (алиас ${alias || "t"} опционален)`;

  const tooltip = bizCols.length > 0
    ? `Доступные поля: ${colNamesPreview}${hasMore}. Можно писать без алиаса или через ${alias || "t"}.поле`
    : `Условие WHERE для таблицы (можно с алиасом ${alias || "t"} или без него)`;

  return { placeholder, tooltip };
}

/**
 * Рендерит HTML строки ввода WHERE-фильтра, если фильтр открыт или заполнен.
 * @returns {string} HTML или пустая строка
 */
export function renderTableFilterRow({ key, alias, table, state, catalogData, compact = false }) {
  const filterVal = (state?.userTableFilters?.[key] || "");
  const hasFilter = filterVal.trim().length > 0;
  const isOpen = !!(state?.expandedFilterKeys?.[key]);

  if (!hasFilter && !isOpen) {
    return "";
  }

  const { placeholder, tooltip } = buildFilterHints(table, alias, catalogData);

  return `
    <div class="tb-filter-row ${compact ? 'tb-filter-row--compact' : ''} ${hasFilter ? 'has-value' : ''}" data-filter-row-key="${escapeHtml(key)}">
      <span class="tb-filter-keyword" title="Фильтр будет применён в CTE filtered_${escapeHtml(alias || 't')} перед нарезкой и JOIN">WHERE</span>
      <input type="text"
             class="tb-filter-input"
             data-key="${escapeHtml(key)}"
             value="${escapeHtml(filterVal)}"
             placeholder="${escapeHtml(placeholder)}"
             title="${escapeHtml(tooltip)}"
             autocomplete="off" />
      <button type="button"
              class="tb-filter-clear-btn"
              data-action="clear-filter"
              data-key="${escapeHtml(key)}"
              title="Удалить фильтр">✕</button>
    </div>
  `;
}

/**
 * Навешивает обработчики событий для кнопок и полей ввода фильтров внутри контейнера.
 */
export function attachTableFilterEvents(container, { onToggleFilter, onChangeFilter, onClearFilter }) {
  if (!container) return;

  container.querySelectorAll('button[data-action="toggle-filter"]').forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-key");
      if (onToggleFilter) onToggleFilter(key);
    });
  });

  container.querySelectorAll('button[data-action="clear-filter"]').forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-key");
      if (onClearFilter) onClearFilter(key);
    });
  });

  container.querySelectorAll(".tb-filter-input").forEach(inp => {
    inp.addEventListener("input", () => {
      const key = inp.getAttribute("data-key");
      const hasVal = inp.value.trim().length > 0;
      const row = inp.closest(".tb-filter-row");
      if (row) row.classList.toggle("has-value", hasVal);

      // Подсвечиваем кнопку Фильтр на карточке без полного перерендера
      container.querySelectorAll('button[data-action="toggle-filter"]').forEach(btn => {
        if (btn.getAttribute("data-key") === key) {
          btn.classList.toggle("has-filter", hasVal);
        }
      });

      if (onChangeFilter) onChangeFilter(key, inp.value, true);
    });

    inp.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        // Останавливаем всплытие, чтобы не закрыть всю панель конструктора при редактировании фильтра
        e.stopPropagation();
        inp.blur();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const key = inp.getAttribute("data-key");
        if (onChangeFilter) onChangeFilter(key, inp.value, false);
        if (typeof window.generateTemplateSql === "function") {
          window.generateTemplateSql({ scrollToResult: true });
        }
      }
    });
  });
}
