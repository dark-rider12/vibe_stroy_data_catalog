/*
MODULE: src/utils/sqlToBuilderParser.js
ROLE: Обратный парсер плоских SQL-скриптов витрин в состояние Генератора шаблонов (SQL -> Граф).
SCOPE (MVP): Плоские SELECT / CREATE TABLE AS / INSERT INTO ... SELECT с FROM, JOIN ... ON, WHERE.
*/

import {
  resolveTableInfo,
  getTableKey,
  getTableColumnObjects,
  buildJoinPlan
} from "./sqlJoinInference.js";

const CLAUSE_JOIN_PREFIXES = new Set(["left", "inner", "right", "full", "cross", "join"]);

/**
 * Удаляет однострочные (--) и блочные (/* ... * /) комментарии, сохраняя строки '...' и идентификаторы "...".
 * @param {string} sql
 * @returns {string}
 */
export function stripSqlCommentsSafe(sql) {
  if (typeof sql !== "string" || !sql) return "";
  let out = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'") {
      const start = i++;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }

    if (ch === '"') {
      const start = i++;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') { i += 2; continue; }
        if (sql[i] === '"') { i++; break; }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n" && sql[i] !== "\r") i++;
      out += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out += " ";
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Токенизирует очищенный SQL с сохранением позиций в исходной строке.
 * @param {string} cleanSql
 * @returns {Array<object>}
 */
function tokenizeSql(cleanSql) {
  const tokens = [];
  let i = 0;
  const n = cleanSql.length;

  while (i < n) {
    const ch = cleanSql[i];
    if (/\s/.test(ch)) { i++; continue; }

    if (ch === "(") { tokens.push({ kind: "lparen", value: "(", lower: "(", start: i, end: i + 1 }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen", value: ")", lower: ")", start: i, end: i + 1 }); i++; continue; }
    if (ch === ",") { tokens.push({ kind: "comma", value: ",", lower: ",", start: i, end: i + 1 }); i++; continue; }
    if (ch === ";") { tokens.push({ kind: "semi", value: ";", lower: ";", start: i, end: i + 1 }); i++; continue; }
    if (ch === ".") { tokens.push({ kind: "dot", value: ".", lower: ".", start: i, end: i + 1 }); i++; continue; }
    if (ch === "*") { tokens.push({ kind: "star", value: "*", lower: "*", start: i, end: i + 1 }); i++; continue; }

    if (ch === "'") {
      const start = i++;
      while (i < n) {
        if (cleanSql[i] === "'" && cleanSql[i + 1] === "'") { i += 2; continue; }
        if (cleanSql[i] === "'") { i++; break; }
        i++;
      }
      const val = cleanSql.slice(start, i);
      tokens.push({ kind: "string", value: val, lower: val.toLowerCase(), start, end: i });
      continue;
    }

    if (ch === '"') {
      const start = i++;
      let inner = "";
      while (i < n) {
        if (cleanSql[i] === '"' && cleanSql[i + 1] === '"') { inner += '"'; i += 2; continue; }
        if (cleanSql[i] === '"') { i++; break; }
        inner += cleanSql[i];
        i++;
      }
      tokens.push({ kind: "word", value: inner, lower: inner.toLowerCase(), start, end: i, quoted: true });
      continue;
    }

    if (/[a-zA-Z_0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[a-zA-Z0-9_$]/.test(cleanSql[i])) i++;
      const val = cleanSql.slice(start, i);
      tokens.push({ kind: "word", value: val, lower: val.toLowerCase(), start, end: i });
      continue;
    }

    const twoChar = cleanSql.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "::", "||"].includes(twoChar)) {
      tokens.push({ kind: "op", value: twoChar, lower: twoChar, start: i, end: i + 2 });
      i += 2;
      continue;
    }

    tokens.push({ kind: "op", value: ch, lower: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

function splitTopLevelStatements(tokens) {
  const stmts = [];
  let cur = [];
  let depth = 0;

  for (const tok of tokens) {
    if (tok.kind === "lparen") depth++;
    else if (tok.kind === "rparen" && depth > 0) depth--;

    if (depth === 0 && tok.kind === "semi") {
      if (cur.length > 0) stmts.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) stmts.push(cur);
  return stmts;
}

function isAuxiliaryStatement(stmtTokens) {
  const first = stmtTokens[0]?.lower || "";
  return first === "drop" || first === "truncate" || first === "set" || first === "analyze" || first === "comment";
}

function readDottedName(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].kind !== "word") return null;
  const parts = [tokens[idx].value];
  let cur = idx + 1;

  while (cur + 1 < tokens.length && tokens[cur].kind === "dot" && tokens[cur + 1].kind === "word") {
    parts.push(tokens[cur + 1].value);
    cur += 2;
  }

  return { name: parts.join("."), parts, nextIdx: cur };
}

const STOP_ALIAS_WORDS = new Set([
  "on", "where", "join", "left", "inner", "right", "full", "cross", "outer",
  "group", "having", "order", "limit", "union", "intersect", "except", "into", "set", "values"
]);

function readOptionalAlias(tokens, idx) {
  if (idx >= tokens.length) return { alias: null, nextIdx: idx };
  if (tokens[idx].kind === "word" && tokens[idx].lower === "as") {
    if (idx + 1 < tokens.length && tokens[idx + 1].kind === "word") {
      return { alias: tokens[idx + 1].value, nextIdx: idx + 2 };
    }
    return { alias: null, nextIdx: idx + 1 };
  }
  if (tokens[idx].kind === "word" && !STOP_ALIAS_WORDS.has(tokens[idx].lower)) {
    return { alias: tokens[idx].value, nextIdx: idx + 1 };
  }
  return { alias: null, nextIdx: idx };
}

/**
 * Снимает DDL/DML-обёртку (CREATE TABLE ... AS / INSERT INTO ...) и возвращает токены тела SELECT.
 */
function unwrapStatementToSelect(stmtTokens) {
  if (!stmtTokens || stmtTokens.length === 0) {
    return { ok: false, reason: "Пустой SQL-скрипт" };
  }

  const first = stmtTokens[0].lower;
  if (first === "with") {
    return {
      ok: false,
      unsupportedFeatures: ["CTE (WITH ...)"],
      reason: "Скрипт использует CTE (WITH ...) — пока поддерживаются только плоские SELECT ... FROM ... JOIN ... WHERE"
    };
  }

  if (first === "select") {
    return { ok: true, tokens: stmtTokens };
  }

  if (first === "create" || first === "insert") {
    let depth = 0;
    for (let i = 0; i < stmtTokens.length; i++) {
      const t = stmtTokens[i];
      if (t.kind === "lparen") depth++;
      else if (t.kind === "rparen" && depth > 0) depth--;
      else if (depth === 0 && t.kind === "word") {
        if (t.lower === "with") {
          return {
            ok: false,
            unsupportedFeatures: ["CTE (WITH ...)"],
            reason: "Скрипт использует CTE (WITH ...) — пока поддерживаются только плоские SELECT ... FROM ... JOIN ... WHERE"
          };
        }
        if (t.lower === "select") {
          return { ok: true, tokens: stmtTokens.slice(i) };
        }
      }
    }
  }

  return {
    ok: false,
    reason: "Не найден плоский SELECT-запрос (ожидается SELECT, CREATE TABLE ... AS SELECT или INSERT INTO ... SELECT)"
  };
}

/**
 * Проверяет наличие неподдерживаемых в MVP конструкций (подзапросы, GROUP BY, UNION, оконные функции, LATERAL).
 */
function detectUnsupportedFeatures(selectTokens) {
  const features = [];
  const addFeature = (label) => {
    if (!features.includes(label)) features.push(label);
  };

  let depth = 0;
  for (let i = 0; i < selectTokens.length; i++) {
    const tok = selectTokens[i];
    const next = selectTokens[i + 1];

    if (tok.kind === "lparen") {
      depth++;
      if (next && next.kind === "word" && next.lower === "select") {
        addFeature("подзапросы (SELECT ...)");
      }
      continue;
    }
    if (tok.kind === "rparen") {
      if (depth > 0) depth--;
      continue;
    }
    if (tok.kind !== "word") continue;

    if (tok.lower === "over" && next && next.kind === "lparen") {
      addFeature("оконные функции (OVER)");
    }

    if (depth === 0) {
      if (tok.lower === "union" || tok.lower === "intersect" || tok.lower === "except") {
        addFeature(`объединения (${tok.lower.toUpperCase()})`);
      } else if (tok.lower === "group" && next?.lower === "by") {
        addFeature("группировка (GROUP BY)");
      } else if (tok.lower === "having") {
        addFeature("фильтр группировки (HAVING)");
      } else if (tok.lower === "lateral") {
        addFeature("LATERAL-выражения");
      } else if (tok.lower === "values") {
        addFeature("конструкция VALUES");
      }
    }
  }

  return features;
}

function matchJoinPrefix(tokens, idx) {
  const t0 = tokens[idx]?.lower;
  const t1 = tokens[idx + 1]?.lower;
  const t2 = tokens[idx + 2]?.lower;

  if (t0 === "join") return { joinType: "JOIN", nextIdx: idx + 1, warning: null };
  if (t0 === "inner" && t1 === "join") return { joinType: "JOIN", nextIdx: idx + 2, warning: null };
  if (t0 === "left" && t1 === "join") return { joinType: "LEFT JOIN", nextIdx: idx + 2, warning: null };
  if (t0 === "left" && t1 === "outer" && t2 === "join") return { joinType: "LEFT JOIN", nextIdx: idx + 3, warning: null };
  if (t0 === "right" && t1 === "join") {
    return { joinType: "LEFT JOIN", nextIdx: idx + 2, warning: "RIGHT JOIN преобразован в LEFT JOIN" };
  }
  if (t0 === "right" && t1 === "outer" && t2 === "join") {
    return { joinType: "LEFT JOIN", nextIdx: idx + 3, warning: "RIGHT OUTER JOIN преобразован в LEFT JOIN" };
  }
  if (t0 === "full" && (t1 === "join" || (t1 === "outer" && t2 === "join"))) {
    return { joinType: "LEFT JOIN", nextIdx: t1 === "join" ? idx + 2 : idx + 3, warning: "FULL JOIN преобразован в LEFT JOIN" };
  }
  if (t0 === "cross" && t1 === "join") {
    return { joinType: "JOIN", nextIdx: idx + 2, warning: "CROSS JOIN добавлен без условия ON (требует проверки)" };
  }
  return null;
}

function findNextTopLevelClauseIdx(tokens, startIdx) {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "lparen") { depth++; continue; }
    if (tok.kind === "rparen") { if (depth > 0) depth--; continue; }
    if (depth !== 0 || tok.kind !== "word") continue;

    if (CLAUSE_JOIN_PREFIXES.has(tok.lower) && matchJoinPrefix(tokens, i)) return i;
    if (tok.lower === "where" || tok.lower === "limit" || tok.lower === "fetch") return i;
    if (tok.lower === "order" && tokens[i + 1]?.lower === "by") return i;
  }
  return tokens.length;
}

function resolveParsedTable(rawName, catalogData, contextDb) {
  const cleanedParts = rawName.split(".").map(p => p.trim().replace(/^"+|"+$/g, "")).filter(Boolean);
  if (cleanedParts.length === 2 && contextDb && catalogData) {
    const dbEntry = Object.entries(catalogData).find(([k]) => k.toLowerCase() === contextDb.toLowerCase());
    if (dbEntry) {
      const schemaEntry = Object.entries(dbEntry[1] || {}).find(([s]) => s.toLowerCase() === cleanedParts[0].toLowerCase());
      if (schemaEntry) {
        const tblEntry = Object.keys(schemaEntry[1] || {}).find(t => t.toLowerCase() === cleanedParts[1].toLowerCase());
        if (tblEntry) {
          return { db: dbEntry[0], schema: schemaEntry[0], table: tblEntry, foundInCatalog: true };
        }
      }
    }
  }

  const resolved = resolveTableInfo(rawName, catalogData);
  if (resolved) {
    // Проверяем, реально ли таблица присутствует в каталоге
    const inCatalog = !!(catalogData &&
      catalogData[resolved.db] &&
      catalogData[resolved.db][resolved.schema] &&
      catalogData[resolved.db][resolved.schema][resolved.table]);
    return { ...resolved, foundInCatalog: inCatalog };
  }

  if (cleanedParts.length >= 3) {
    return { db: cleanedParts[0], schema: cleanedParts[1], table: cleanedParts[2], foundInCatalog: false };
  }
  if (cleanedParts.length === 2) {
    return { db: contextDb || "dds", schema: cleanedParts[0], table: cleanedParts[1], foundInCatalog: false };
  }
  return { db: contextDb || "dds", schema: "core", table: cleanedParts[0] || rawName, foundInCatalog: false };
}

function splitByTopLevelComma(tokens) {
  const items = [];
  let cur = [];
  let depth = 0;

  for (const tok of tokens) {
    if (tok.kind === "lparen") depth++;
    else if (tok.kind === "rparen" && depth > 0) depth--;

    if (depth === 0 && tok.kind === "comma") {
      if (cur.length > 0) items.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) items.push(cur);
  return items;
}

function splitByTopLevelAnd(tokens) {
  const parts = [];
  let cur = [];
  let depth = 0;

  for (const tok of tokens) {
    if (tok.kind === "lparen") depth++;
    else if (tok.kind === "rparen" && depth > 0) depth--;

    if (depth === 0 && tok.kind === "word" && tok.lower === "and") {
      if (cur.length > 0) parts.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function sliceSqlWithAliasMap(tokens, cleanSql, aliasMapFn) {
  if (!tokens || tokens.length === 0) return "";
  const baseStart = tokens[0].start;
  const baseEnd = tokens[tokens.length - 1].end;
  let out = "";
  let cursor = baseStart;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (
      tok.kind === "word" &&
      prev?.kind !== "dot" &&
      next?.kind === "dot"
    ) {
      const replacement = aliasMapFn(tok.lower);
      if (replacement) {
        out += cleanSql.slice(cursor, tok.start) + replacement;
        cursor = tok.end;
      }
    }
  }
  out += cleanSql.slice(cursor, baseEnd);
  return out.trim();
}

function collectReferencedTableKeys(tokens, aliasToKey) {
  const keys = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (tok.kind === "word" && prev?.kind !== "dot" && next?.kind === "dot") {
      const tblKey = aliasToKey.get(tok.lower);
      if (tblKey) keys.add(tblKey);
    }
  }
  return keys;
}

function stripTrailingColumnAlias(itemTokens) {
  const len = itemTokens.length;
  if (len >= 3 && itemTokens[len - 2].kind === "word" && itemTokens[len - 2].lower === "as" && itemTokens[len - 1].kind === "word") {
    return itemTokens.slice(0, len - 2);
  }
  if (len >= 2 && itemTokens[len - 1].kind === "word" && itemTokens[len - 2].kind === "word") {
    return itemTokens.slice(0, len - 1);
  }
  return itemTokens;
}

/**
 * Отделяет хвостовой алиас элемента SELECT от токенов самого выражения.
 * @param {Array} itemTokens
 * @returns {{ core: Array, alias: string|null }}
 */
function extractSelectColumnAlias(itemTokens) {
  const len = itemTokens.length;
  if (len >= 3 &&
      itemTokens[len - 2].kind === "word" &&
      itemTokens[len - 2].lower === "as" &&
      itemTokens[len - 1].kind === "word" &&
      !itemTokens[len - 1].quoted) {
    return { core: itemTokens.slice(0, len - 2), alias: itemTokens[len - 1].value };
  }
  if (len >= 2 &&
      itemTokens[len - 1].kind === "word" &&
      !itemTokens[len - 1].quoted &&
      itemTokens[len - 2].kind === "word" &&
      itemTokens[len - 2].lower !== "as") {
    return { core: itemTokens.slice(0, len - 1), alias: itemTokens[len - 1].value };
  }
  return { core: itemTokens, alias: null };
}

/**
 * Нормализует SQL-тип приведения даты/времени к каноническому виду.
 * @param {string} raw
 * @returns {string|null}
 */
export function normalizeDateTimeCastType(raw) {
  if (!raw) return null;
  const key = String(raw).trim().toLowerCase().replace(/\s+/g, " ");
  const map = {
    date: "date",
    timestamp: "timestamp",
    timestamptz: "timestamptz",
    "timestamp with time zone": "timestamptz",
    "timestamp without time zone": "timestamp",
    time: "time",
    timetz: "timetz",
    "time with time zone": "timetz",
    "time without time zone": "time"
  };
  return map[key] || null;
}

const ISO_DATE_VALUE_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/;

/**
 * Проверяет, похоже ли значение на ISO-дату/время.
 * @param {string} raw
 * @returns {boolean}
 */
export function isDateLikeValue(raw) {
  if (typeof raw !== "string") return false;
  return ISO_DATE_VALUE_RE.test(raw.trim());
}

function unquoteSqlStringToken(token) {
  if (!token || token.kind !== "string") return "";
  const value = token.value;
  return value.length >= 2 ? value.slice(1, -1).replace(/''/g, "'") : value;
}

function buildDateExpression(value, castType) {
  const literal = `'${String(value).replace(/'/g, "''")}'`;
  return castType ? `${literal}::${castType}` : literal;
}

/**
 * Распознаёт простую константу в SELECT: true/false, число или дату/время.
 * @param {Array} coreTokens — токены выражения без алиаса
 * @returns {{ kind: string, value: boolean|string, castType?: string|null, expression: string }|null}
 */
function detectConstantLiteral(coreTokens) {
  if (!coreTokens || coreTokens.length === 0) return null;

  // Типизированный литерал: DATE '...', TIMESTAMP '...', TIMESTAMPTZ '...'
  if (coreTokens.length === 2 &&
      coreTokens[0].kind === "word" &&
      !coreTokens[0].quoted &&
      coreTokens[1].kind === "string") {
    const castType = normalizeDateTimeCastType(coreTokens[0].value);
    const value = unquoteSqlStringToken(coreTokens[1]);
    if (castType && isDateLikeValue(value)) {
      return {
        kind: "date",
        value,
        castType,
        expression: `${coreTokens[0].value} ${coreTokens[1].value}`
      };
    }
  }

  // Строковый литерал: '...' или '...'::<тип>
  if (coreTokens[0].kind === "string") {
    if (coreTokens.some(t => t.quoted)) return null;
    const value = unquoteSqlStringToken(coreTokens[0]);
    if (!isDateLikeValue(value)) return null;
    if (coreTokens.length === 1) {
      return { kind: "date", value, castType: null, expression: coreTokens[0].value };
    }
    if (coreTokens.length >= 3 && coreTokens[1].kind === "op" && coreTokens[1].value === "::") {
      const typeText = coreTokens.slice(2).map(t => t.value).join(" ");
      const castType = normalizeDateTimeCastType(typeText);
      if (castType) {
        return { kind: "date", value, castType, expression: buildDateExpression(value, castType) };
      }
    }
    return null;
  }

  if (coreTokens.some(t => t.quoted)) return null;
  const text = coreTokens.map(t => t.value).join("").replace(/\s+/g, "");
  if (/^(true|false)$/i.test(text)) {
    const normalized = text.toLowerCase();
    return { kind: "boolean", value: normalized === "true", expression: normalized };
  }
  if (/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(text)) {
    return { kind: "number", value: text, expression: text };
  }
  return null;
}

/**
 * Разбирает плоский SQL-скрипт в патч состояния Генератора шаблонов.
 * @param {string} rawSql
 * @param {object} catalogData
 * @param {object} [options] { contextDb }
 * @returns {object}
 */
export function parseSqlToBuilderState(rawSql, catalogData = null, options = {}) {
  const { contextDb = null } = options || {};
  const cleanSql = stripSqlCommentsSafe(rawSql);
  if (!cleanSql.trim()) {
    return { ok: false, reason: "SQL-скрипт пуст" };
  }

  const allTokens = tokenizeSql(cleanSql);
  const statements = splitTopLevelStatements(allTokens).filter(s => !isAuxiliaryStatement(s));
  if (statements.length === 0) {
    return { ok: false, reason: "Не найдено SQL-запросов для разбора" };
  }

  let selectInfo = null;
  for (const stmt of statements) {
    const unwrapped = unwrapStatementToSelect(stmt);
    if (unwrapped.ok) {
      selectInfo = unwrapped;
      break;
    }
    if (unwrapped.unsupportedFeatures) {
      return unwrapped;
    }
  }
  if (!selectInfo) {
    return unwrapStatementToSelect(statements[0]);
  }

  const selectTokens = selectInfo.tokens;
  const unsupported = detectUnsupportedFeatures(selectTokens);
  if (unsupported.length > 0) {
    return {
      ok: false,
      unsupportedFeatures: unsupported,
      reason: `Скрипт содержит неподдерживаемые конструкции: ${unsupported.join(", ")}. Пока поддерживаются только плоские SELECT ... FROM ... JOIN ... WHERE.`
    };
  }

  // Находим границы SELECT ... FROM ...
  let fromIdx = -1;
  let intoIdx = -1;
  let depth = 0;
  for (let i = 1; i < selectTokens.length; i++) {
    const t = selectTokens[i];
    if (t.kind === "lparen") depth++;
    else if (t.kind === "rparen" && depth > 0) depth--;
    else if (depth === 0 && t.kind === "word") {
      if (t.lower === "into" && intoIdx === -1 && fromIdx === -1) intoIdx = i;
      if (t.lower === "from") { fromIdx = i; break; }
    }
  }

  if (fromIdx === -1) {
    return { ok: false, reason: "В запросе отсутствует секция FROM" };
  }

  const selectEndIdx = intoIdx !== -1 ? intoIdx : fromIdx;
  let selectStartIdx = 1;
  if (selectTokens[1]?.kind === "word" && selectTokens[1].lower === "distinct") {
    selectStartIdx = 2;
  }
  const selectClauseTokens = selectTokens.slice(selectStartIdx, selectEndIdx);

  // Парсим FROM
  const fromEndIdx = findNextTopLevelClauseIdx(selectTokens, fromIdx + 1);
  const fromClauseTokens = selectTokens.slice(fromIdx + 1, fromEndIdx);
  if (splitByTopLevelComma(fromClauseTokens).length > 1) {
    return {
      ok: false,
      unsupportedFeatures: ["неявный JOIN через запятую в FROM"],
      reason: "Неявное соединение таблиц через запятую в FROM пока не поддерживается (используйте JOIN ... ON)."
    };
  }

  const fromNameRes = readDottedName(fromClauseTokens, 0);
  if (!fromNameRes) {
    return { ok: false, reason: "Не удалось распознать имя таблицы в секции FROM" };
  }
  const fromAliasRes = readOptionalAlias(fromClauseTokens, fromNameRes.nextIdx);
  const fromResolved = resolveParsedTable(fromNameRes.name, catalogData, contextDb);
  const baseTableKey = getTableKey(fromResolved);

  const selectedTables = [{
    db: fromResolved.db,
    schema: fromResolved.schema,
    table: fromResolved.table,
    fullId: `${fromResolved.db}-${fromResolved.schema}-${fromResolved.table}`
  }];
  const aliasToKey = new Map();
  if (fromAliasRes.alias) {
    aliasToKey.set(fromAliasRes.alias.toLowerCase(), baseTableKey);
  }
  aliasToKey.set(fromResolved.table.toLowerCase(), baseTableKey);

  const warnings = [];
  if (!fromResolved.foundInCatalog) {
    warnings.push(`Таблица FROM «${fromNameRes.name}» не найдена в метаданных каталога.`);
  }

  // Парсим JOIN ... ON ... и WHERE ...
  const parsedJoins = [];
  let whereTokens = [];
  let cursor = fromEndIdx;

  while (cursor < selectTokens.length) {
    const tok = selectTokens[cursor];
    if (tok.kind === "word" && tok.lower === "where") {
      const whereEnd = findNextTopLevelClauseIdx(selectTokens, cursor + 1);
      whereTokens = selectTokens.slice(cursor + 1, whereEnd);
      cursor = whereEnd;
      continue;
    }

    const joinMatch = matchJoinPrefix(selectTokens, cursor);
    if (joinMatch) {
      if (joinMatch.warning) warnings.push(joinMatch.warning);
      const joinEnd = findNextTopLevelClauseIdx(selectTokens, joinMatch.nextIdx);
      const bodyTokens = selectTokens.slice(joinMatch.nextIdx, joinEnd);
      const tblRes = readDottedName(bodyTokens, 0);
      if (!tblRes) {
        return { ok: false, reason: "Не удалось распознать имя таблицы после JOIN" };
      }
      const aliasRes = readOptionalAlias(bodyTokens, tblRes.nextIdx);
      const resolved = resolveParsedTable(tblRes.name, catalogData, contextDb);
      const tblKey = getTableKey(resolved);

      let condTokens = [];
      if (bodyTokens[aliasRes.nextIdx]?.kind === "word" && bodyTokens[aliasRes.nextIdx].lower === "on") {
        condTokens = bodyTokens.slice(aliasRes.nextIdx + 1);
      }

      parsedJoins.push({
        rawName: tblRes.name,
        resolved,
        tableKey: tblKey,
        alias: aliasRes.alias,
        joinType: joinMatch.joinType,
        condTokens
      });

      cursor = joinEnd;
      continue;
    }

    // Игнорируем ORDER BY / LIMIT после WHERE
    break;
  }

  const seenTableKeys = new Set([baseTableKey]);
  const userSelectedParents = {};
  const userSelectedSources = {};
  const userCustomConditions = {};
  const orderedJoinTypes = [];

  for (const j of parsedJoins) {
    if (!j.resolved.foundInCatalog) {
      warnings.push(`Таблица «${j.rawName}» не найдена в метаданных каталога.`);
    }
    if (seenTableKeys.has(j.tableKey)) {
      warnings.push(`Повторное подключение таблицы «${j.resolved.table}» объединено с основным узлом в простом графе.`);
      if (j.alias) aliasToKey.set(j.alias.toLowerCase(), j.tableKey);
      continue;
    }

    seenTableKeys.add(j.tableKey);
    selectedTables.push({
      db: j.resolved.db,
      schema: j.resolved.schema,
      table: j.resolved.table,
      fullId: `${j.resolved.db}-${j.resolved.schema}-${j.resolved.table}`
    });

    if (j.alias) {
      aliasToKey.set(j.alias.toLowerCase(), j.tableKey);
    }
    aliasToKey.set(j.resolved.table.toLowerCase(), j.tableKey);
    orderedJoinTypes.push(j.joinType);

    // Определяем родителя по алиасам в условии ON (исключая сам узел)
    const refKeys = collectReferencedTableKeys(j.condTokens, aliasToKey);
    refKeys.delete(j.tableKey);
    const parentKey = refKeys.size > 0 ? [...refKeys][0] : baseTableKey;
    userSelectedParents[j.tableKey] = parentKey;

    if (j.condTokens.length > 0) {
      const condTemplate = sliceSqlWithAliasMap(
        j.condTokens,
        cleanSql,
        (al) => {
          const k = aliasToKey.get(al);
          return k ? `{{${k}}}` : null;
        }
      );
      if (condTemplate) {
        userCustomConditions[j.tableKey] = {
          parentKey,
          joinType: j.joinType,
          conditionTemplate: condTemplate
        };
        userSelectedSources[j.tableKey] = "custom";
      }
    }
  }

  // Если большинство JOIN — INNER JOIN, выставляем defaultJoinType = "JOIN"
  const joinCount = orderedJoinTypes.filter(t => t === "JOIN").length;
  const leftCount = orderedJoinTypes.filter(t => t === "LEFT JOIN").length;
  const defaultJoinType = joinCount > leftCount ? "JOIN" : "LEFT JOIN";

  // Вычисляем реальные алиасы графа через buildJoinPlan, чтобы переложить WHERE в актуальные алиасы
  const plan = buildJoinPlan(selectedTables, {
    catalogData,
    baseTableKey,
    defaultJoinType,
    userSelectedParents,
    userSelectedSources,
    userCustomConditions
  });

  // Разбираем WHERE по алиасам таблиц
  const userTableFilters = {};
  const filterBuckets = new Map();
  if (whereTokens.length > 0) {
    const andClauses = splitByTopLevelAnd(whereTokens);
    for (const clauseTokens of andClauses) {
      const hasTopOr = (() => {
        let d = 0;
        for (const t of clauseTokens) {
          if (t.kind === "lparen") d++;
          else if (t.kind === "rparen" && d > 0) d--;
          else if (d === 0 && t.kind === "word" && t.lower === "or") return true;
        }
        return false;
      })();

      const refs = collectReferencedTableKeys(clauseTokens, aliasToKey);
      if (hasTopOr && refs.size !== 1) {
        const rawText = cleanSql.slice(clauseTokens[0].start, clauseTokens[clauseTokens.length - 1].end).trim();
        warnings.push(`Сложное условие WHERE с OR пропущено: «${rawText.slice(0, 60)}${rawText.length > 60 ? "…" : ""}»`);
        continue;
      }

      if (refs.size === 1) {
        const ownerKey = [...refs][0];
        const rewritten = sliceSqlWithAliasMap(
          clauseTokens,
          cleanSql,
          (al) => {
            const k = aliasToKey.get(al);
            return k ? (plan.aliasMap.get(k) || null) : null;
          }
        );
        if (rewritten) {
          if (!filterBuckets.has(ownerKey)) filterBuckets.set(ownerKey, []);
          filterBuckets.get(ownerKey).push(rewritten);
        }
      } else {
        const rawText = cleanSql.slice(clauseTokens[0].start, clauseTokens[clauseTokens.length - 1].end).trim();
        warnings.push(`Условие WHERE по нескольким/неизвестным таблицам пропущено: «${rawText.slice(0, 60)}${rawText.length > 60 ? "…" : ""}»`);
      }
    }

    for (const [k, list] of filterBuckets.entries()) {
      userTableFilters[k] = list.join(" AND ");
    }
  }

  // Разбираем SELECT-колонки
  const selectItems = splitByTopLevelComma(selectClauseTokens);
  const selectedColsByKey = new Map();
  const wildcardKeys = new Set();
  const computedColumns = [];
  const computedByAlias = new Map();
  let hasGlobalStar = false;
  let explicitColCount = 0;

  for (const itemTokens of selectItems) {
    if (itemTokens.length === 1 && itemTokens[0].kind === "star") {
      hasGlobalStar = true;
      continue;
    }

    const core = stripTrailingColumnAlias(itemTokens);
    if (core.length === 3 && core[0].kind === "word" && core[1].kind === "dot" && core[2].kind === "star") {
      const k = aliasToKey.get(core[0].lower);
      if (k) wildcardKeys.add(k);
      continue;
    }

    if (core.length === 3 && core[0].kind === "word" && core[1].kind === "dot" && core[2].kind === "word") {
      const k = aliasToKey.get(core[0].lower);
      if (k) {
        if (!selectedColsByKey.has(k)) selectedColsByKey.set(k, []);
        const colName = core[2].value;
        if (!selectedColsByKey.get(k).some(c => c.toLowerCase() === colName.toLowerCase())) {
          selectedColsByKey.get(k).push(colName);
        }
        explicitColCount++;
        continue;
      }
    }

    if (core.length === 1 && core[0].kind === "word") {
      const colLow = core[0].lower;
      const matches = [];
      for (const tbl of selectedTables) {
        const cols = getTableColumnObjects(tbl, catalogData);
        const hit = cols.find(c => c.name.toLowerCase() === colLow);
        if (hit) matches.push({ key: getTableKey(tbl), name: hit.name });
      }
      if (matches.length === 1) {
        const { key, name } = matches[0];
        if (!selectedColsByKey.has(key)) selectedColsByKey.set(key, []);
        if (!selectedColsByKey.get(key).some(c => c.toLowerCase() === name.toLowerCase())) {
          selectedColsByKey.get(key).push(name);
        }
        explicitColCount++;
        continue;
      }
    }

    const rawExpr = cleanSql.slice(itemTokens[0].start, itemTokens[itemTokens.length - 1].end).trim();
    const shortExpr = `${rawExpr.slice(0, 55)}${rawExpr.length > 55 ? "…" : ""}`;

    const { core: exprTokens, alias } = extractSelectColumnAlias(itemTokens);
    const literal = detectConstantLiteral(exprTokens);
    if (literal) {
      if (!alias || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
        warnings.push(`Константа в SELECT без корректного имени поля пропущена: «${shortExpr}»`);
        continue;
      }
      const aliasLow = alias.toLowerCase();
      const existingIdx = computedByAlias.has(aliasLow) ? computedByAlias.get(aliasLow) : -1;
      const entry = {
        id: existingIdx >= 0 ? computedColumns[existingIdx].id : `cc_${computedColumns.length + 1}`,
        alias,
        kind: literal.kind,
        value: literal.value,
        expression: literal.expression
      };
      if (literal.kind === "date") entry.castType = literal.castType ?? null;
      if (existingIdx >= 0) {
        computedColumns[existingIdx] = entry;
        warnings.push(`Расчётное поле «${alias}» встречается в SELECT несколько раз — использовано последнее значение.`);
      } else {
        computedByAlias.set(aliasLow, computedColumns.length);
        computedColumns.push(entry);
      }
      continue;
    }

    warnings.push(`Вычисляемое поле в SELECT пропущено: «${shortExpr}»`);
  }

  let timelineAttributeMode = "all";
  const timelineSelectedColumns = {};

  if (explicitColCount > 0 && !hasGlobalStar) {
    timelineAttributeMode = "selected";
    for (const [k, cols] of selectedColsByKey.entries()) {
      timelineSelectedColumns[k] = cols;
    }
    // Если для части таблиц был alias.*, раскрываем все её колонки, чтобы ничего не потерять
    for (const wk of wildcardKeys) {
      const tbl = selectedTables.find(t => getTableKey(t) === wk);
      if (tbl) {
        const allCols = getTableColumnObjects(tbl, catalogData).map(c => c.name);
        if (allCols.length > 0) {
          timelineSelectedColumns[wk] = allCols;
        }
      }
    }
  }

  return {
    ok: true,
    warnings,
    summary: {
      tablesCount: selectedTables.length,
      joinsCount: selectedTables.length - 1,
      filtersCount: Object.keys(userTableFilters).length,
      selectedColumnsCount: explicitColCount
    },
    statePatch: {
      selectedTables,
      baseTableKey,
      defaultJoinType,
      userSelectedParents,
      userSelectedSources,
      userCustomConditions,
      userTableFilters,
      timelineAttributeMode,
      timelineSelectedColumns,
      computedColumns
    }
  };
}
