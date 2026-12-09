/**
 * tests/test_computed_columns.js
 * Генерация SELECT с расчётными полями-константами (computedColumns).
 * Запуск: node tests/test_computed_columns.js
 */

import { generateSqlTemplate } from "../src/utils/sqlJoinInference.js";

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${message}`);
  }
}

function test(name, fn) {
  try {
    fn();
  } catch (e) {
    failed++;
    console.error(`  ✗ EXCEPTION in "${name}": ${e.message}`);
    console.error(e.stack);
  }
}

const catalogData = {
  dds: {
    core: {
      accounts: {
        columns: [
          { name: "account_id", type: "bigint" },
          { name: "client_id", type: "bigint" },
          { name: "name", type: "text" },
          { name: "is_active", type: "boolean" },
          { name: "is_deleted", type: "boolean" },
          { name: "dwh_start_date", type: "timestamp" },
          { name: "dwh_end_date", type: "timestamp" }
        ]
      },
      clients: {
        columns: [
          { name: "client_id", type: "bigint" },
          { name: "name", type: "text" },
          { name: "is_active", type: "boolean" },
          { name: "is_deleted", type: "boolean" },
          { name: "dwh_start_date", type: "timestamp" },
          { name: "dwh_end_date", type: "timestamp" }
        ]
      }
    }
  }
};

const accounts = [{ db: "dds", schema: "core", table: "accounts" }];

test("1. Без конфликта: alias.* + константа в конце SELECT", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{ alias: "flag", expression: "true" }]
  });
  assert(sql.includes("acc.*,"), `Есть alias.* с запятой:\n${sql}`);
  assert(sql.includes("true AS flag"), `Есть константа:\n${sql}`);
  assert(!/true AS flag,/.test(sql), "Последняя строка SELECT без хвостовой запятой");
});

test("2. Несколько констант: запятые расставлены корректно", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [
      { alias: "flag", expression: "true" },
      { alias: "cnt", expression: "0" }
    ]
  });
  assert(sql.includes("true AS flag,"), `Первая константа с запятой:\n${sql}`);
  assert(sql.includes("0 AS cnt\n"), `Вторая константа без запятой:\n${sql}`);
});

test("3. Конфликт имени: явный список колонок без дубля", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{ alias: "is_active", expression: "true" }]
  });
  assert(!sql.includes("acc.*"), `Не должно быть alias.*:\n${sql}`);
  assert(!/\bacc\.is_active\b/.test(sql), `Физическая колонка is_active исключена:\n${sql}`);
  assert(sql.includes("acc.account_id"), `Остальные колонки перечислены:\n${sql}`);
  assert(sql.includes("true AS is_active"), `Константа присутствует:\n${sql}`);
  const occurrences = (sql.match(/\bis_active\b/g) || []).length;
  assert(occurrences === 1, `Ровно одно упоминание is_active, получили ${occurrences}:\n${sql}`);
});

test("4. Режим выбранных полей + константа", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    selectedColumns: { "dds.core.accounts": ["account_id", "client_id"] },
    computedColumns: [{ alias: "flag", expression: "0" }]
  });
  assert(!sql.includes(".*"), `Нет alias.*:\n${sql}`);
  assert(sql.includes("acc.account_id"), `account_id выбран:\n${sql}`);
  assert(sql.includes("acc.client_id"), `client_id выбран:\n${sql}`);
  assert(sql.includes("0 AS flag"), `Константа добавлена в конец:\n${sql}`);
});

test("5. Конфликт в режиме выбранных полей: физическая колонка исключена", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    selectedColumns: { "dds.core.accounts": ["account_id", "is_active"] },
    computedColumns: [{ alias: "is_active", expression: "false" }]
  });
  assert(!sql.includes("a.is_active"), `Физическая is_active исключена:\n${sql}`);
  assert(sql.includes("false AS is_active"), `Константа присутствует:\n${sql}`);
});

test("6. Невалидные и дублирующиеся константы отбрасываются", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [
      { alias: "bad-name", expression: "true" },
      { alias: "", expression: "1" },
      { alias: "ok", expression: "1" },
      { alias: "OK", expression: "2" }
    ]
  });
  assert(!sql.includes("bad-name"), "Невалидный алиас отброшен");
  assert(sql.includes("1 AS ok"), "Валидная константа осталась");
  assert(!sql.includes("2 AS OK") && !sql.includes("2 AS ok"), "Дубль алиаса отброшен");
});

test("7. Timeline Slicing: константы не добавляются в SQL", () => {
  const sql = generateSqlTemplate(
    [
      { db: "dds", schema: "core", table: "accounts" },
      { db: "dds", schema: "core", table: "clients" }
    ],
    {
      catalogData,
      baseTableKey: "dds.core.accounts",
      enableTimelineSlicing: true,
      computedColumns: [{ alias: "flag", expression: "true" }]
    }
  );
  assert(!sql.includes("true AS flag"), `В Timeline Slicing константа не выводится:\n${sql}`);
});

test("8. Без computedColumns вывод не меняется", () => {
  const sql = generateSqlTemplate(accounts, { catalogData, baseTableKey: "dds.core.accounts" });
  assert(/SELECT\n    acc\.\*\nFROM/.test(sql), `Стандартный alias.*:\n${sql}`);
});

test("9. Дата-константа с приведением выводится в SELECT", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{
      alias: "created_at",
      kind: "date",
      value: "1900-01-01 23:59:59.999",
      castType: "timestamp",
      expression: "'1900-01-01 23:59:59.999'::timestamp"
    }]
  });
  assert(sql.includes("'1900-01-01 23:59:59.999'::timestamp AS created_at"), `Дата в SELECT:\n${sql}`);
  assert(sql.includes("acc.*,"), `Стандартный alias.* сохранён:\n${sql}`);
});

test("10. Дата без приведения не получает ::date", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{
      alias: "fallback_date",
      kind: "date",
      value: "1900-01-01",
      castType: null,
      expression: "'1900-01-01'"
    }]
  });
  assert(sql.includes("'1900-01-01' AS fallback_date"), `Литерал без приведения:\n${sql}`);
  assert(!sql.includes("fallback_date::date") && !sql.includes("'1900-01-01'::date"), `Нет добавленного ::date:\n${sql}`);
});

test("11. Дата с конфликтом dwh_start_date: явный список без дубля", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{
      alias: "dwh_start_date",
      kind: "date",
      value: "1900-01-01 23:59:59.999",
      castType: "timestamp",
      expression: "'1900-01-01 23:59:59.999'::timestamp"
    }]
  });
  assert(!sql.includes("acc.*"), `Нет alias.* при конфликте:\n${sql}`);
  assert(!/\bacc\.dwh_start_date\b/.test(sql), `Физическая dwh_start_date исключена:\n${sql}`);
  assert(sql.includes("'1900-01-01 23:59:59.999'::timestamp AS dwh_start_date"), `Дата-константа присутствует:\n${sql}`);
});

test("12. Fallback-сборка выражения из kind/value/castType", () => {
  const sql = generateSqlTemplate(accounts, {
    catalogData,
    baseTableKey: "dds.core.accounts",
    computedColumns: [{
      alias: "fallback_date",
      kind: "date",
      value: "1900-01-01",
      castType: "date"
    }]
  });
  assert(sql.includes("'1900-01-01'::date AS fallback_date"), `Выражение собрано из полей:\n${sql}`);
});

// ---------------------------------------------------------------------------
const total = passed + failed;
console.log(`\ntest_computed_columns.js: ${passed}/${total} passed`);
if (failed > 0) {
  console.error(`FAILED: ${failed} test(s)`);
  process.exit(1);
} else {
  console.log("ALL PASSED");
}
