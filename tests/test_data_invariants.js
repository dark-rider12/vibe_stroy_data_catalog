/*
L3 — Инварианты на реальных данных каталога (без браузера).

Проверяем не отдельные функции, а «здоровье» системы на всех таблицах и скриптах:
1. Структура метаданных: колонки, ссылки lineage, симметрия upstream/downstream.
2. SQL-парсер: каждый скрипт разбирается без исключений.
3. Обфускатор: deobfuscate(obfuscate(sql)) == sql (без комментариев) для каждого скрипта.
4. Поставка: transformCtasScript даёт корректные DDL + INSERT для каждого скрипта.
5. Table Lineage: реальный layout не бросает исключений и не отрывает рёбра от портов.
   Эталонные 4 схемы дополнительно требуют 0 микроизломов (как npm run test:lineage).
   Флаг --full (или FULL_LANE_FULL=1) прогоняет layout по всем 87 таблицам каталога.
*/
import { loadCatalog, listTables, getTableInfo } from "./lib/catalog.js";
import { assert } from "./lib/assert.js";
import { parseSqlToBuilderState } from "../src/utils/sqlToBuilderParser.js";
import {
  obfuscatePromptAndSql,
  deobfuscateText,
  stripSqlComments,
} from "../src/utils/sqlObfuscator.js";
import { transformCtasScript } from "../src/utils/scriptTransform.js";
import { testTableLineage } from "./verify_lineages.js";

const RUN_FULL =
  process.argv.includes("--full") || process.env.FAST_LANE_FULL === "1";

const REFERENCE_TABLES = [
  "dm.core.account_card_overview",
  "dm.core.account_balance_dynamics",
  "dm.core.unified_client_directory",
  "dds.calc.account_card_contract",
];

const catalog = loadCatalog();
const tables = listTables();
assert(tables.length > 0, "Каталог не содержит таблиц");

function errorSummary(items, limit = 5) {
  return items
    .slice(0, limit)
    .map((x) => `  ✗ ${x}`)
    .join("\n") + (items.length > limit ? `\n  … ещё ${items.length - limit}` : "");
}

// ---------------------------------------------------------------------------
// 1. Структура метаданных
// ---------------------------------------------------------------------------
console.log(`  • Структура метаданных: ${tables.length} таблиц`);
{
  const structuralErrors = [];
  for (const id of tables) {
    const info = getTableInfo(id);
    if (!info || typeof info !== "object") {
      structuralErrors.push(`${id}: нет метаданных`);
      continue;
    }
    const columns = Array.isArray(info.columns) ? info.columns : [];
    const names = new Set();
    for (const col of columns) {
      const name = col && col.name;
      if (!name) structuralErrors.push(`${id}: колонка без имени`);
      else if (names.has(name)) structuralErrors.push(`${id}: дубль колонки ${name}`);
      else names.add(name);
    }
    for (const side of ["upstream", "downstream"]) {
      const list = info.lineage?.[side];
      if (list !== undefined && !Array.isArray(list)) {
        structuralErrors.push(`${id}: lineage.${side} не массив`);
      }
    }
  }

  assert(
    structuralErrors.length === 0,
    `Проблемы структуры метаданных:\n${errorSummary(structuralErrors)}`
  );
}

// Ссылки lineage существуют и симметричны
{
  const refErrors = [];
  for (const id of tables) {
    const info = getTableInfo(id);
    for (const up of info.lineage?.upstream || []) {
      const upInfo = getTableInfo(up);
      if (!upInfo) {
        refErrors.push(`${id}: upstream ссылается на несуществующую ${up}`);
        continue;
      }
      if (!(upInfo.lineage?.downstream || []).includes(id)) {
        refErrors.push(`${up}.downstream не содержит ${id}`);
      }
    }
    for (const down of info.lineage?.downstream || []) {
      const downInfo = getTableInfo(down);
      if (!downInfo) {
        refErrors.push(`${id}: downstream ссылается на несуществующую ${down}`);
        continue;
      }
      if (!(downInfo.lineage?.upstream || []).includes(id)) {
        refErrors.push(`${down}.upstream не содержит ${id}`);
      }
    }
  }
  assert(
    refErrors.length === 0,
    `Lineage-ссылки некорректны:\n${errorSummary(refErrors)}`
  );
}

// ---------------------------------------------------------------------------
// 2-4. SQL: парсинг, обфускация, поставка
// ---------------------------------------------------------------------------
const scriptTables = tables.filter((id) => getTableInfo(id)?.sql_script);
console.log(`  • SQL-скрипты: ${scriptTables.length} таблиц`);
{
  const parseErrors = [];
  const obfuscationErrors = [];
  const deliveryErrors = [];

  for (const id of scriptTables) {
    const info = getTableInfo(id);
    const [db, schema, ...rest] = id.split(".");
    const table = rest.join(".");
    const sql = [info.sql_script, info.sql_script_extra || ""].filter(Boolean).join("\n\n");

    // 2. Парсер конструктора витрин
    try {
      const parsed = parseSqlToBuilderState(info.sql_script, catalog);
      if (!parsed || typeof parsed !== "object") {
        parseErrors.push(`${id}: парсер вернул ${typeof parsed}`);
      }
    } catch (e) {
      parseErrors.push(`${id}: ${e.message}`);
    }

    // 3. Обфускатор: комментарии удаляются, поэтому сравниваем с очищенным SQL
    try {
      const result = obfuscatePromptAndSql({
        text: sql,
        dialect: "postgres",
        catalogData: catalog,
        maskStrings: true,
        stripComments: true,
      });
      const restored = deobfuscateText(result.combinedText, result.mapping);
      const expected = stripSqlComments(sql, "postgres");
      if (restored.replace(/\s+/g, " ").trim() !== expected.replace(/\s+/g, " ").trim()) {
        obfuscationErrors.push(`${id}: восстановленный текст отличается от исходного`);
      }
    } catch (e) {
      obfuscationErrors.push(`${id}: ${e.message}`);
    }

    // 4. Режим поставки Dev (CTAS) → Test (DDL + INSERT)
    try {
      const { ddl, dml } = transformCtasScript(info, db, schema, table);
      if (!ddl.includes("CREATE TABLE")) deliveryErrors.push(`${id}: DDL без CREATE TABLE`);
      if (!dml.includes("INSERT INTO")) deliveryErrors.push(`${id}: DML без INSERT INTO`);
    } catch (e) {
      deliveryErrors.push(`${id}: ${e.message}`);
    }
  }

  assert(parseErrors.length === 0, `SQL-парсер упал:\n${errorSummary(parseErrors)}`);
  assert(
    obfuscationErrors.length === 0,
    `Обфускатор теряет данные:\n${errorSummary(obfuscationErrors)}`
  );
  assert(
    deliveryErrors.length === 0,
    `Режим поставки сломан:\n${errorSummary(deliveryErrors)}`
  );
  console.log(`  • Парсинг, обфускация и DDL/INSERT: все ${scriptTables.length} скриптов OK`);
}

// ---------------------------------------------------------------------------
// 5. Table Lineage: layout на реальных таблицах
// ---------------------------------------------------------------------------
const lineageTables = RUN_FULL ? tables : REFERENCE_TABLES;
console.log(`  • Table Lineage: ${lineageTables.length} таблиц${RUN_FULL ? " (полный каталог)" : ""}`);

{
  const fills = ["log", "warn", "table", "groupCollapsed", "groupEnd"];
  const saved = {};
  for (const key of fills) {
    saved[key] = console[key];
    console[key] = () => {};
  }

  const failures = [];
  let tablesWithMicroBends = 0;

  try {
    for (const id of lineageTables) {
      try {
        const res = await testTableLineage(id, { silent: true });
        if (!res.ok) {
          const detached = res.detachedEdges?.length || 0;
          if (detached > 0 || !RUN_FULL) {
            failures.push(
              `${id}: microBends=${res.microBends?.length || 0}, detached=${detached}`
            );
          }
          if ((res.microBends?.length || 0) > 0) tablesWithMicroBends++;
        }
        const deltas = [...(res.microBends || []), ...(res.largeBends || [])].map((b) => b.delta);
        const badDelta = deltas.find((d) => !Number.isFinite(d));
        if (badDelta !== undefined) failures.push(`${id}: нечисловой delta=${badDelta}`);
      } catch (e) {
        failures.push(`${id}: исключение ${e.message}`);
      }
    }
  } finally {
    for (const key of fills) console[key] = saved[key];
  }

  assert(
    failures.length === 0,
    `Table Lineage сломан:\n${errorSummary(failures, 10)}`
  );
  if (!RUN_FULL) {
    console.log("  • Эталонные схемы: 0 микроизломов, 0 оторванных рёбер");
  } else {
    console.log(
      `  • Полный каталог: без оторванных рёбер и исключений` +
        (tablesWithMicroBends > 0
          ? `; таблиц с микроизломами (не блокируют тест): ${tablesWithMicroBends}`
          : "")
    );
  }
}

console.log("======================================================");
console.log(`✓ L3 DATA INVARIANTS: ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ${RUN_FULL ? " (full)" : ""}`);
console.log("======================================================");
