/* 
MODULE: src/utils/sqlJoinInference.js
ROLE: Движок анализа и вывода связей (JOIN Inference Engine) для построения шаблонов витрин.
DESIGN: Модульная архитектура со стратегиями вывода связей (Strategy Pattern),
        позволяющая легко подключать новые эвристики, AI-модели и валидаторы в будущем.
*/

/**
 * Генерирует читаемый короткий алиас для таблицы (например, account_detail -> ad).
 * @param {string} tableName 
 * @param {Set<string>} existingAliases 
 * @returns {string}
 */
export function generateTableAlias(tableName, existingAliases = new Set()) {
  const cleanName = tableName.replace(/^v_/, "").replace(/^ext_/, "");
  const parts = cleanName.split("_").filter(Boolean);
  let baseAlias = "";

  if (parts.length >= 2) {
    baseAlias = parts.map(p => p[0]).join("").toLowerCase();
  } else if (cleanName.length > 0) {
    baseAlias = cleanName.substring(0, Math.min(3, cleanName.length)).toLowerCase();
  } else {
    baseAlias = "t";
  }

  // Если алиас уже занят, добавляем числовой суффикс
  let finalAlias = baseAlias;
  let counter = 2;
  while (existingAliases.has(finalAlias)) {
    finalAlias = `${baseAlias}${counter}`;
    counter++;
  }
  existingAliases.add(finalAlias);
  return finalAlias;
}

/**
 * Нормализует имя таблицы до "чистого" имени без внешних префиксов типа dm.ext_dds.
 * @param {string} fullName 
 * @returns {string}
 */
export function normalizeTableName(fullName) {
  if (!fullName) return "";
  const parts = fullName.split(".");
  return parts[parts.length - 1].toLowerCase().trim();
}

/**
 * Проверяет, является ли таблица или витрина временным черновиком (tmp_*).
 * @param {string|object} item 
 * @returns {boolean}
 */
export function isTemporaryTable(item) {
  if (!item) return false;
  const name = typeof item === "string" ? item : (item.table || item.name || "");
  const clean = normalizeTableName(name);
  return clean.startsWith("tmp_");
}

/**
 * Получает канонический ключ таблицы (db.schema.table).
 * @param {string|object} item 
 * @returns {string}
 */
export function getTableKey(item) {
  if (typeof item === "string") return item.toLowerCase();
  if (item && item.db && item.schema && item.table) {
    return `${item.db}.${item.schema}.${item.table}`.toLowerCase();
  }
  if (item && item.name) return item.name.toLowerCase();
  return "";
}

/**
 * Технические поля хранилища, которые не являются бизнес-ключами
 * и не должны предлагаться в качестве самостоятельных условий JOIN.
 */
export const TECHNICAL_COLUMN_NAMES = new Set([
  "source_system_id",
  "source_system_cd",
  "system_id",
  "is_active",
  "is_deleted",
  "dwh_start_date",
  "dwh_end_date",
  "etl_process_id",
  "load_dttm",
  "load_date"
]);

/**
 * Проверяет, состоит ли условие JOIN исключительно из сравнения технических полей
 * (например, td.source_system_id = md.source_system_id).
 * @param {string} condition 
 * @returns {boolean}
 */
export function isPurelyTechnicalCondition(condition) {
  if (!condition) return false;
  const clean = condition.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  if (!clean) return false;

  const clauses = clean.split(/\s+AND\s+/i);
  if (clauses.length === 0) return false;

  const sqlKeywords = new Set([
    "and", "or", "on", "is", "not", "null", "true", "false",
    "case", "when", "then", "else", "end", "coalesce", "cast"
  ]);

  let totalColComparisons = 0;
  let technicalColComparisons = 0;

  for (const clause of clauses) {
    const m = clause.match(/(?:[a-zA-Z0-9_{}]+\.)?([a-zA-Z0-9_]+)\s*=\s*(?:[a-zA-Z0-9_{}]+\.)?([a-zA-Z0-9_]+)/i);
    if (m) {
      const colLeft = m[1].toLowerCase();
      const colRight = m[2].toLowerCase();
      if (!sqlKeywords.has(colLeft) && !sqlKeywords.has(colRight)) {
        totalColComparisons++;
        if (TECHNICAL_COLUMN_NAMES.has(colLeft) || TECHNICAL_COLUMN_NAMES.has(colRight)) {
          technicalColComparisons++;
        }
      }
    }
  }

  return totalColComparisons > 0 && totalColComparisons === technicalColComparisons;
}

/**
 * Разбивает условие JOIN на отдельные предикаты по оператору AND.
 * @param {string} condition 
 * @returns {Array<string>}
 */
export function splitConditionClauses(condition) {
  if (!condition) return [];
  const clean = condition.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  return clean.split(/\s+AND\s+/i).map(c => c.trim()).filter(Boolean);
}

/**
 * Проверяет, является ли выражение литералом (строка, число, boolean, null, date-функции).
 * @param {string} str 
 * @returns {boolean}
 */
export function isLiteralOrConstant(str) {
  if (!str) return false;
  const s = str.trim().toLowerCase();
  if (/^'.*'$/.test(s)) return true;
  if (/^\d+(\.\d+)?$/.test(s)) return true;
  if (["true", "false", "null", "current_date", "now()", "current_timestamp"].includes(s)) return true;
  return false;
}

/**
 * Извлекает чистое ключевое равенство (Clean Key) из составного условия JOIN,
 * отсекая технические поля (is_active и др.), литеральные фильтры и зависимости от третьих таблиц.
 * Возвращает строку очищенного условия или null, если условие не требовало очистки.
 * 
 * @param {string} condition 
 * @param {string} leftAlias 
 * @param {string} rightAlias 
 * @param {string} leftTable 
 * @param {string} rightTable 
 * @returns {string|null}
 */
export function extractCleanKeyCondition(condition, leftAlias, rightAlias, leftTable, rightTable) {
  const clauses = splitConditionClauses(condition);
  if (clauses.length <= 1) return null;

  const validClauses = [];
  const eqRegex = /^(?:([a-zA-Z0-9_{}]+)\.)?([a-zA-Z0-9_]+)\s*=\s*(?:([a-zA-Z0-9_{}]+)\.)?([a-zA-Z0-9_]+)$/i;

  const leftAliases = new Set([
    leftAlias?.toLowerCase(),
    leftTable?.toLowerCase(),
    normalizeTableName(leftTable)
  ].filter(Boolean));

  const rightAliases = new Set([
    rightAlias?.toLowerCase(),
    rightTable?.toLowerCase(),
    normalizeTableName(rightTable)
  ].filter(Boolean));

  for (const clause of clauses) {
    const cleanClause = clause.replace(/--.*$/, "").trim();
    const eqIdx = cleanClause.indexOf("=");
    if (eqIdx === -1) continue;
    const leftPart = cleanClause.slice(0, eqIdx).trim();
    const rightPart = cleanClause.slice(eqIdx + 1).trim();

    if (isLiteralOrConstant(leftPart) || isLiteralOrConstant(rightPart)) continue;
    if (cleanClause.toLowerCase().includes(" is ") || cleanClause.toLowerCase().includes(" in ")) continue;

    const m = eqRegex.exec(cleanClause);
    if (!m) continue;

    const a1 = (m[1] || "").toLowerCase();
    const c1 = m[2].toLowerCase();
    const a2 = (m[3] || "").toLowerCase();
    const c2 = m[4].toLowerCase();

    // Пропускаем технические поля (is_active, source_system_id и т.д.)
    if (TECHNICAL_COLUMN_NAMES.has(c1) || TECHNICAL_COLUMN_NAMES.has(c2)) continue;

    // Проверяем, что один операнд принадлежит left, а другой right
    const oneLeftOneRight = (leftAliases.has(a1) && rightAliases.has(a2)) ||
      (leftAliases.has(a2) && rightAliases.has(a1));

    if (oneLeftOneRight || (!a1 && !a2) || (!leftAlias && !rightAlias)) {
      validClauses.push(cleanClause);
    }
  }

  if (validClauses.length > 0 && validClauses.length < clauses.length) {
    return validClauses.join(" AND ");
  }
  return null;
}

// ============================================================================
// БАЗА ЗНАНИЙ JOIN (Knowledge Graph)
// ============================================================================

class JoinKnowledgeGraph {
  constructor() {
    // Ребра графа: Map<tableKey, Map<otherTableKey, Array<JoinEdge>>>
    this.adjacency = new Map();
    // Индекс по голому имени таблицы (для гибкого матчинга cross-schema ссылок)
    this.nameIndex = new Map();
    this.isIndexed = false;
  }

  /**
   * Добавляет двунаправленное ребро связи между двумя таблицами.
   */
  addEdge(sourceKey, targetKey, edgeInfo) {
    const src = sourceKey.toLowerCase();
    const tgt = targetKey.toLowerCase();
    if (src === tgt) return;

    if (!this.adjacency.has(src)) this.adjacency.set(src, new Map());
    if (!this.adjacency.get(src).has(tgt)) this.adjacency.get(src).set(tgt, []);
    this.adjacency.get(src).get(tgt).push(edgeInfo);

    // Добавляем симметричное ребро для поиска обратных связей
    if (!this.adjacency.has(tgt)) this.adjacency.set(tgt, new Map());
    if (!this.adjacency.get(tgt).has(src)) this.adjacency.get(tgt).set(src, []);
    this.adjacency.get(tgt).get(src).push({
      ...edgeInfo,
      isReversed: true,
      originalLeftTable: edgeInfo.originalRightTable,
      originalRightTable: edgeInfo.originalLeftTable,
      originalLeftAlias: edgeInfo.originalRightAlias,
      originalRightAlias: edgeInfo.originalLeftAlias,
      condition: edgeInfo.condition
    });

    // Индексация по базовым именам
    const srcName = normalizeTableName(src);
    const tgtName = normalizeTableName(tgt);
    if (!this.nameIndex.has(srcName)) this.nameIndex.set(srcName, new Set());
    if (!this.nameIndex.has(tgtName)) this.nameIndex.set(tgtName, new Set());
    this.nameIndex.get(srcName).add(src);
    this.nameIndex.get(tgtName).add(tgt);
  }

  /**
   * Возвращает все известные связи между двумя таблицами (прямые).
   */
  getDirectEdges(tableA, tableB) {
    const keyA = getTableKey(tableA);
    const keyB = getTableKey(tableB);

    // 1. Точное совпадение по full key
    const direct = this.adjacency.get(keyA)?.get(keyB);
    if (direct && direct.length > 0) return direct;

    // 2. Матчинг по нормализованным именам таблиц (например, dds.core.acc vs dm.ext_dds.acc)
    const nameA = normalizeTableName(keyA);
    const nameB = normalizeTableName(keyB);

    const candidatesA = this.nameIndex.get(nameA) || [keyA];
    const candidatesB = this.nameIndex.get(nameB) || [keyB];

    for (const cA of candidatesA) {
      for (const cB of candidatesB) {
        const edges = this.adjacency.get(cA)?.get(cB);
        if (edges && edges.length > 0) return edges;
      }
    }

    return null;
  }
}

// Глобальный синглтон базы знаний
export const knowledgeGraph = new JoinKnowledgeGraph();

// ============================================================================
// СТРАТЕГИИ ИЗВЛЕЧЕНИЯ И ВЫВОДА JOIN (Extensible Strategies)
// ============================================================================

/**
 * Стратегия 1: Парсинг реальных SQL-скриптов из catalogData.
 * Извлекает блоки FROM ... JOIN ... ON ... и сохраняет условия.
 */
export class SqlScriptMiningStrategy {
  name = "SqlScriptMiningStrategy";

  indexCatalog(catalogData, graph) {
    if (!catalogData) return;

    for (const dbName of Object.keys(catalogData)) {
      if (dbName === "source_system_map") continue;
      const schemas = catalogData[dbName];
      if (!schemas || typeof schemas !== "object") continue;

      for (const schemaName of Object.keys(schemas)) {
        const tables = schemas[schemaName];
        if (!tables || typeof tables !== "object") continue;

        for (const tableName of Object.keys(tables)) {
          if (isTemporaryTable(tableName)) continue;
          const tInfo = tables[tableName];
          if (!tInfo || !tInfo.sql_script) continue;

          const currentKey = `${dbName}.${schemaName}.${tableName}`;
          this._extractJoinsFromScript(tInfo.sql_script, currentKey, graph);
        }
      }
    }
  }

  _extractJoinsFromScript(script, currentMartKey, graph) {
    if (!script) return;
    if (isTemporaryTable(currentMartKey)) return;

    // Регулярное выражение для извлечения FROM таблицы
    const fromRegex = /\bfrom\s+([a-zA-Z0-9_\.]+)(?:\s+(?:as\s+)?([a-zA-Z0-9_]+))?/i;
    const fromMatch = fromRegex.exec(script);
    const baseTableRaw = fromMatch ? fromMatch[1] : null;
    const baseAlias = fromMatch && fromMatch[2] ? fromMatch[2] : null;

    if (isTemporaryTable(baseTableRaw)) return;

    // Карта алиасов в этом запросе
    const aliasMap = new Map();
    if (baseTableRaw) {
      const baseClean = normalizeTableName(baseTableRaw);
      if (baseAlias) aliasMap.set(baseAlias.toLowerCase(), baseTableRaw);
      aliasMap.set(baseClean, baseTableRaw);
    }

    // Регулярное выражение для извлечения JOIN секций
    const joinRegex = /(?:(inner|left|right|full|cross)\s+)?join\s+([a-zA-Z0-9_\.]+)(?:\s+(?:as\s+)?([a-zA-Z0-9_]+))?\s+on\s+([\s\S]*?)(?=(?:(?:inner|left|right|full|cross)?\s+join|\bwhere\b|\bgroup\s+by\b|\border\s+by\b|\blimit\b|\bhaving\b|\bwindow\b|\)|\;|$))/gi;

    let match;
    const joins = [];

    while ((match = joinRegex.exec(script)) !== null) {
      const joinType = (match[1] || "left").toUpperCase();
      const joinedTable = match[2];
      const joinedAlias = match[3] || null;
      let rawCondition = match[4].trim();

      // Очистка условия от завершающих символов
      rawCondition = rawCondition.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ");

      if (joinedAlias) {
        aliasMap.set(joinedAlias.toLowerCase(), joinedTable);
      }
      aliasMap.set(normalizeTableName(joinedTable), joinedTable);

      joins.push({
        joinType,
        joinedTable,
        joinedAlias,
        condition: rawCondition
      });
    }

    // Сохраняем связи между базовой таблицей и джойнами, а также между джойнами
    const allTablesInQuery = [];
    if (baseTableRaw) allTablesInQuery.push({ table: baseTableRaw, alias: baseAlias });

    const sourceAliasMap = Object.fromEntries(aliasMap);

    for (const j of joins) {
      if (isTemporaryTable(j.joinedTable)) continue;
      allTablesInQuery.push({ table: j.joinedTable, alias: j.joinedAlias });

      // Пытаемся понять, с какими таблицами из запроса соединяется j
      for (const prior of allTablesInQuery) {
        if (prior.table === j.joinedTable) continue;
        if (isTemporaryTable(prior.table)) continue;

        const priorAlias = prior.alias ? prior.alias.toLowerCase() : null;
        const priorName = normalizeTableName(prior.table);

        const mentionsPrior = (priorAlias && new RegExp(`\\b${priorAlias}\\.`, "i").test(j.condition)) ||
          new RegExp(`\\b${priorName}\\.`, "i").test(j.condition);

        if (mentionsPrior || allTablesInQuery.length === 2) {
          graph.addEdge(prior.table, j.joinedTable, {
            condition: j.condition,
            joinType: j.joinType,
            sourceMart: currentMartKey,
            confidence: 1.0,
            strategy: this.name,
            originalLeftTable: prior.table,
            originalRightTable: j.joinedTable,
            originalLeftAlias: prior.alias,
            originalRightAlias: j.joinedAlias,
            sourceAliasMap: sourceAliasMap
          });
        }
      }
    }
  }
}

/**
 * Стратегия 2: Эвристическое сопоставление по совпадающим колонкам-ключам (_id, _inn, _cd).
 */
export class CommonKeyMatchStrategy {
  name = "CommonKeyMatchStrategy";

  findJoin(tableA, tableB, catalogData) {
    const colsA = this._getTableColumns(tableA, catalogData);
    const colsB = this._getTableColumns(tableB, catalogData);
    if (!colsA || !colsB) return null;

    const setB = new Map(colsB.map(c => [c.name.toLowerCase(), c]));
    const matchedKeys = [];

    // Приоритетные суффиксы идентификаторов
    const prioritySuffixes = ["_id", "_code", "_cd", "_no", "_number", "_inn", "_guid"];

    for (const colA of colsA) {
      const nameLower = colA.name.toLowerCase();
      // Исключаем чисто технические поля (source_system_id, etl_process_id и др.)
      if (TECHNICAL_COLUMN_NAMES.has(nameLower)) {
        continue;
      }
      if (setB.has(nameLower)) {
        const isId = prioritySuffixes.some(s => nameLower.endsWith(s)) || nameLower === "id";
        if (isId) {
          matchedKeys.push({ colName: colA.name, isId: true });
        }
      }
    }

    if (matchedKeys.length > 0) {
      const bestKey = matchedKeys[0].colName;
      return {
        condition: `{{aliasLeft}}.${bestKey} = {{aliasRight}}.${bestKey}`,
        confidence: 0.7,
        strategy: this.name,
        note: `Предположение по совпадающему ключу ${bestKey}`,
        originalLeftAlias: null,
        originalRightAlias: null
      };
    }

    return null;
  }

  _getTableColumns(tableItem, catalogData) {
    if (!catalogData) return null;
    let db, schema, table;
    if (typeof tableItem === "object") {
      ({ db, schema, table } = tableItem);
    } else if (typeof tableItem === "string") {
      const parts = tableItem.split(".");
      if (parts.length === 3) [db, schema, table] = parts;
      else if (parts.length === 1) table = parts[0];
    }

    if (db && schema && table) {
      return catalogData[db]?.[schema]?.[table]?.columns || null;
    }

    if (table) {
      for (const d of Object.keys(catalogData)) {
        for (const s of Object.keys(catalogData[d] || {})) {
          if (catalogData[d][s][table]) {
            return catalogData[d][s][table].columns || null;
          }
        }
      }
    }
    return null;
  }
}

/**
 * Стратегия 3: Вывод связей на основе Column-Level Lineage (зарезервировано).
 */
export class ColumnLineageStrategy {
  name = "ColumnLineageStrategy";

  findJoin(tableA, tableB, catalogData) {
    return null;
  }
}

// Реестр стратегий (легко расширяется новыми)
export const inferenceStrategies = [
  new SqlScriptMiningStrategy(),
  new CommonKeyMatchStrategy(),
  new ColumnLineageStrategy()
];

// ============================================================================
// ОСНОВНОЙ ПАЙПЛАЙН ГЕНЕРАЦИИ ШАБЛОНА
// ============================================================================

/**
 * Инициализирует граф знаний связей из каталога (ленивая загрузка 1 раз).
 * @param {object} catalogData 
 */
export function initJoinKnowledgeGraph(catalogData) {
  if (knowledgeGraph.isIndexed) return;
  const scriptStrategy = inferenceStrategies.find(s => s instanceof SqlScriptMiningStrategy);
  if (scriptStrategy) {
    scriptStrategy.indexCatalog(catalogData, knowledgeGraph);
  }
  knowledgeGraph.isIndexed = true;
}

/**
 * Преобразует строковое имя таблицы в объект с метаданными { db, schema, table, fullKey, fullId }.
 * Поддерживает форматы:
 * - db.schema.table
 * - schema.table (с авто-маппингом схем ext_dds -> dds.core и т.д.)
 * - table (поиск по catalogData)
 */
export function resolveTableInfo(rawName, catalogData) {
  if (!rawName) return null;
  const clean = rawName.replace(/["`\[\]]/g, "").trim().toLowerCase();
  const parts = clean.split(".");

  if (parts.length === 3) {
    let [db, schema, table] = parts;
    if (db === "dm" && schema === "ext_dds") {
      db = "dds";
      schema = "core";
    } else if (db === "dm" && schema === "ext_calc") {
      db = "dds";
      schema = "calc";
    } else if (db === "dm" && schema === "ext_ods") {
      db = "ods";
      schema = "core";
    } else if (db === "dds" && schema === "ext_ods") {
      db = "ods";
      schema = "core";
    }

    return {
      db,
      schema,
      table,
      fullKey: `${db}.${schema}.${table}`,
      fullId: `${db}-${schema}-${table}`
    };
  }

  if (parts.length === 2) {
    let [schema, table] = parts;
    let db = null;

    if (schema === "ext_dds") {
      db = "dds";
      schema = "core";
    } else if (schema === "ext_calc") {
      db = "dds";
      schema = "calc";
    } else if (schema === "ext_ods") {
      db = "ods";
      schema = "core";
    }

    if (!db && catalogData) {
      for (const d of Object.keys(catalogData)) {
        if (d === "source_system_map") continue;
        if (catalogData[d]?.[schema]?.[table]) {
          db = d;
          break;
        }
      }
    }

    if (!db) {
      db = (schema === "calc" || schema === "core") ? "dds" : "dm";
    }

    return {
      db,
      schema,
      table,
      fullKey: `${db}.${schema}.${table}`,
      fullId: `${db}-${schema}-${table}`
    };
  }

  if (parts.length === 1) {
    const table = parts[0];
    if (catalogData) {
      for (const d of Object.keys(catalogData)) {
        if (d === "source_system_map") continue;
        for (const s of Object.keys(catalogData[d] || {})) {
          if (catalogData[d][s]?.[table]) {
            return {
              db: d,
              schema: s,
              table,
              fullKey: `${d}.${s}.${table}`,
              fullId: `${d}-${s}-${table}`
            };
          }
        }
      }
    }
    return {
      db: "dds",
      schema: "core",
      table,
      fullKey: `dds.core.${table}`,
      fullId: `dds-core-${table}`
    };
  }

  return null;
}

/**
 * Нормализует шаблон условия соединения для подсчета частотности одинаковых ключей соединения.
 */
export function normalizeConditionPattern(cond, leftAlias, rightAlias, leftTable, rightTable) {
  if (!cond) return "";
  let c = cond.toLowerCase().replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const lNames = [leftAlias, leftTable ? normalizeTableName(leftTable) : null].filter(Boolean);
  const rNames = [rightAlias, rightTable ? normalizeTableName(rightTable) : null].filter(Boolean);

  for (const n of lNames) {
    c = c.replace(new RegExp(`\\b${n}\\.`, "gi"), "$L.");
  }
  for (const n of rNames) {
    c = c.replace(new RegExp(`\\b${n}\\.`, "gi"), "$R.");
  }
  return c;
}

/**
 * Находит таблицы, используемые в условии JOIN (по алиасам), которые ещё не добавлены в шаблон.
 */
export function findMissingTables(edge, leftTable, rightTable, currentTables, catalogData) {
  if (!edge || !edge.condition) return [];
  const condition = edge.condition;
  const sourceAliasMap = edge.sourceAliasMap || {};

  const leftNames = new Set([
    normalizeTableName(edge.originalLeftTable),
    leftTable ? normalizeTableName(getTableKey(leftTable)) : null,
    leftTable ? normalizeTableName(leftTable.table) : null,
    edge.originalLeftAlias?.toLowerCase()
  ].filter(Boolean));

  const rightNames = new Set([
    normalizeTableName(edge.originalRightTable),
    rightTable ? normalizeTableName(getTableKey(rightTable)) : null,
    rightTable ? normalizeTableName(rightTable.table) : null,
    edge.originalRightAlias?.toLowerCase()
  ].filter(Boolean));

  const currentKeys = new Set(currentTables.map(t => getTableKey(t).toLowerCase()));
  const currentNames = new Set(currentTables.map(t => normalizeTableName(t.table || t.name)));

  const regex = /\b([a-zA-Z0-9_]+)\.[a-zA-Z0-9_]+/g;
  const missing = [];
  const seenAliases = new Set();
  let m;

  while ((m = regex.exec(condition)) !== null) {
    const aliasLower = m[1].toLowerCase();
    if (leftNames.has(aliasLower) || rightNames.has(aliasLower) || seenAliases.has(aliasLower)) {
      continue;
    }
    seenAliases.add(aliasLower);

    const rawTableName = sourceAliasMap[aliasLower] || aliasLower;
    // Игнорируем временные таблицы (tmp_*), чтобы не предлагать их для добавления в шаблон
    if (isTemporaryTable(rawTableName)) continue;

    const resolved = resolveTableInfo(rawTableName, catalogData);
    if (resolved && isTemporaryTable(resolved.table)) continue;

    const normName = resolved ? normalizeTableName(resolved.table) : normalizeTableName(rawTableName);
    const fullKey = resolved ? resolved.fullKey.toLowerCase() : rawTableName.toLowerCase();

    // Проверяем, добавлена ли уже таблица в текущий набор таблиц шаблона
    const isPresent = currentKeys.has(fullKey) || currentNames.has(normName);
    if (!isPresent) {
      missing.push({
        alias: aliasLower,
        rawName: rawTableName,
        table: resolved ? resolved.table : normName,
        schema: resolved ? resolved.schema : "core",
        db: resolved ? resolved.db : "dds",
        fullKey: resolved ? resolved.fullKey : `dds.core.${normName}`,
        fullId: resolved ? resolved.fullId : `dds-core-${normName}`
      });
    }
  }

  return missing;
}

/**
 * Оценивает качество связи для умного ранжирования.
 * Приоритет: чистые условия (без чужих алиасов) и часто встречающиеся в витринах DWH.
 */
export function scoreEdge(edge, leftTable, rightTable, currentTables, frequency = 1, missingTables = []) {
  let score = 0;

  // 1. Базовый вес стратегии (100 для скриптов витрин, 70 для эвристики ключей)
  const confidence = typeof edge.confidence === "number" ? edge.confidence : 1.0;
  score += Math.round(confidence * 100);

  // 2. Чистота связи (Cleanliness)
  if (missingTables.length === 0) {
    score += 50; // Чистое бинарное соединение или все зависимости уже в запросе
  } else {
    // Штраф за каждую недостающую таблицу в шаблоне
    score -= missingTables.length * 30;
  }

  // 3. Частотность: +5 за каждое использование в других витринах (макс 30)
  const freqBonus = Math.min((frequency - 1) * 5, 30);
  score += freqBonus;

  // 4. Простота: небольшой штраф за чрезмерные AND фильтры
  if (edge.condition) {
    const andCount = (edge.condition.match(/\band\b/gi) || []).length;
    score -= Math.min(andCount * 3, 15);
  }

  return score;
}

/**
 * Адаптирует псевдонимы колонок в выражении ON под новые алиасы в генерируемом шаблоне.
 * НЕ удаляет чужие алиасы (сохраняет условие полностью), но если чужая таблица уже есть в шаблоне —
 * адаптирует её алиас к актуальному алиасу в запросе.
 */
export function adaptConditionAliases(edge, newLeftAlias, newRightAlias, extraAliasMap = null) {
  if (!edge || !edge.condition) return "";
  let result = edge.condition;

  // Если это шаблон со спец-токенами
  if (result.includes("{{aliasLeft}}") || result.includes("{{aliasRight}}")) {
    return result
      .replace(/\{\{aliasLeft\}\}/g, newLeftAlias)
      .replace(/\{\{aliasRight\}\}/g, newRightAlias);
  }

  const origLeftAlias = edge.originalLeftAlias;
  const origRightAlias = edge.originalRightAlias;

  // Заменяем оригинальные алиасы через границы слов
  if (origLeftAlias && origLeftAlias.toLowerCase() !== newLeftAlias.toLowerCase()) {
    result = result.replace(new RegExp(`\\b${origLeftAlias}\\.`, "gi"), `${newLeftAlias}.`);
  }
  if (origRightAlias && origRightAlias.toLowerCase() !== newRightAlias.toLowerCase()) {
    result = result.replace(new RegExp(`\\b${origRightAlias}\\.`, "gi"), `${newRightAlias}.`);
  }

  // Также заменяем имена таблиц, если они использовались вместо алиасов
  if (edge.originalLeftTable) {
    const leftName = normalizeTableName(edge.originalLeftTable);
    result = result.replace(new RegExp(`\\b${leftName}\\.`, "gi"), `${newLeftAlias}.`);
  }
  if (edge.originalRightTable) {
    const rightName = normalizeTableName(edge.originalRightTable);
    result = result.replace(new RegExp(`\\b${rightName}\\.`, "gi"), `${newRightAlias}.`);
  }

  // Если в запросе присутствуют и другие таблицы (extraAliasMap),
  // и в условии упомянуты их оригинальные алиасы из sourceAliasMap, адаптируем и их алиасы!
  if (extraAliasMap && edge.sourceAliasMap) {
    for (const [origAlias, rawTable] of Object.entries(edge.sourceAliasMap)) {
      if (origAlias.toLowerCase() === origLeftAlias?.toLowerCase() ||
        origAlias.toLowerCase() === origRightAlias?.toLowerCase()) {
        continue;
      }
      const tableNorm = normalizeTableName(rawTable);
      for (const [currKey, currAlias] of extraAliasMap.entries()) {
        if (currKey === rawTable.toLowerCase() || normalizeTableName(currKey) === tableNorm) {
          result = result.replace(new RegExp(`\\b${origAlias}\\.`, "gi"), `${currAlias}.`);
          break;
        }
      }
    }
  }

  return result;
}

/**
 * Строит план соединения для списка выбранных таблиц с умным ранжированием и обнаружением зависимостей.
 * @param {Array<object>} tables - список выбранных таблиц
 * @param {object} options - параметры генерации
 * @returns {object} { fromTable, joinPlan, aliasMap, explanations }
 */
export function buildJoinPlan(tables, options = {}) {
  const {
    catalogData,
    baseTableKey,
    defaultJoinType = "LEFT JOIN",
    userSelectedSources = null,
    userSelectedParents = null
  } = options;

  if (!tables || tables.length === 0) {
    return { fromTable: null, joinPlan: [], aliasMap: new Map(), explanations: [] };
  }

  const rawJoinType = (defaultJoinType || "LEFT JOIN").trim().toUpperCase();
  const effectiveJoinType = (rawJoinType === "INNER JOIN" || rawJoinType === "JOIN") ? "JOIN" : "LEFT JOIN";

  initJoinKnowledgeGraph(catalogData);

  // Определяем базовую таблицу (FROM)
  let fromTable = tables[0];
  if (baseTableKey) {
    const found = tables.find(t => getTableKey(t) === baseTableKey.toLowerCase());
    if (found) fromTable = found;
  }

  const remaining = tables.filter(t => t !== fromTable);
  const connected = [fromTable];
  const joinPlan = [];
  const explanations = [];
  const aliasMap = new Map();
  const existingAliases = new Set();

  // Назначаем алиас для базовой таблицы
  const fromAlias = generateTableAlias(fromTable.table, existingAliases);
  aliasMap.set(getTableKey(fromTable), fromAlias);

  const commonKeyStrategy = inferenceStrategies.find(s => s instanceof CommonKeyMatchStrategy);

  // Итеративно присоединяем таблицы, находя лучшие связи с уже подключенными таблицами
  while (remaining.length > 0) {
    let bestCandidateIndex = -1;
    let bestCandidateScore = -Infinity;
    let bestConnection = null;
    let bestAllSources = [];

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const candidateKey = getTableKey(candidate);
      const userSelectedChoice = userSelectedSources?.[candidateKey] || null;
      const userSelectedParentKey = userSelectedParents?.[candidateKey] ? userSelectedParents[candidateKey].toLowerCase() : null;

      // Если пользователь выбрал родителя, который ещё не подключён, ждём подключения родителя
      if (userSelectedParentKey) {
        const parentIsConnected = connected.some(t => getTableKey(t) === userSelectedParentKey);
        const parentIsInTables = tables.some(t => getTableKey(t) === userSelectedParentKey);
        if (parentIsInTables && !parentIsConnected) {
          continue;
        }
      }

      // Собираем все связи кандидата с любой из уже подключенных таблиц
      const candidateEdges = [];

      for (const target of connected) {
        const targetKey = getTableKey(target);
        // Если пользователь выбрал конкретного родителя для этой таблицы — рассматриваем только его
        if (userSelectedParentKey && targetKey !== userSelectedParentKey) {
          continue;
        }

        const directEdges = knowledgeGraph.getDirectEdges(target, candidate) || [];
        for (const edge of directEdges) {
          // Исключаем временные таблицы (tmp_*) и чисто технические условия (source_system_id и т.д.)
          if (isTemporaryTable(edge.sourceMart) ||
            isTemporaryTable(edge.originalLeftTable) ||
            isTemporaryTable(edge.originalRightTable) ||
            isPurelyTechnicalCondition(edge.condition)) {
            continue;
          }

          const cleanCond = extractCleanKeyCondition(
            edge.condition,
            edge.originalLeftAlias,
            edge.originalRightAlias,
            edge.originalLeftTable || target.table,
            edge.originalRightTable || candidate.table
          );

          if (cleanCond && cleanCond !== edge.condition) {
            // Вариант 1: Чистый ключ (без лишних предикатов, выбирается по умолчанию)
            candidateEdges.push({
              edge: {
                ...edge,
                condition: cleanCond,
                isCleanKey: true,
                variantSuffix: ":clean",
                originalCondition: edge.condition,
                note: `Чистый ключ: ${cleanCond} (из ${edge.sourceMart || 'витрины'})`
              },
              target
            });
            // Вариант 2: Полное исходное условие из витрины со всеми фильтрами
            candidateEdges.push({
              edge: {
                ...edge,
                isCleanKey: false,
                variantSuffix: ":full",
                note: `Исходное условие из ${edge.sourceMart || 'витрины'}`
              },
              target
            });
          } else {
            candidateEdges.push({ edge, target });
          }
        }

        if (commonKeyStrategy && !isTemporaryTable(target) && !isTemporaryTable(candidate)) {
          const keyMatch = commonKeyStrategy.findJoin(target, candidate, catalogData);
          if (keyMatch && !isPurelyTechnicalCondition(keyMatch.condition)) {
            candidateEdges.push({ edge: keyMatch, target });
          }
        }

        // Если пользователь выбрал этот таргет родителем, но связей в графе нет — синтезируем связь по ключам
        if (userSelectedParentKey && targetKey === userSelectedParentKey && candidateEdges.length === 0) {
          const targetCols = getTableColumns(target, catalogData);
          const candidateCols = getTableColumns(candidate, catalogData);
          const matchCol = targetCols.find(tc => {
            const low = tc.toLowerCase();
            return candidateCols.includes(tc) &&
              !TECHNICAL_COLUMN_NAMES.has(low) &&
              (low.endsWith("_id") || low.endsWith("_rk") || low.endsWith("_code"));
          });
          const cond = matchCol
            ? `${target.table}.${matchCol} = ${candidate.table}.${matchCol}`
            : `${target.table}.${target.table}_id = ${candidate.table}.${candidate.table}_id`;

          candidateEdges.push({
            edge: {
              condition: cond,
              strategy: "manual_parent",
              confidence: 0.6,
              sourceMart: null,
              note: `Пользовательская привязка к ${target.table}`
            },
            target
          });
        }
      }

      if (candidateEdges.length === 0) continue;

      // Считаем частоту паттернов условий для этой пары таблиц
      const patternFreqs = new Map();
      for (const item of candidateEdges) {
        const pat = normalizeConditionPattern(
          item.edge.condition,
          item.edge.originalLeftAlias,
          item.edge.originalRightAlias,
          item.edge.originalLeftTable || item.target.table,
          item.edge.originalRightTable || candidate.table
        );
        item.pattern = pat;
        patternFreqs.set(pat, (patternFreqs.get(pat) || 0) + 1);
      }

      // Оцениваем каждую связь
      for (let idx = 0; idx < candidateEdges.length; idx++) {
        const item = candidateEdges[idx];
        const freq = patternFreqs.get(item.pattern) || 1;
        const missing = findMissingTables(item.edge, item.target, candidate, tables, catalogData);
        let score = scoreEdge(item.edge, item.target, candidate, tables, freq, missing);

        if (item.edge.isCleanKey) {
          score += 25; // Приоритет чистому ключевому условию перед исходным с фильтрами
        }

        const baseId = item.edge.sourceMart || `heuristic_${item.edge.strategy}_${item.target.table}_${idx}`;
        const sourceId = item.edge.isCleanKey ? `${baseId}:clean` : baseId;
        item.id = sourceId;
        item.missingTables = missing;
        item.frequency = freq;

        // Если пользователь выбрал этого родителя
        if (userSelectedParentKey && getTableKey(item.target) === userSelectedParentKey) {
          score += 5000;
        }

        // Если пользователь явно выбрал этот источник в UI
        const isUserMatch = userSelectedChoice && (
          userSelectedChoice === sourceId ||
          (!item.edge.isCleanKey && userSelectedChoice === item.edge.sourceMart) ||
          (item.edge.isCleanKey && userSelectedChoice === `${item.edge.sourceMart}:clean`)
        );
        if (isUserMatch) {
          score += 10000;
          item.isUserSelected = true;
        }

        item.score = score;
      }

      // Сортируем связи кандидата по убыванию веса (самые чистые и частые первыми)
      candidateEdges.sort((a, b) => b.score - a.score);

      const topConnection = candidateEdges[0];
      if (topConnection.score > bestCandidateScore) {
        bestCandidateScore = topConnection.score;
        bestCandidateIndex = i;
        bestConnection = topConnection;
        bestAllSources = candidateEdges;
      }
    }

    if (bestCandidateIndex !== -1 && bestConnection) {
      const [tableToJoin] = remaining.splice(bestCandidateIndex, 1);
      const targetAlias = generateTableAlias(tableToJoin.table, existingAliases);
      aliasMap.set(getTableKey(tableToJoin), targetAlias);

      const parentAlias = aliasMap.get(getTableKey(bestConnection.target));

      // Адаптируем условие JOIN под актуальные алиасы запроса
      const adaptedCondition = adaptConditionAliases(
        bestConnection.edge,
        parentAlias,
        targetAlias,
        aliasMap
      );

      // Формируем чистый список доступных источников для UI
      const seenSources = new Set();
      const availableSources = [];

      for (const item of bestAllSources) {
        if (seenSources.has(item.id)) continue;
        seenSources.add(item.id);

        let label = "";
        if (item.edge.isCleanKey) {
          label = `${item.edge.sourceMart || item.edge.note} (чистый ключ)`;
        } else if (item.edge.variantSuffix === ":full") {
          label = `${item.edge.sourceMart || item.edge.note} (полное условие)`;
        } else if (item.edge.sourceMart) {
          label = item.edge.sourceMart;
        } else if (item.edge.note) {
          label = item.edge.note;
        } else {
          label = "Автоматический подбор по ключу";
        }

        let statusTag = "";
        if (item.edge.isCleanKey) {
          statusTag = `✓ чистый ключ`;
        } else if (item.missingTables.length > 0) {
          statusTag = `⚠️ требует ${item.missingTables.map(m => m.table).join(", ")}`;
        } else if (item.edge.variantSuffix === ":full") {
          statusTag = `исходное с фильтрами`;
        } else if (item.frequency > 1) {
          statusTag = `✓ чистое, ${item.frequency} витрин`;
        } else {
          statusTag = `✓ чистое`;
        }

        availableSources.push({
          id: item.id,
          sourceMart: item.edge.sourceMart || null,
          strategy: item.edge.strategy,
          targetTableKey: getTableKey(item.target),
          targetTableName: item.target.table,
          score: item.score,
          frequency: item.frequency,
          missingTables: item.missingTables,
          label: label,
          statusTag: statusTag,
          isClean: item.missingTables.length === 0,
          isDefault: availableSources.length === 0,
          isSelected: item.id === bestConnection.id,
          rawCondition: item.edge.condition
        });
      }

      joinPlan.push({
        table: tableToJoin,
        alias: targetAlias,
        joinedWith: bestConnection.target,
        joinedWithAlias: parentAlias,
        parentTableKey: getTableKey(bestConnection.target),
        joinType: effectiveJoinType,
        condition: adaptedCondition,
        sourceMart: bestConnection.edge.sourceMart || null,
        confidence: bestConnection.edge.confidence,
        note: bestConnection.edge.note || null,
        missingTables: bestConnection.missingTables,
        availableSources: availableSources
      });

      let expSource = bestConnection.edge.sourceMart
        ? `из скрипта ${bestConnection.edge.sourceMart}${bestConnection.edge.isCleanKey ? " (чистый ключ)" : ""}`
        : (bestConnection.edge.note || "автоматический подбор");
      if (bestConnection.missingTables && bestConnection.missingTables.length > 0) {
        expSource += ` (требует таблицы: ${bestConnection.missingTables.map(m => m.table).join(", ")})`;
      }

      explanations.push({
        left: bestConnection.target.table,
        right: tableToJoin.table,
        condition: adaptedCondition,
        source: expSource
      });

      connected.push(tableToJoin);
    } else {
      // Связи не найдены — выносим оставшуюся таблицу с TODO условием
      const tableToJoin = remaining.shift();
      const targetAlias = generateTableAlias(tableToJoin.table, existingAliases);
      aliasMap.set(getTableKey(tableToJoin), targetAlias);

      const defaultParent = connected[0];
      const defaultParentAlias = aliasMap.get(getTableKey(defaultParent));

      joinPlan.push({
        table: tableToJoin,
        alias: targetAlias,
        joinedWith: defaultParent,
        joinedWithAlias: defaultParentAlias,
        parentTableKey: getTableKey(defaultParent),
        joinType: effectiveJoinType,
        condition: `/* TODO: укажите условие соединения с ${defaultParentAlias} (${defaultParent.table}) */`,
        sourceMart: null,
        confidence: 0,
        note: "Прямая связь в существующих витринах не найдена",
        missingTables: [],
        availableSources: []
      });

      explanations.push({
        left: defaultParent.table,
        right: tableToJoin.table,
        condition: "/* TODO */",
        source: "связь не найдена, требуется ручная проверка ключа"
      });

      connected.push(tableToJoin);
    }
  }

  return {
    fromTable,
    fromAlias,
    joinPlan,
    aliasMap,
    explanations
  };
}

/**
 * Преобразует плоский joinPlan в древовидную иерархическую структуру (Join Tree).
 * @param {object} fromTable - базовая таблица (FROM)
 * @param {Array<object>} joinPlan - план соединений из buildJoinPlan
 * @param {Map<string, string>} [aliasMap] - маппинг tableKey -> alias
 * @returns {{ root: object, nodesByKey: Map<string, object>, flatTreeList: Array<object> }}
 */
export function buildHierarchyTree(fromTable, joinPlan, aliasMap = new Map()) {
  if (!fromTable) {
    return { root: null, nodesByKey: new Map(), flatTreeList: [] };
  }

  const nodesByKey = new Map();
  const rootKey = getTableKey(fromTable);
  const rootNode = {
    key: rootKey,
    table: fromTable,
    alias: aliasMap.get(rootKey) || generateTableAlias(fromTable.table),
    isBase: true,
    parentKey: null,
    joinInfo: null,
    depth: 0,
    children: []
  };
  nodesByKey.set(rootKey, rootNode);

  // Создаем узлы для всех таблиц в плане
  for (const item of (joinPlan || [])) {
    const key = getTableKey(item.table);
    const pKey = item.parentTableKey || (item.joinedWith ? getTableKey(item.joinedWith) : rootKey);
    const node = {
      key: key,
      table: item.table,
      alias: item.alias,
      isBase: false,
      parentKey: pKey,
      joinInfo: item,
      depth: 0,
      children: []
    };
    nodesByKey.set(key, node);
  }

  // Связываем родителей и детей
  for (const [key, node] of nodesByKey.entries()) {
    if (node.isBase) continue;
    let parent = nodesByKey.get(node.parentKey);
    if (!parent) {
      // Fallback на корень если родитель не найден
      parent = rootNode;
      node.parentKey = rootKey;
    }
    parent.children.push(node);
  }

  // Вычисляем depth и строим плоский обход в глубину (DFS pre-order)
  const flatTreeList = [];
  function traverse(node, depth, isLastChild = true, parentPrefix = "") {
    node.depth = depth;
    node.isLast = isLastChild;
    node.prefix = parentPrefix + (node.isBase ? "" : (isLastChild ? "└── " : "├── "));
    flatTreeList.push(node);

    const childCount = node.children.length;
    for (let i = 0; i < childCount; i++) {
      const child = node.children[i];
      const isLast = (i === childCount - 1);
      const nextPrefix = node.isBase ? "" : (parentPrefix + (isLastChild ? "    " : "│   "));
      traverse(child, depth + 1, isLast, nextPrefix);
    }
  }

  traverse(rootNode, 0, true, "");

  return { root: rootNode, nodesByKey, flatTreeList };
}

/**
 * Преобразует ссылку на таблицу с учётом целевой БД запроса (foreign tables ext_*).
 * - Если БД таблицы совпадает с targetDb: targetDb.schema.table
 * - Если БД таблицы отличается: targetDb.ext_<schema>.table для работы кросс-базового запроса
 * @param {{ db: string, schema: string, table: string }} tableObj 
 * @param {string} targetDb 
 * @returns {string}
 */
export function formatTableReferenceForTarget(tableObj, targetDb) {
  if (!tableObj || !tableObj.table) return "";
  const tDb = (tableObj.db || "").toLowerCase();
  const tSchema = (tableObj.schema || "").toLowerCase();
  const tName = tableObj.table;

  if (!targetDb) {
    return `${tDb}.${tSchema}.${tName}`;
  }

  const tgtDb = targetDb.toLowerCase();

  // Если БД таблицы совпадает с целевой БД:
  if (tDb === tgtDb) {
    return `${tgtDb}.${tSchema}.${tName}`;
  }

  // Кросс-базовый запрос через foreign tables (ext_*)
  if (tDb === "ods" && tSchema === "core") {
    return `${tgtDb}.ext_ods.${tName}`;
  }
  if (tDb === "dds" && tSchema === "core") {
    return `${tgtDb}.ext_dds.${tName}`;
  }
  if (tDb === "dds" && tSchema === "calc") {
    return `${tgtDb}.ext_calc.${tName}`;
  }

  // Динамический fallback для прочих внешних схем
  return `${tgtDb}.ext_${tSchema}.${tName}`;
}

/**
 * Автоматически определяет целевую базу данных запроса в зависимости от состава таблиц.
 * - Если все таблицы из одной БД — запросу не требуются внешние таблицы (все локальные).
 * - Если таблицы из разных БД:
 *   - При наличии таблиц из слоя dm: целевая БД dm (dds и ods переходят в ext_*).
 *   - При наличии dds и ods (без dm): целевая БД dds (ods переходит в ext_ods).
 * @param {Array<object>} tables 
 * @param {string} [baseTableKey] 
 * @returns {string} e.g. "dm", "dds", "ods"
 */
export function determineTargetDb(tables, baseTableKey = null) {
  if (!tables || tables.length === 0) return "dm";

  const dbs = new Set(tables.map(t => (t.db || "").toLowerCase()).filter(Boolean));

  // Если все таблицы из одной БД — используем эту БД напрямую
  if (dbs.size === 1) {
    return Array.from(dbs)[0];
  }

  // Если таблицы из разных БД:
  // 1. Если участвует слой dm — целевая БД dm (поддерживает ext_dds, ext_calc, ext_ods)
  if (dbs.has("dm")) {
    return "dm";
  }

  // 2. Если участвуют dds и ods (без dm) — целевая БД dds (поддерживает ext_ods)
  if (dbs.has("dds") && dbs.has("ods")) {
    return "dds";
  }

  // В остальных случаях ориентируемся на базовую таблицу FROM
  if (baseTableKey) {
    const baseTable = tables.find(t => getTableKey(t) === baseTableKey.toLowerCase());
    if (baseTable && baseTable.db) return baseTable.db.toLowerCase();
  }

  return tables[0]?.db?.toLowerCase() || "dm";
}

/**
 * Проверяет, содержит ли таблица колонки dwh_start_date и dwh_end_date.
 * @param {object} tableObj 
 * @param {object} catalogData 
 * @returns {boolean}
 */
export function hasHistoricalDates(tableObj, catalogData) {
  if (!tableObj || !catalogData) return false;
  const dbData = catalogData[tableObj.db] || catalogData[tableObj.db?.toLowerCase()] || catalogData[tableObj.db?.toUpperCase()];
  if (!dbData) return false;
  const schemaData = dbData[tableObj.schema] || dbData[tableObj.schema?.toLowerCase()] || dbData[tableObj.schema?.toUpperCase()];
  if (!schemaData) return false;
  const tblData = schemaData[tableObj.table] || schemaData[tableObj.table?.toLowerCase()] || schemaData[tableObj.table?.toUpperCase()];
  if (!tblData || !Array.isArray(tblData.columns)) return false;

  const colNames = new Set(tblData.columns.map(c => (c.name || "").toLowerCase()));
  return colNames.has("dwh_start_date") && colNames.has("dwh_end_date");
}

/**
 * Проверяет, можно ли применить режим Timeline Slicing для выбранного набора таблиц.
 * Требуется: не менее 2 таблиц и у каждой есть dwh_start_date и dwh_end_date.
 * @param {Array<object>} selectedTables 
 * @param {object} catalogData 
 * @returns {boolean}
 */
export function canApplyTimelineSlicing(selectedTables, catalogData) {
  if (!selectedTables || selectedTables.length < 2 || !catalogData) {
    return false;
  }
  return selectedTables.every(t => hasHistoricalDates(t, catalogData));
}

/**
 * Возвращает объекты метаданных колонок таблицы из catalogData.
 */
export function getTableColumnObjects(tableObj, catalogData) {
  if (!tableObj || !catalogData) return [];
  const dbData = catalogData[tableObj.db] || catalogData[tableObj.db?.toLowerCase()] || catalogData[tableObj.db?.toUpperCase()];
  if (!dbData) return [];
  const schemaData = dbData[tableObj.schema] || dbData[tableObj.schema?.toLowerCase()] || dbData[tableObj.schema?.toUpperCase()];
  if (!schemaData) return [];
  const tblData = schemaData[tableObj.table] || schemaData[tableObj.table?.toLowerCase()] || schemaData[tableObj.table?.toUpperCase()];
  if (!tblData || !Array.isArray(tblData.columns)) return [];
  return tblData.columns;
}

function getTableColumns(tableObj, catalogData) {
  return getTableColumnObjects(tableObj, catalogData).map(c => c.name);
}

/**
 * Извлекает имена ключевых колонок базовой таблицы (FROM), по которым выполняется нарезка Timeline Slicing.
 */
export function extractTimelineMasterKeyCols(plan, catalogData) {
  if (!plan || !plan.fromTable) return ["id"];
  const { fromTable, fromAlias, joinPlan = [] } = plan;

  const eqRegex = /\b([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*=\s*([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\b/g;
  const equalities = [];
  for (const j of joinPlan) {
    let m;
    const cond = j.condition || "";
    while ((m = eqRegex.exec(cond)) !== null) {
      equalities.push({
        leftAlias: m[1].toLowerCase(),
        leftCol: m[2].toLowerCase(),
        rightAlias: m[3].toLowerCase(),
        rightCol: m[4].toLowerCase()
      });
    }
  }

  const fromKeyCols = [];
  for (const eq of equalities) {
    if (eq.leftAlias === fromAlias.toLowerCase() && !fromKeyCols.includes(eq.leftCol)) {
      fromKeyCols.push(eq.leftCol);
    }
    if (eq.rightAlias === fromAlias.toLowerCase() && !fromKeyCols.includes(eq.rightCol)) {
      fromKeyCols.push(eq.rightCol);
    }
  }

  // Fallback: если ключ не распознан из условий равенства, берем первый id / *_id столбец
  if (fromKeyCols.length === 0) {
    const fromCols = getTableColumns(fromTable, catalogData);
    const idCol = fromCols.find(c => c.toLowerCase().endsWith("_id") && !TECHNICAL_COLUMN_NAMES.has(c.toLowerCase())) || fromCols[0] || "id";
    fromKeyCols.push(idCol);
  }

  return fromKeyCols;
}

/**
 * Вычисляет активные таблицы для Timeline Slicing в режиме выбора конкретных полей:
 * оставляет таблицы с выбранными полями, INNER JOIN фильтры, а также предков-мосты в Join Tree
 * и зависимости из условий JOIN.
 */
export function resolveTimelineActiveTableKeys(plan, timelineColumns, catalogData) {
  if (!plan || !plan.fromTable) return new Set();
  const { fromTable, fromAlias, joinPlan = [], aliasMap = {} } = plan;
  const fromKey = getTableKey(fromTable);
  const keyColSet = new Set(extractTimelineMasterKeyCols(plan, catalogData).map(k => k.toLowerCase()));

  const selectedColsByTable = new Map();
  if (timelineColumns && typeof timelineColumns === "object") {
    for (const [k, cols] of Object.entries(timelineColumns)) {
      if (Array.isArray(cols)) {
        const filtered = cols.filter(c => {
          const low = String(c).toLowerCase();
          return !TECHNICAL_COLUMN_NAMES.has(low) && !keyColSet.has(low);
        });
        selectedColsByTable.set(k.toLowerCase(), filtered);
      }
    }
  }

  const joinByKey = new Map();
  const aliasToKey = new Map();
  aliasToKey.set(fromAlias.toLowerCase(), fromKey);
  for (const [k, a] of Object.entries(aliasMap)) {
    if (a) aliasToKey.set(String(a).toLowerCase(), k.toLowerCase());
  }

  const neededKeys = new Set([fromKey]);
  const queue = [];

  for (const j of joinPlan) {
    const jKey = getTableKey(j.table);
    joinByKey.set(jKey, j);
    if (j.alias) aliasToKey.set(j.alias.toLowerCase(), jKey);

    const hasPickedCols = (selectedColsByTable.get(jKey) || []).length > 0;
    const isInnerJoin = (j.joinType || "").toUpperCase() === "JOIN" || (j.joinType || "").toUpperCase() === "INNER JOIN";
    if (hasPickedCols || isInnerJoin) {
      neededKeys.add(jKey);
      queue.push(jKey);
    }
  }

  while (queue.length > 0) {
    const curKey = queue.shift();
    const cur = joinByKey.get(curKey);
    if (!cur) continue;

    if (cur.parentTableKey && !neededKeys.has(cur.parentTableKey)) {
      neededKeys.add(cur.parentTableKey);
      queue.push(cur.parentTableKey);
    }

    // Проверяем упоминания алиасов других таблиц в условии ON
    const refRegex = /\b([a-zA-Z0-9_]+)\.[a-zA-Z0-9_]+\b/g;
    let m;
    while ((m = refRegex.exec(cur.condition || "")) !== null) {
      const refKey = aliasToKey.get(m[1].toLowerCase());
      if (refKey && !neededKeys.has(refKey)) {
        neededKeys.add(refKey);
        queue.push(refKey);
      }
    }
  }

  return neededKeys;
}

/**
 * Нормализует пользовательское условие фильтрации таблицы (убирает ведущий WHERE и хвостовую ;).
 */
export function normalizeTableFilterCondition(rawFilter) {
  if (typeof rawFilter !== "string") return "";
  const trimmed = rawFilter.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^WHERE\b\s*/i, "").replace(/;+\s*$/, "").trim();
}

/**
 * Формирует предфильтрующие CTE (filtered_<alias>) для таблиц с пользовательскими WHERE-условиями.
 */
function buildTableFilterContext(tableEntries, userTableFilters, effectiveTargetDb) {
  const filterMap = new Map();
  const cteBlocks = [];

  if (!userTableFilters || typeof userTableFilters !== "object") {
    return {
      filterMap,
      cteBlocks,
      getSourceRef: (tableObj) => formatTableReferenceForTarget(tableObj, effectiveTargetDb)
    };
  }

  for (const entry of tableEntries) {
    if (!entry || !entry.table) continue;
    const tKey = getTableKey(entry.table);
    if (filterMap.has(tKey)) continue;

    const cond = normalizeTableFilterCondition(userTableFilters[tKey] || "");
    if (!cond) continue;

    const alias = entry.alias || "t";
    const cteName = `filtered_${alias}`;
    const baseRef = formatTableReferenceForTarget(entry.table, effectiveTargetDb);
    const sqlLines = [
      `${cteName} AS (`,
      `    SELECT *`,
      `    FROM ${baseRef} ${alias}`,
      `    WHERE ${cond.includes("\n") ? cond.split(/\r?\n/).join("\n      ") : cond}`,
      `)`
    ];

    filterMap.set(tKey, { cteName, cond, baseRef, alias, table: entry.table });
    cteBlocks.push(sqlLines.join("\n"));
  }

  return {
    filterMap,
    cteBlocks,
    getSourceRef: (tableObj) => {
      const f = filterMap.get(getTableKey(tableObj));
      return f ? f.cteName : formatTableReferenceForTarget(tableObj, effectiveTargetDb);
    }
  };
}

/**
 * Генерирует SQL-шаблон с нарезкой временных интервалов (Timeline Slicing) для SCD Type 2 таблиц.
 */
function generateTimelineSlicingTemplate(tables, plan, effectiveTargetDb, catalogData, timelineColumns = null, userTableFilters = null) {
  const { fromTable, fromAlias, joinPlan, explanations } = plan;
  const isCustomAttributeMode = timelineColumns !== null && typeof timelineColumns === "object";

  // Извлекаем парные равенства из условий JOIN
  const eqRegex = /\b([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*=\s*([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\b/g;
  const equalities = [];
  for (const j of joinPlan) {
    let m;
    const cond = j.condition || "";
    while ((m = eqRegex.exec(cond)) !== null) {
      equalities.push({
        leftAlias: m[1].toLowerCase(),
        leftCol: m[2].toLowerCase(),
        rightAlias: m[3].toLowerCase(),
        rightCol: m[4].toLowerCase()
      });
    }
  }

  const fromKeyCols = extractTimelineMasterKeyCols(plan, catalogData);
  const keyColSet = new Set(fromKeyCols.map(k => k.toLowerCase()));

  // В режиме выбора конкретных полей определяем только активные таблицы (с полями, INNER JOIN и мосты)
  let effectiveJoinPlan = joinPlan;
  let skippedJoinTables = [];
  let selectedColsByTable = null;

  if (isCustomAttributeMode) {
    selectedColsByTable = new Map();
    for (const [k, cols] of Object.entries(timelineColumns)) {
      if (Array.isArray(cols)) {
        selectedColsByTable.set(k.toLowerCase(), cols.map(c => String(c)));
      }
    }
    const neededKeys = resolveTimelineActiveTableKeys(plan, timelineColumns, catalogData);
    effectiveJoinPlan = joinPlan.filter(j => neededKeys.has(getTableKey(j.table)));
    skippedJoinTables = joinPlan.filter(j => !neededKeys.has(getTableKey(j.table)));
  }

  // Строим контекст предфильтрующих CTE (filtered_<alias>) для активных таблиц
  const { filterMap, cteBlocks: filterCteBlocks, getSourceRef } = buildTableFilterContext(
    [{ table: fromTable, alias: fromAlias }, ...effectiveJoinPlan.map(j => ({ table: j.table, alias: j.alias }))],
    userTableFilters,
    effectiveTargetDb
  );
  const hasFromFilter = filterMap.has(getTableKey(fromTable));
  const fromJoinKw = hasFromFilter ? "JOIN" : "LEFT JOIN";

  // Хелпер прямого сопоставления колонок ключа для присоединенной таблицы
  const getDirectKeySelect = (targetAlias, targetTable) => {
    const targetCols = getTableColumns(targetTable, catalogData).map(c => c.toLowerCase());
    const matchedParts = [];

    for (const kCol of fromKeyCols) {
      let found = null;
      // 1. Ищем прямое равенство в условиях JOIN
      for (const eq of equalities) {
        if (eq.leftAlias === targetAlias.toLowerCase() && eq.rightAlias === fromAlias.toLowerCase() && eq.rightCol === kCol) {
          found = eq.leftCol === kCol ? eq.leftCol : `${eq.leftCol} AS ${kCol}`;
          break;
        }
        if (eq.rightAlias === targetAlias.toLowerCase() && eq.leftAlias === fromAlias.toLowerCase() && eq.leftCol === kCol) {
          found = eq.rightCol === kCol ? eq.rightCol : `${eq.rightCol} AS ${kCol}`;
          break;
        }
      }
      // 2. Проверяем наличие колонки с таким же именем в целевой таблице
      if (!found && targetCols.includes(kCol.toLowerCase())) {
        found = kCol;
      }
      if (!found) {
        return null; // не все ключевые колонки присутствуют напрямую
      }
      matchedParts.push(found);
    }

    return matchedParts.join(", ");
  };

  const lines = [];

  // 0. Предфильтрующие CTE (если пользователь задал WHERE-фильтры на таблицы)
  if (filterCteBlocks.length > 0) {
    lines.push("-- Предварительная фильтрация таблиц по заданным условиям WHERE");
    lines.push("WITH " + filterCteBlocks.join(",\n\n") + ",");
    lines.push("");
    lines.push("timeline_events AS (");
  } else {
    // 1. CTE timeline_events: собираем все точки изменения дат (dwh_start_date и dwh_end_date)
    lines.push("WITH timeline_events AS (");
  }
  const eventQueries = [];

  const fromFull = getSourceRef(fromTable);
  const fromKeySelect = fromKeyCols.join(", ");
  eventQueries.push(`    SELECT ${fromKeySelect}, dwh_start_date AS change_dt FROM ${fromFull}`);
  eventQueries.push(`    UNION`);
  eventQueries.push(`    SELECT ${fromKeySelect}, dwh_end_date   AS change_dt FROM ${fromFull}`);

  // Карта элементов плана для поиска цепочки предков
  const planByKey = new Map();
  planByKey.set(getTableKey(fromTable), { table: fromTable, alias: fromAlias, isFrom: true });
  for (const item of joinPlan) {
    planByKey.set(getTableKey(item.table), item);
  }

  for (const j of effectiveJoinPlan) {
    const jFull = getSourceRef(j.table);
    const directKeySelect = getDirectKeySelect(j.alias, j.table);

    if (directKeySelect) {
      eventQueries.push(`    UNION`);
      eventQueries.push(`    SELECT ${directKeySelect}, dwh_start_date AS change_dt FROM ${jFull}`);
      eventQueries.push(`    UNION`);
      eventQueries.push(`    SELECT ${directKeySelect}, dwh_end_date   AS change_dt FROM ${jFull}`);
    } else {
      // Таблица не содержит напрямую мастер-ключ.
      // Поднимаемся по дереву Join Tree до ближайшего предка с ключом.
      let curr = j;
      const joinClauses = [];
      let resolvedAncestor = null;

      while (curr && !curr.isFrom) {
        const parentKey = curr.parentTableKey;
        const parentNode = planByKey.get(parentKey);
        if (!parentNode) break;

        const parentFull = getSourceRef(parentNode.table);
        joinClauses.push(`    JOIN ${parentFull} ${parentNode.alias}\n        ON ${curr.condition}`);

        const parentDirectKey = getDirectKeySelect(parentNode.alias, parentNode.table);
        if (parentDirectKey || parentNode.isFrom) {
          resolvedAncestor = parentNode;
          break;
        }
        curr = parentNode;
      }

      if (resolvedAncestor) {
        const ancestorKeySelect = fromKeyCols.map(k => `${resolvedAncestor.alias}.${k}`).join(", ");
        const joinSql = joinClauses.join("\n");
        eventQueries.push(`    UNION`);
        eventQueries.push(`    SELECT ${ancestorKeySelect}, ${j.alias}.dwh_start_date AS change_dt\n    FROM ${jFull} ${j.alias}\n${joinSql}`);
        eventQueries.push(`    UNION`);
        eventQueries.push(`    SELECT ${ancestorKeySelect}, ${j.alias}.dwh_end_date   AS change_dt\n    FROM ${jFull} ${j.alias}\n${joinSql}`);
      } else {
        const fallbackKey = fromKeyCols.map(k => `NULL AS ${k}`).join(", ");
        eventQueries.push(`    UNION`);
        eventQueries.push(`    SELECT ${fallbackKey}, dwh_start_date AS change_dt FROM ${jFull}`);
        eventQueries.push(`    UNION`);
        eventQueries.push(`    SELECT ${fallbackKey}, dwh_end_date   AS change_dt FROM ${jFull}`);
      }
    }
  }

  lines.push(eventQueries.join("\n"));
  lines.push("),");
  lines.push("");

  // 2. CTE timeline_intervals: нарезка элементарных интервалов через LEAD
  const partitionCols = fromKeyCols.join(", ");
  lines.push("timeline_intervals AS (");
  lines.push("    SELECT");
  lines.push(`        ${partitionCols},`);
  lines.push("        change_dt AS valid_from,");
  lines.push(`        LEAD(change_dt) OVER (PARTITION BY ${partitionCols} ORDER BY change_dt) AS valid_to`);
  lines.push("    FROM timeline_events");
  lines.push("),");
  lines.push("");

  // 3. CTE clean_intervals: фильтрация завершенных интервалов
  lines.push("clean_intervals AS (");
  lines.push(`    SELECT ${partitionCols}, valid_from, valid_to`);
  lines.push("    FROM timeline_intervals");
  lines.push("    WHERE valid_to IS NOT NULL");
  lines.push("      AND valid_from < valid_to");

  const activeAliases = [fromAlias, ...effectiveJoinPlan.map(j => j.alias)];
  const sourceSysExpr = activeAliases.length > 1
    ? `COALESCE(${activeAliases.map(a => `${a}.source_system_id`).join(", ")})`
    : `${fromAlias}.source_system_id`;
  const isDeletedExpr = activeAliases.map(a => `COALESCE(${a}.is_deleted, false)`).join(" OR ");
  const fromIntervalOn = fromKeyCols.map(k => `${fromAlias}.${k} = i.${k}`).join(" AND ");
  const ghostFilter = activeAliases.map(a => `${a}.dwh_start_date IS NOT NULL`).join("\n   OR ");

  if (isCustomAttributeMode) {
    // === Ветка атрибутивного режима Timeline Slicing (выбор конкретных полей + Gaps & Islands) ===
    lines.push("),");
    lines.push("");

    // Разрешаем список выбранных колонок с защитой от дубликатов и конфликтов имен
    const seenOutNames = new Set(fromKeyCols.map(k => k.toLowerCase()));
    [
      "source_system_id", "is_active", "is_deleted", "dwh_start_date", "dwh_end_date", "etl_process_id",
      "_tl_valid_from", "_tl_valid_to", "_tl_source_system_id", "_tl_is_deleted", "_tl_is_new_interval", "_tl_island_id"
    ].forEach(c => seenOutNames.add(c.toLowerCase()));

    const allocateOutCol = (alias, colName) => {
      const low = colName.toLowerCase();
      if (!seenOutNames.has(low)) {
        seenOutNames.add(low);
        return { outName: colName, selectExpr: `${alias}.${colName}` };
      }
      // При явном выборе одноименных полей из разных таблиц — присваиваем безопасный алиас alias_col
      let candidate = `${alias}_${colName}`;
      let suffix = 2;
      while (seenOutNames.has(candidate.toLowerCase())) {
        candidate = `${alias}_${colName}_${suffix++}`;
      }
      seenOutNames.add(candidate.toLowerCase());
      return { outName: candidate, selectExpr: `${alias}.${colName} AS ${candidate}` };
    };

    const resolveSelectedCols = (tableObj, alias) => {
      const tKey = getTableKey(tableObj);
      const requested = selectedColsByTable.get(tKey) || [];
      if (requested.length === 0) return [];
      const catalogCols = getTableColumns(tableObj, catalogData);
      const catalogLowerMap = new Map(catalogCols.map(c => [c.toLowerCase(), c]));
      const seenReq = new Set();
      const result = [];
      for (const rawCol of requested) {
        const low = String(rawCol).toLowerCase();
        if (seenReq.has(low)) continue;
        seenReq.add(low);
        if (TECHNICAL_COLUMN_NAMES.has(low) || keyColSet.has(low)) continue;
        const canonical = catalogCols.length > 0 ? catalogLowerMap.get(low) : String(rawCol);
        if (canonical) {
          result.push(allocateOutCol(alias, canonical));
        }
      }
      return result;
    };

    const fromKey = getTableKey(fromTable);
    const resolvedColsByKey = new Map();
    resolvedColsByKey.set(fromKey, resolveSelectedCols(fromTable, fromAlias));
    for (const j of effectiveJoinPlan) {
      resolvedColsByKey.set(getTableKey(j.table), resolveSelectedCols(j.table, j.alias));
    }

    const trackedCols = [
      ...(resolvedColsByKey.get(fromKey) || []),
      ...effectiveJoinPlan.flatMap(j => resolvedColsByKey.get(getTableKey(j.table)) || [])
    ];
    const trackedOutNames = trackedCols.map(c => c.outName);
    const statePartitionCols = [...fromKeyCols, ...trackedOutNames, "_tl_is_deleted"];

    // Группировка цепочек «таблица-мост (0 колонок, LEFT JOIN) -> потомок (LEFT JOIN)» в скобочный LEFT JOIN (... JOIN ...),
    // чтобы неиспользованные группы в таблице-мосте (например, другие группы свойств без подходящего дочернего значения) не плодили дубли [NULL].
    const childrenByParent = new Map();
    for (const j of effectiveJoinPlan) {
      const parentKey = (j.parentTableKey || "").toLowerCase();
      if (!parentKey) continue;
      if (!childrenByParent.has(parentKey)) childrenByParent.set(parentKey, []);
      childrenByParent.get(parentKey).push(j);
    }

    const extractConditionAliases = (condStr) => {
      const cleaned = String(condStr || "").replace(/'(?:''|[^'])*'/g, " ");
      const aliases = new Set();
      const aliasRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\.[a-zA-Z_][a-zA-Z0-9_]*/g;
      let match;
      while ((match = aliasRe.exec(cleaned)) !== null) {
        aliases.add(match[1].toLowerCase());
      }
      return aliases;
    };

    const isLeftJoinNode = (jNode) => ((jNode.joinType || "LEFT JOIN").trim().toUpperCase() === "LEFT JOIN");

    // 4. CTE raw_attribute_slices: сбор только выбранных полей на элементарных интервалах
    lines.push("-- Отбор только выбранных полей на каждом элементарном интервале");
    lines.push("raw_attribute_slices AS (");
    lines.push("    SELECT");
    fromKeyCols.forEach(k => lines.push(`        i.${k},`));
    trackedCols.forEach(c => lines.push(`        ${c.selectExpr},`));
    lines.push(`        ${sourceSysExpr} AS _tl_source_system_id,`);
    lines.push(`        (${isDeletedExpr}) AS _tl_is_deleted,`);
    lines.push("        i.valid_from AS _tl_valid_from,");
    lines.push("        i.valid_to   AS _tl_valid_to");
    lines.push("    FROM clean_intervals i");
    lines.push(`    ${fromJoinKw} ${fromFull} ${fromAlias}`);
    lines.push(`        ON ${fromIntervalOn}`);
    lines.push(`       AND i.valid_from >= ${fromAlias}.dwh_start_date`);
    lines.push(`       AND i.valid_from <  ${fromAlias}.dwh_end_date`);

    const consumedKeys = new Set();
    for (const j of effectiveJoinPlan) {
      const jKey = getTableKey(j.table);
      if (consumedKeys.has(jKey)) continue;

      const chain = [j];
      const chainAliases = new Set([j.alias.toLowerCase()]);
      let cur = j;

      while (true) {
        const curKey = getTableKey(cur.table);
        const curCols = resolvedColsByKey.get(curKey) || [];
        if (!isLeftJoinNode(cur) || curCols.length > 0) break;

        const children = childrenByParent.get(curKey) || [];
        if (children.length !== 1) break;

        const next = children[0];
        const nextKey = getTableKey(next.table);
        if (consumedKeys.has(nextKey) || !isLeftJoinNode(next)) break;

        const nextAlias = next.alias.toLowerCase();
        const candidateAliases = new Set(chainAliases);
        candidateAliases.add(nextAlias);

        const condAliases = extractConditionAliases(next.condition);
        if (condAliases.size === 0 || [...condAliases].some(a => !candidateAliases.has(a))) break;

        chain.push(next);
        chainAliases.add(nextAlias);
        consumedKeys.add(nextKey);
        cur = next;
      }

      if (chain.length > 1) {
        const first = chain[0];
        lines.push("    LEFT JOIN (");
        lines.push(`        ${getSourceRef(first.table)} ${first.alias}`);
        for (let idx = 1; idx < chain.length; idx++) {
          const step = chain[idx];
          lines.push(`        JOIN ${getSourceRef(step.table)} ${step.alias}`);
          lines.push(`            ON ${step.condition}`);
        }
        lines.push(`    ) ON ${first.condition}`);
        for (const node of chain) {
          lines.push(`     AND i.valid_from >= ${node.alias}.dwh_start_date`);
          lines.push(`     AND i.valid_from <  ${node.alias}.dwh_end_date`);
        }
      } else {
        const jFull = getSourceRef(j.table);
        const jt = j.joinType === "INNER JOIN" ? "JOIN" : j.joinType;
        lines.push(`    ${jt} ${jFull} ${j.alias}`);
        lines.push(`        ON ${j.condition}`);
        lines.push(`       AND i.valid_from >= ${j.alias}.dwh_start_date`);
        lines.push(`       AND i.valid_from <  ${j.alias}.dwh_end_date`);
      }
    }

    const ghostIndented = activeAliases.map(a => `${a}.dwh_start_date IS NOT NULL`).join("\n       OR ");
    lines.push(`    WHERE (${ghostIndented})`);
    lines.push("),");
    lines.push("");

    // 5. CTE dedup_slices: дедупликация одинаковых состояний внутри одного элементарного интервала
    lines.push("-- Дедупликация одинаковых комбинаций полей внутри одного интервала");
    lines.push("dedup_slices AS (");
    lines.push("    SELECT");
    fromKeyCols.forEach(k => lines.push(`        ${k},`));
    trackedOutNames.forEach(c => lines.push(`        ${c},`));
    lines.push("        (ARRAY_AGG(_tl_source_system_id) FILTER (WHERE _tl_source_system_id IS NOT NULL))[1] AS _tl_source_system_id,");
    lines.push("        _tl_is_deleted,");
    lines.push("        _tl_valid_from,");
    lines.push("        _tl_valid_to");
    lines.push("    FROM raw_attribute_slices");
    lines.push("    GROUP BY");
    const dedupGroupCols = [...fromKeyCols, ...trackedOutNames, "_tl_is_deleted", "_tl_valid_from", "_tl_valid_to"];
    lines.push(dedupGroupCols.map(c => `        ${c}`).join(",\n"));
    lines.push("),");
    lines.push("");

    // 6. CTE coalesce_flags & coalesce_islands: склейка смежных интервалов (Gaps & Islands)
    lines.push("-- Поиск границ изменения выбранных полей и разрывов шкалы (Gaps & Islands)");
    lines.push("coalesce_flags AS (");
    lines.push("    SELECT");
    lines.push("        *,");
    lines.push("        CASE");
    lines.push("            WHEN LAG(_tl_valid_to) OVER (");
    lines.push(`                PARTITION BY ${statePartitionCols.join(", ")}`);
    lines.push("                ORDER BY _tl_valid_from, _tl_valid_to");
    lines.push("            ) IS DISTINCT FROM _tl_valid_from THEN 1");
    lines.push("            ELSE 0");
    lines.push("        END AS _tl_is_new_interval");
    lines.push("    FROM dedup_slices");
    lines.push("),");
    lines.push("");

    lines.push("coalesce_islands AS (");
    lines.push("    SELECT");
    lines.push("        *,");
    lines.push("        SUM(_tl_is_new_interval) OVER (");
    lines.push(`            PARTITION BY ${statePartitionCols.join(", ")}`);
    lines.push("            ORDER BY _tl_valid_from, _tl_valid_to");
    lines.push("        ) AS _tl_island_id");
    lines.push("    FROM coalesce_flags");
    lines.push(")");
    lines.push("");

    // 7. Финальный SELECT со схлопнутыми интервалами
    lines.push("SELECT");
    const outSelectParts = [];
    outSelectParts.push("    -- Мастер-ключ сущности:");
    fromKeyCols.forEach(k => outSelectParts.push(`    ${k},`));
    outSelectParts.push("");
    if (trackedOutNames.length > 0) {
      outSelectParts.push("    -- Отслеживаемые поля:");
      trackedOutNames.forEach(c => outSelectParts.push(`    ${c},`));
      outSelectParts.push("");
    }
    outSelectParts.push("    -- Технические поля результирующего измерения (SCD Type 2):");
    outSelectParts.push("    (ARRAY_AGG(_tl_source_system_id ORDER BY _tl_valid_from) FILTER (WHERE _tl_source_system_id IS NOT NULL))[1] AS source_system_id,");
    outSelectParts.push("    (MAX(_tl_valid_to) >= '9999-12-31 23:59:59.999'::timestamp) AS is_active,");
    outSelectParts.push("    _tl_is_deleted AS is_deleted,");
    outSelectParts.push("    MIN(_tl_valid_from) AS dwh_start_date, -- Дата начала действия записи");
    outSelectParts.push("    MAX(_tl_valid_to)   AS dwh_end_date,   -- Дата окончания действия записи");
    outSelectParts.push("    uuid_generate_v5(uuid_nil(), 1::text) AS etl_process_id");

    lines.push(outSelectParts.join("\n"));
    lines.push("FROM coalesce_islands");
    lines.push("GROUP BY");
    const finalGroupCols = [...fromKeyCols, ...trackedOutNames, "_tl_is_deleted", "_tl_island_id"];
    lines.push(finalGroupCols.map(c => `    ${c}`).join(",\n"));
    lines.push(";");

    lines.push("");
    lines.push("/* ----------------------------------------------------------------------------");
    lines.push("Режим: Timeline Slicing (нарезка изменений выбранных полей, Gaps & Islands)");
    if (trackedOutNames.length > 0) {
      lines.push(`Отслеживаемые поля (${trackedOutNames.length}): ${trackedOutNames.join(", ")}`);
    }
    if (skippedJoinTables.length > 0) {
      lines.push(`Неиспользуемые таблицы (пропущены, т.к. не выбраны поля и нет дочерних зависимостей): ${skippedJoinTables.map(s => `${s.table.table} (${s.alias})`).join(", ")}`);
    }
    if (filterMap.size > 0) {
      lines.push("Примененные фильтры таблиц (WHERE):");
      for (const f of filterMap.values()) {
        lines.push(` * [${f.table.table} (${f.alias})]: ${f.cond}`);
      }
    }
    lines.push("Использованные источники связей:");
    for (const exp of explanations) {
      lines.push(` * [${exp.left}] <-> [${exp.right}]: ${exp.source}`);
    }
    lines.push("---------------------------------------------------------------------------- */");

    return lines.join("\n");
  }

  // === Классическая ветка Timeline Slicing (все поля таблиц без изменений) ===
  lines.push(")");
  lines.push("");

  // 4. Финальный SELECT
  lines.push("SELECT");
  const selectParts = [];

  // Множество уже включенных в SELECT полей для исключения дубликатов (защита от SQL Error 42701)
  const seenColNames = new Set(fromKeyCols.map(k => k.toLowerCase()));
  // Резервируем имена технических полей, генерируемых в подвале блока SELECT
  ["source_system_id", "is_active", "is_deleted", "dwh_start_date", "dwh_end_date", "etl_process_id"].forEach(c => {
    seenColNames.add(c.toLowerCase());
  });

  // 4.1. Ключевые поля сущности (берутся из ведущей таблицы интервалов i — гарантированно NOT NULL)
  selectParts.push("    -- Мастер-ключ сущности (из таблицы интервалов i, гарантированно NOT NULL):");
  fromKeyCols.forEach(k => selectParts.push(`    i.${k},`));
  selectParts.push("");

  // 4.2. Бизнес-поля базовой таблицы (без технических SCD полей и дубликатов)
  const rawFromCols = getTableColumns(fromTable, catalogData);
  const fromCols = rawFromCols.filter(c => !TECHNICAL_COLUMN_NAMES.has(c.toLowerCase()) && !seenColNames.has(c.toLowerCase()));
  if (fromCols.length > 0) {
    fromCols.forEach(c => {
      selectParts.push(`    ${fromAlias}.${c},`);
      seenColNames.add(c.toLowerCase());
    });
  } else if (rawFromCols.length === 0) {
    selectParts.push(`    ${fromAlias}.*,`);
  }

  // 4.3. Бизнес-поля присоединенных таблиц (без технических SCD полей и дубликатов)
  for (const j of joinPlan) {
    const rawJCols = getTableColumns(j.table, catalogData);
    const jCols = rawJCols.filter(c => !TECHNICAL_COLUMN_NAMES.has(c.toLowerCase()) && !seenColNames.has(c.toLowerCase()));
    if (jCols.length > 0) {
      jCols.forEach(c => {
        selectParts.push(`    ${j.alias}.${c},`);
        seenColNames.add(c.toLowerCase());
      });
    } else if (rawJCols.length === 0) {
      selectParts.push(`    ${j.alias}.*,`);
    }
  }

  // 4.4. Технические поля результирующего измерения
  selectParts.push("");
  selectParts.push("    -- Технические поля результирующего измерения (SCD Type 2):");
  selectParts.push(`    ${sourceSysExpr} AS source_system_id,`);
  selectParts.push("    (i.valid_to >= '9999-12-31 23:59:59.999'::timestamp) AS is_active,");
  selectParts.push(`    (${isDeletedExpr}) AS is_deleted,`);
  selectParts.push("    i.valid_from AS dwh_start_date, -- Дата начала действия записи");
  selectParts.push("    i.valid_to   AS dwh_end_date,   -- Дата окончания действия записи");
  selectParts.push("    uuid_generate_v5(uuid_nil(), 1::text) AS etl_process_id");

  lines.push(selectParts.join("\n"));
  lines.push("");

  // 5. Блок FROM clean_intervals и джойны по интервалам
  lines.push("FROM clean_intervals i");

  // Соединение базовой таблицы с интервалами
  lines.push(`${fromJoinKw} ${fromFull} ${fromAlias}`);
  lines.push(`    ON ${fromIntervalOn}`);
  lines.push(`   AND i.valid_from >= ${fromAlias}.dwh_start_date`);
  lines.push(`   AND i.valid_from <  ${fromAlias}.dwh_end_date`);

  // Соединение каждой последующей таблицы
  for (const j of joinPlan) {
    const jFull = getSourceRef(j.table);
    const jt = j.joinType === "INNER JOIN" ? "JOIN" : j.joinType;
    lines.push(`${jt} ${jFull} ${j.alias}`);
    lines.push(`    ON ${j.condition}`);
    lines.push(`   AND i.valid_from >= ${j.alias}.dwh_start_date`);
    lines.push(`   AND i.valid_from <  ${j.alias}.dwh_end_date`);
  }

  // 6. Фильтр отсечения пустых интервалов-призраков (где не было ни одной активной записи)
  lines.push(`WHERE (${ghostFilter})`);

  lines.push(";");

  // 6. Пояснения
  lines.push("");
  lines.push("/* ----------------------------------------------------------------------------");
  lines.push("Режим: Timeline Slicing (хронологическое совмещение версий SCD Type 2)");
  if (filterMap.size > 0) {
    lines.push("Примененные фильтры таблиц (WHERE):");
    for (const f of filterMap.values()) {
      lines.push(` * [${f.table.table} (${f.alias})]: ${f.cond}`);
    }
  }
  lines.push("Использованные источники связей:");
  for (const exp of explanations) {
    lines.push(` * [${exp.left}] <-> [${exp.right}]: ${exp.source}`);
  }
  lines.push("---------------------------------------------------------------------------- */");

  return lines.join("\n");
}

/**
 * Генерирует готовый текстовый SQL-скрипт (SELECT-запрос) шаблона витрины.
 * @param {Array<object>} tables 
 * @param {object} options 
 * @returns {string}
 */
export function generateSqlTemplate(tables, options = {}) {
  const {
    targetDb = null,
    targetSchema = null,
    catalogData = null,
    baseTableKey = null,
    defaultJoinType = "LEFT JOIN",
    userSelectedSources = null,
    userSelectedParents = null,
    enableTimelineSlicing = false,
    timelineColumns = null,
    userTableFilters = null
  } = options;

  if (!tables || tables.length === 0) {
    return "-- Перетащите таблицы из боковой панели для генерации шаблона запроса";
  }

  // Определяем целевую БД запроса для кросс-базовой маршрутизации
  let effectiveTargetDb = targetDb;
  if (!effectiveTargetDb && targetSchema && targetSchema !== "dm.calc") {
    const parts = targetSchema.split(".");
    effectiveTargetDb = parts[0];
  }
  if (!effectiveTargetDb) {
    effectiveTargetDb = determineTargetDb(tables, baseTableKey);
  }

  const plan = buildJoinPlan(tables, {
    catalogData,
    baseTableKey,
    defaultJoinType,
    userSelectedSources,
    userSelectedParents
  });

  // Если включен режим Timeline Slicing и условия применимости соблюдены — генерируем хронологический шаблон
  if (enableTimelineSlicing && canApplyTimelineSlicing(tables, catalogData)) {
    return generateTimelineSlicingTemplate(tables, plan, effectiveTargetDb, catalogData, timelineColumns, userTableFilters);
  }
  const { fromTable, fromAlias, joinPlan, explanations } = plan;

  const { filterMap, cteBlocks, getSourceRef } = buildTableFilterContext(
    [{ table: fromTable, alias: fromAlias }, ...joinPlan.map(j => ({ table: j.table, alias: j.alias }))],
    userTableFilters,
    effectiveTargetDb
  );

  const lines = [];

  if (cteBlocks.length > 0) {
    lines.push("-- Предварительная фильтрация таблиц по заданным условиям WHERE");
    lines.push("WITH " + cteBlocks.join(",\n\n"));
  }

  // 1. Блок SELECT
  lines.push("SELECT");
  const allSelectTables = [
    { table: fromTable, alias: fromAlias },
    ...joinPlan.map(j => ({ table: j.table, alias: j.alias }))
  ];

  const selectLines = allSelectTables.map((item, idx) => {
    const isLast = idx === allSelectTables.length - 1;
    const comma = isLast ? "" : ",";
    return `    ${item.alias}.*${comma}`;
  });

  lines.push(selectLines.join("\n"));

  // 2. Блок FROM с поддержкой внешних таблиц (ext_*) и предфильтрующих CTE
  const fromFullName = getSourceRef(fromTable);
  lines.push(`FROM ${fromFullName} ${fromAlias}`);

  // 3. Блоки JOIN с поддержкой внешних таблиц (ext_*) и предфильтрующих CTE
  for (const j of joinPlan) {
    const fullTarget = getSourceRef(j.table);
    const comment = j.sourceMart
      ? `/* Связь из ${j.sourceMart} */`
      : (j.note ? `/* ${j.note} */` : "");

    const jt = j.joinType === "INNER JOIN" ? "JOIN" : j.joinType;
    lines.push(`${jt} ${fullTarget} ${j.alias}`);
    lines.push(`    ON ${j.condition} ${comment}`.trimEnd());
  }

  lines.push(";");

  // 4. Пояснения в подвале скрипта
  lines.push("");
  lines.push("/* ----------------------------------------------------------------------------");
  if (filterMap.size > 0) {
    lines.push("Примененные фильтры таблиц (WHERE):");
    for (const f of filterMap.values()) {
      lines.push(` * [${f.table.table} (${f.alias})]: ${f.cond}`);
    }
  }
  lines.push("Использованные источники связей:");
  for (const exp of explanations) {
    lines.push(` * [${exp.left}] <-> [${exp.right}]: ${exp.source}`);
  }
  lines.push("---------------------------------------------------------------------------- */");

  return lines.join("\n");
}
