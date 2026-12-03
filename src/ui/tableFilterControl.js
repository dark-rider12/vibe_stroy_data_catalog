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
 * Определяет, находится ли каретка внутри строкового литерала SQL ('...').
 */
function isCursorInsideSqlString(beforeCursor) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < beforeCursor.length; i++) {
    const ch = beforeCursor[i];
    if (ch === "'" && !inDouble) {
      if (beforeCursor[i + 1] === "'") {
        i++; // экранированная кавычка '' в SQL
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      if (beforeCursor[i + 1] === '"') {
        i++;
      } else {
        inDouble = !inDouble;
      }
    }
  }
  return inSingle;
}

/**
 * Извлекает токен имени колонки под кареткой в строке WHERE-фильтра.
 * Возвращает границы замены (только имени колонки, сохраняя alias.) или null, если автодополнение неуместно.
 */
export function extractSqlTokenAtCursor(value, cursorPos, { forceOpen = false } = {}) {
  const text = typeof value === "string" ? value : "";
  const pos = Math.max(0, Math.min(text.length, Number.isFinite(cursorPos) ? cursorPos : text.length));
  const before = text.slice(0, pos);
  if (isCursorInsideSqlString(before)) {
    return null;
  }

  const leftMatch = before.match(/(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?([a-zA-Z0-9_]*)$/);
  if (!leftMatch) return null;

  const qualifier = leftMatch[1] || "";
  const leftWord = leftMatch[2] || "";
  const after = text.slice(pos);
  const rightMatch = after.match(/^[a-zA-Z0-9_]*/);
  const rightWord = rightMatch ? rightMatch[0] : "";

  const replaceStart = pos - leftWord.length;
  const replaceEnd = pos + rightWord.length;

  // Не срабатываем на числовых литералах (status = 1) или на пустом вводе без явного триггера/алиаса
  if (/^\d+$/.test(leftWord) && !qualifier) {
    return null;
  }
  if (!forceOpen && !qualifier && leftWord.length === 0) {
    return null;
  }

  return {
    qualifier,
    query: leftWord,
    replaceStart,
    replaceEnd
  };
}

/**
 * Фильтрует и ранжирует колонки таблицы для подсказки в WHERE.
 */
export function filterColumnSuggestions(columns, query, limit = 10) {
  if (!Array.isArray(columns) || columns.length === 0) return [];

  const uniqueCols = [];
  const seen = new Set();
  for (const col of columns) {
    const name = typeof col === "string" ? col : col?.name;
    if (!name) continue;
    const low = name.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    uniqueCols.push({
      name,
      type: typeof col === "string" ? "" : (col.type || ""),
      description: typeof col === "string" ? "" : (col.description || "")
    });
  }

  const q = (query || "").trim().toLowerCase();
  if (!q) {
    return uniqueCols.slice(0, limit);
  }

  const ranked = [];
  for (const col of uniqueCols) {
    const low = col.name.toLowerCase();
    const descLow = (col.description || "").toLowerCase();
    let rank = -1;
    if (low === q) {
      rank = 0;
    } else if (low.startsWith(q)) {
      rank = 1;
    } else if (low.includes(`_${q}`)) {
      rank = 2;
    } else if (low.includes(q)) {
      rank = 3;
    } else if (q.length >= 2 && descLow.includes(q)) {
      rank = 4;
    }
    if (rank >= 0) {
      ranked.push({ col, rank });
    }
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.col.name.length !== b.col.name.length) return a.col.name.length - b.col.name.length;
    return a.col.name.localeCompare(b.col.name);
  });

  return ranked.slice(0, limit).map(r => r.col);
}

/**
 * Подставляет выбранную колонку вместо текущего токена под кареткой.
 */
export function applyColumnSuggestion(value, cursorPos, columnName) {
  const text = typeof value === "string" ? value : "";
  const pos = Math.max(0, Math.min(text.length, Number.isFinite(cursorPos) ? cursorPos : text.length));
  const token = extractSqlTokenAtCursor(text, pos, { forceOpen: true });
  if (!token) {
    const nextValue = text.slice(0, pos) + columnName + text.slice(pos);
    return { nextValue, nextCursorPos: pos + columnName.length };
  }
  const nextValue = text.slice(0, token.replaceStart) + columnName + text.slice(token.replaceEnd);
  return {
    nextValue,
    nextCursorPos: token.replaceStart + columnName.length
  };
}

function highlightMatch(name, query) {
  if (!query) return escapeHtml(name);
  const idx = name.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return escapeHtml(name);
  const before = escapeHtml(name.slice(0, idx));
  const hit = escapeHtml(name.slice(idx, idx + query.length));
  const after = escapeHtml(name.slice(idx + query.length));
  return `${before}<mark class="tb-filter-suggest-match">${hit}</mark>${after}`;
}

function resolveColumnsFallback(key, catalogData) {
  const cat = catalogData || (typeof window !== "undefined" ? window.catalogData : null);
  if (!key || !cat) return [];
  const parts = String(key).toLowerCase().split(".");
  if (parts.length < 3) return [];
  const [db, schema, ...tblParts] = parts;
  const table = tblParts.join(".");
  return getTableColumnObjects({ db, schema, table }, cat);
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
 * Навешивает обработчики событий для кнопок, полей ввода фильтров и автодополнения колонок по Tab.
 */
export function attachTableFilterEvents(container, {
  onToggleFilter,
  onChangeFilter,
  onClearFilter,
  tree = null,
  catalogData = null,
  getColumnsForKey = null
}) {
  if (!container) return;

  const resolveColumns = (key) => {
    if (!key) return [];
    if (typeof getColumnsForKey === "function") {
      const cols = getColumnsForKey(key);
      if (Array.isArray(cols) && cols.length > 0) return cols;
    }
    const node = tree?.nodesByKey?.get(key);
    if (node?.table) {
      return getTableColumnObjects(node.table, catalogData || (typeof window !== "undefined" ? window.catalogData : null));
    }
    return resolveColumnsFallback(key, catalogData);
  };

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
    const key = inp.getAttribute("data-key");
    const row = inp.closest(".tb-filter-row");
    let suggestPopup = row ? row.querySelector(".tb-filter-suggest") : null;
    if (row && !suggestPopup) {
      suggestPopup = document.createElement("div");
      suggestPopup.className = "tb-filter-suggest";
      suggestPopup.setAttribute("role", "listbox");
      suggestPopup.hidden = true;
      row.appendChild(suggestPopup);
    }

    const acState = {
      isOpen: false,
      items: [],
      activeIdx: 0,
      query: "",
      userNavigated: false
    };

    const syncFilterIndicators = () => {
      const hasVal = inp.value.trim().length > 0;
      if (row) row.classList.toggle("has-value", hasVal);
      container.querySelectorAll('button[data-action="toggle-filter"]').forEach(btn => {
        if (btn.getAttribute("data-key") === key) {
          btn.classList.toggle("has-filter", hasVal);
        }
      });
    };

    const closePopup = () => {
      acState.isOpen = false;
      acState.items = [];
      acState.activeIdx = 0;
      acState.userNavigated = false;
      if (suggestPopup) {
        suggestPopup.hidden = true;
        suggestPopup.classList.remove("is-open", "tb-filter-suggest--up");
        suggestPopup.innerHTML = "";
      }
      if (row) row.classList.remove("is-suggest-open");
    };

    const updatePopupDirection = () => {
      if (!suggestPopup || !row) return;
      suggestPopup.classList.remove("tb-filter-suggest--up");
      const clipParent = row.closest(".tb-graph-stage, .tb-tables-container");
      const rowRect = row.getBoundingClientRect();
      const maxBottom = clipParent ? clipParent.getBoundingClientRect().bottom : window.innerHeight;
      const maxTop = clipParent ? clipParent.getBoundingClientRect().top : 0;
      const spaceBelow = maxBottom - rowRect.bottom;
      const spaceAbove = rowRect.top - maxTop;
      const popupH = Math.min(suggestPopup.scrollHeight || 160, 180);
      if (spaceBelow < popupH + 8 && spaceAbove > spaceBelow) {
        suggestPopup.classList.add("tb-filter-suggest--up");
      }
    };

    const renderPopup = () => {
      if (!suggestPopup) return;
      if (!acState.isOpen || acState.items.length === 0) {
        closePopup();
        return;
      }

      suggestPopup.innerHTML = acState.items.map((col, idx) => {
        const isActive = idx === acState.activeIdx;
        const typeText = col.type ? col.type : "";
        const titleText = col.description ? `${col.name}${typeText ? ` (${typeText})` : ""} — ${col.description}` : col.name;
        return `
          <button type="button"
                  class="tb-filter-suggest-item ${isActive ? 'is-active' : ''}"
                  role="option"
                  aria-selected="${isActive ? 'true' : 'false'}"
                  data-suggest-idx="${idx}"
                  title="${escapeHtml(titleText)}">
            <span class="tb-filter-suggest-name">${highlightMatch(col.name, acState.query)}</span>
            <span class="tb-filter-suggest-meta">
              ${typeText ? `<span class="tb-filter-suggest-type">${escapeHtml(typeText)}</span>` : ''}
              ${isActive ? `<kbd class="tb-filter-suggest-kbd">Tab</kbd>` : ''}
            </span>
          </button>
        `;
      }).join("");

      suggestPopup.hidden = false;
      suggestPopup.classList.add("is-open");
      if (row) row.classList.add("is-suggest-open");
      updatePopupDirection();

      const activeBtn = suggestPopup.querySelector(".tb-filter-suggest-item.is-active");
      if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
        activeBtn.scrollIntoView({ block: "nearest" });
      }
    };

    const refreshSuggestions = ({ forceOpen = false } = {}) => {
      const cursor = inp.selectionStart ?? inp.value.length;
      const token = extractSqlTokenAtCursor(inp.value, cursor, { forceOpen });
      if (!token) {
        closePopup();
        return false;
      }
      const cols = resolveColumns(key);
      const matches = filterColumnSuggestions(cols, token.query, 10);
      if (matches.length === 0) {
        closePopup();
        return false;
      }
      // Если колонка уже полностью введена и это единственный вариант — не задерживаем Tab
      if (!forceOpen && matches.length === 1 && matches[0].name.toLowerCase() === token.query.toLowerCase()) {
        closePopup();
        return false;
      }

      acState.isOpen = true;
      acState.items = matches;
      acState.activeIdx = 0;
      acState.query = token.query;
      acState.userNavigated = false;
      renderPopup();
      return true;
    };

    const acceptSuggestion = (idx) => {
      const picked = acState.items[idx];
      if (!picked) return;
      const cursor = inp.selectionStart ?? inp.value.length;
      const { nextValue, nextCursorPos } = applyColumnSuggestion(inp.value, cursor, picked.name);
      inp.value = nextValue;
      inp.focus();
      if (typeof inp.setSelectionRange === "function") {
        inp.setSelectionRange(nextCursorPos, nextCursorPos);
      }
      syncFilterIndicators();
      closePopup();
      if (onChangeFilter) onChangeFilter(key, inp.value, true);
    };

    if (suggestPopup) {
      suggestPopup.addEventListener("mousedown", (e) => {
        const itemBtn = e.target.closest(".tb-filter-suggest-item");
        if (!itemBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const idx = Number(itemBtn.getAttribute("data-suggest-idx"));
        if (!Number.isNaN(idx)) {
          acceptSuggestion(idx);
        }
      });

      suggestPopup.addEventListener("wheel", (e) => {
        if (suggestPopup.scrollHeight > suggestPopup.clientHeight) {
          e.stopPropagation();
        }
      }, { passive: true });
    }

    inp.addEventListener("input", () => {
      syncFilterIndicators();
      if (onChangeFilter) onChangeFilter(key, inp.value, true);
      refreshSuggestions({ forceOpen: false });
    });

    inp.addEventListener("blur", () => {
      closePopup();
    });

    inp.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        refreshSuggestions({ forceOpen: true });
        return;
      }

      if (e.key === "ArrowDown") {
        if (acState.isOpen && acState.items.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          acState.activeIdx = (acState.activeIdx + 1) % acState.items.length;
          acState.userNavigated = true;
          renderPopup();
        } else if (refreshSuggestions({ forceOpen: true })) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      if (e.key === "ArrowUp") {
        if (acState.isOpen && acState.items.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          acState.activeIdx = (acState.activeIdx - 1 + acState.items.length) % acState.items.length;
          acState.userNavigated = true;
          renderPopup();
        }
        return;
      }

      if (e.key === "Tab") {
        if (acState.isOpen && acState.items.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          acceptSuggestion(acState.activeIdx);
        }
        return;
      }

      if (e.key === "Escape") {
        // Останавливаем всплытие, чтобы не закрыть всю панель конструктора при редактировании фильтра
        e.stopPropagation();
        if (acState.isOpen) {
          closePopup();
        } else {
          inp.blur();
        }
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        if (acState.isOpen && acState.userNavigated && acState.items[acState.activeIdx]) {
          acceptSuggestion(acState.activeIdx);
          return;
        }
        closePopup();
        if (onChangeFilter) onChangeFilter(key, inp.value, false);
        if (typeof window.generateTemplateSql === "function") {
          window.generateTemplateSql({ scrollToResult: true });
        }
      }
    });
  });
}
