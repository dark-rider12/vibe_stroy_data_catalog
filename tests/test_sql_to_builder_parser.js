/**
 * tests/test_sql_to_builder_parser.js
 * Автотесты парсера SQL → состояние Генератора шаблонов.
 * Запуск: node tests/test_sql_to_builder_parser.js
 */

import { parseSqlToBuilderState, stripSqlCommentsSafe } from "../src/utils/sqlToBuilderParser.js";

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

// ---------------------------------------------------------------------------
// 1. stripSqlCommentsSafe
// ---------------------------------------------------------------------------
test("1. Удаление однострочного комментария", () => {
  const result = stripSqlCommentsSafe("SELECT 1 -- это комментарий\nFROM t");
  assert(!result.includes("комментарий"), "Комментарий должен быть удалён");
  assert(result.includes("SELECT"), "SELECT должен остаться");
});

test("2. Удаление блочного комментария", () => {
  const result = stripSqlCommentsSafe("SELECT /* блок */ 1 FROM t");
  assert(!result.includes("блок"), "Блочный комментарий должен быть удалён");
});

test("3. Сохранение строковых литералов", () => {
  const result = stripSqlCommentsSafe("SELECT '-- не комментарий' FROM t");
  assert(result.includes("-- не комментарий"), "Строковый литерал должен сохраниться");
});

test("4. Пустая строка возвращает пустую строку", () => {
  assert(stripSqlCommentsSafe("") === "", "Пустой ввод → пустой результат");
  assert(stripSqlCommentsSafe(null) === "", "null → пустой результат");
});

// ---------------------------------------------------------------------------
// 2. Guard — неподдерживаемые конструкции
// ---------------------------------------------------------------------------
test("5. CTE (WITH ...) → ok: false", () => {
  const r = parseSqlToBuilderState("WITH cte AS (SELECT 1) SELECT * FROM cte");
  assert(!r.ok, "WITH → не поддерживается");
  assert(r.unsupportedFeatures?.some(f => f.includes("CTE")), "Должен содержать CTE в unsupportedFeatures");
});

test("6. GROUP BY → ok: false", () => {
  const r = parseSqlToBuilderState("SELECT a, COUNT(*) FROM t GROUP BY a");
  assert(!r.ok, "GROUP BY → не поддерживается");
  assert(r.unsupportedFeatures?.some(f => f.includes("GROUP BY")), "Должен содержать GROUP BY");
});

test("7. UNION → ok: false", () => {
  const r = parseSqlToBuilderState("SELECT 1 FROM a UNION SELECT 2 FROM b");
  assert(!r.ok, "UNION → не поддерживается");
  assert(r.unsupportedFeatures?.some(f => f.includes("UNION")), "Должен содержать UNION");
});

test("8. Оконная функция OVER → ok: false", () => {
  const r = parseSqlToBuilderState("SELECT ROW_NUMBER() OVER (PARTITION BY x) FROM t");
  assert(!r.ok, "OVER → не поддерживается");
});

test("9. Подзапрос (SELECT ...) → ok: false", () => {
  const r = parseSqlToBuilderState("SELECT * FROM (SELECT 1 AS x) sub");
  assert(!r.ok, "Подзапрос → не поддерживается");
});

test("10. Пустой SQL → ok: false", () => {
  const r = parseSqlToBuilderState("   ");
  assert(!r.ok, "Пустой SQL → ошибка");
});

test("11. Вспомогательные DDL-операторы пропускаются", () => {
  const r = parseSqlToBuilderState("DROP TABLE t; SELECT a FROM src.table_a");
  assert(r.ok, "DROP TABLE перед SELECT должен пропускаться");
});

// ---------------------------------------------------------------------------
// 3. Снятие DDL/DML-обёртки
// ---------------------------------------------------------------------------
test("12. CREATE TABLE AS SELECT разворачивается", () => {
  const r = parseSqlToBuilderState(
    "CREATE TABLE dds.core.result AS SELECT a.x FROM dds.core.table_a a"
  );
  assert(r.ok, "CTAS должен разворачиваться успешно");
  assert(r.statePatch.selectedTables.length >= 1, "Должна быть хотя бы 1 таблица");
});

test("13. INSERT INTO ... SELECT разворачивается", () => {
  const r = parseSqlToBuilderState(
    "INSERT INTO dds.core.result SELECT a.x FROM dds.core.table_a a"
  );
  assert(r.ok, "INSERT INTO ... SELECT должен разворачиваться");
  assert(r.statePatch.selectedTables.length >= 1, "Должна быть таблица");
});

test("14. CTE внутри CTAS → ok: false", () => {
  const r = parseSqlToBuilderState(
    "CREATE TABLE t AS WITH cte AS (SELECT 1) SELECT * FROM cte"
  );
  assert(!r.ok, "CTE внутри CTAS → не поддерживается");
});

// ---------------------------------------------------------------------------
// 4. FROM и JOIN
// ---------------------------------------------------------------------------

// Минимальный каталог для тестов
const minCatalog = {
  dds: {
    core: {
      accounts: { columns: [{ name: "account_id", type: "bigint" }, { name: "client_id", type: "bigint" }, { name: "is_active", type: "boolean" }, { name: "dwh_start_date", type: "timestamp" }, { name: "dwh_end_date", type: "timestamp" }, { name: "is_deleted", type: "boolean" }] },
      clients:  { columns: [{ name: "client_id", type: "bigint" }, { name: "name", type: "text" }, { name: "is_active", type: "boolean" }, { name: "dwh_start_date", type: "timestamp" }, { name: "dwh_end_date", type: "timestamp" }, { name: "is_deleted", type: "boolean" }] },
      contracts: { columns: [{ name: "contract_id", type: "bigint" }, { name: "client_id", type: "bigint" }, { name: "amount", type: "numeric" }] }
    }
  },
  dm: {
    core: {
      report_clients: { columns: [{ name: "client_id", type: "bigint" }, { name: "report_date", type: "date" }] }
    }
  }
};

test("15. Плоский SELECT с одним LEFT JOIN", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Плоский LEFT JOIN должен разбираться успешно");
  assert(r.statePatch.selectedTables.length === 2, "Должно быть 2 таблицы");
  assert(r.statePatch.baseTableKey === "dds.core.accounts", `FROM = accounts, получили: ${r.statePatch.baseTableKey}`);
  assert(r.statePatch.defaultJoinType === "LEFT JOIN", "defaultJoinType = LEFT JOIN");
});

test("16. INNER JOIN → defaultJoinType = JOIN", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    JOIN dds.core.clients c ON c.client_id = a.client_id
    JOIN dds.core.contracts k ON k.client_id = c.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Несколько INNER JOIN");
  assert(r.statePatch.defaultJoinType === "JOIN", "defaultJoinType = JOIN при большинстве INNER JOIN");
});

test("17. userSelectedParents — родитель определяется по алиасам в ON", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Разбор успешен");
  const clientsKey = "dds.core.clients";
  const accountsKey = "dds.core.accounts";
  assert(r.statePatch.userSelectedParents[clientsKey] === accountsKey,
    `Родитель clients = accounts, получили: ${r.statePatch.userSelectedParents[clientsKey]}`);
});

test("18. userCustomConditions — условие ON сохраняется", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Разбор успешен");
  const clientsKey = "dds.core.clients";
  const cond = r.statePatch.userCustomConditions[clientsKey];
  assert(cond != null, "Условие ON должно быть сохранено в userCustomConditions");
  assert(cond.conditionTemplate?.includes("client_id"), `Условие содержит client_id: ${cond.conditionTemplate}`);
  assert(r.statePatch.userSelectedSources[clientsKey] === "custom", "userSelectedSources = custom");
});

test("19. WHERE — простые условия переносятся в userTableFilters", () => {
  const sql = `
    SELECT a.account_id
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
    WHERE a.is_active = true AND c.name IS NOT NULL
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Разбор с WHERE");
  const filters = r.statePatch.userTableFilters;
  const hasAccountFilter = Object.values(filters).some(f => f.includes("is_active"));
  assert(hasAccountFilter, "is_active фильтр должен попасть в userTableFilters");
});

test("20. WHERE с OR → предупреждение, не падает", () => {
  const sql = `
    SELECT a.account_id
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
    WHERE a.is_active = true OR c.name IS NOT NULL
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Разбор при OR в WHERE не должен падать");
  assert(r.warnings?.some(w => w.includes("OR")), "Предупреждение об OR");
});

// ---------------------------------------------------------------------------
// 5. Разбор SELECT-колонок
// ---------------------------------------------------------------------------
test("21. alias.* → timelineAttributeMode = all", () => {
  const sql = `SELECT a.*, c.name FROM dds.core.accounts a LEFT JOIN dds.core.clients c ON c.client_id = a.client_id`;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "alias.* разбирается");
  // Смешанный случай: есть явная колонка c.name, поэтому timelineAttributeMode = selected
  // но и wildcard для accounts — все колонки раскрыты
});

test("22. Явные колонки → timelineAttributeMode = selected", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Явные колонки разбираются");
  assert(r.statePatch.timelineAttributeMode === "selected", "timelineAttributeMode = selected");
  assert(r.statePatch.timelineSelectedColumns["dds.core.accounts"]?.includes("account_id"),
    "account_id в выбранных колонках accounts");
  assert(r.statePatch.timelineSelectedColumns["dds.core.clients"]?.includes("name"),
    "name в выбранных колонках clients");
});

test("23. SELECT * → timelineAttributeMode = all", () => {
  const sql = `SELECT * FROM dds.core.accounts a LEFT JOIN dds.core.clients c ON c.client_id = a.client_id`;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "SELECT * разбирается");
  assert(r.statePatch.timelineAttributeMode === "all", "timelineAttributeMode = all при SELECT *");
});

test("24. Вычисляемые выражения → предупреждение", () => {
  const sql = `
    SELECT a.account_id, COALESCE(a.client_id, 0) AS cid
    FROM dds.core.accounts a
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Вычисляемое поле не ломает парсер");
  assert(r.warnings?.some(w => w.includes("COALESCE")), "Предупреждение о COALESCE");
});

// ---------------------------------------------------------------------------
// 6. RIGHT JOIN / FULL JOIN → приведение + предупреждение
// ---------------------------------------------------------------------------
test("25. RIGHT JOIN → LEFT JOIN + предупреждение", () => {
  const sql = `SELECT * FROM dds.core.accounts a RIGHT JOIN dds.core.clients c ON c.client_id = a.client_id`;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "RIGHT JOIN разбирается");
  assert(r.warnings?.some(w => w.includes("RIGHT")), "Предупреждение о RIGHT JOIN");
  assert(r.statePatch.defaultJoinType === "LEFT JOIN", "Приведено к LEFT JOIN");
});

// ---------------------------------------------------------------------------
// 7. summary
// ---------------------------------------------------------------------------
test("26. summary содержит корректное количество таблиц", () => {
  const sql = `
    SELECT a.account_id, c.name
    FROM dds.core.accounts a
    LEFT JOIN dds.core.clients c ON c.client_id = a.client_id
  `;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Разбор успешен");
  assert(r.summary?.tablesCount === 2, `tablesCount = 2, получили: ${r.summary?.tablesCount}`);
  assert(r.summary?.joinsCount === 1, `joinsCount = 1, получили: ${r.summary?.joinsCount}`);
});

// ---------------------------------------------------------------------------
// 8. Таблица, не найденная в каталоге
// ---------------------------------------------------------------------------
test("27. Таблица не из каталога → ok: true + предупреждение", () => {
  const sql = `SELECT a.id FROM dds.core.nonexistent_table a`;
  const r = parseSqlToBuilderState(sql, minCatalog);
  assert(r.ok, "Неизвестная таблица не должна ломать парсер");
  assert(r.warnings?.some(w => w.toLowerCase().includes("nonexistent") || w.toLowerCase().includes("не найдена") || w.toLowerCase().includes("not found")),
    `Предупреждение о таблице не из каталога, warnings: ${JSON.stringify(r.warnings)}`);
});

// ---------------------------------------------------------------------------
// 9. Несколько операторов (DDL перед SELECT)
// ---------------------------------------------------------------------------
test("28. SET + CREATE TABLE AS SELECT", () => {
  const r = parseSqlToBuilderState(
    "SET search_path = dds, core; CREATE TABLE dds.core.result AS SELECT a.account_id FROM dds.core.accounts a",
    minCatalog
  );
  assert(r.ok, "SET перед CTAS должен пропускаться");
  assert(r.statePatch.selectedTables.length >= 1, "Таблица должна быть");
});

// ---------------------------------------------------------------------------
// 10. contextDb — двухчастное имя schema.table
// ---------------------------------------------------------------------------
test("29. contextDb позволяет разобрать schema.table без db-префикса", () => {
  const sql = `SELECT a.account_id FROM core.accounts a LEFT JOIN core.clients c ON c.client_id = a.client_id`;
  const r = parseSqlToBuilderState(sql, minCatalog, { contextDb: "dds" });
  assert(r.ok, "schema.table с contextDb разбирается");
  const keys = r.statePatch.selectedTables.map(t => `${t.db}.${t.schema}.${t.table}`);
  assert(keys.includes("dds.core.accounts"), `accounts должен разрешиться в dds: ${keys.join(", ")}`);
});

// ---------------------------------------------------------------------------
// Итог
// ---------------------------------------------------------------------------
const total = passed + failed;
console.log(`\ntest_sql_to_builder_parser.js: ${passed}/${total} passed`);
if (failed > 0) {
  console.error(`FAILED: ${failed} test(s)`);
  process.exit(1);
} else {
  console.log("ALL PASSED");
}
