/**
 * tests/test_computed_columns_ui.js
 * L2 — состояние и отрисовка секции «Расчётные поля» (jsdom).
 * Запуск: node tests/test_computed_columns_ui.js
 */

import { createDom, installGlobals, cleanupDom } from "./lib/dom.js";
import { assert } from "./lib/assert.js";

const { window, document } = createDom(`<!DOCTYPE html><html><body>
  <div id="tb-tl-attr-root">
    <div id="tb-computed-section"></div>
  </div>
</body></html>`);
installGlobals({ window, document });

window.catalogData = {
  dds: {
    core: {
      accounts: {
        columns: [
          { name: "account_id", type: "bigint" },
          { name: "client_id", type: "bigint" },
          { name: "is_active", type: "boolean" },
          { name: "is_deleted", type: "boolean" },
          { name: "dwh_start_date", type: "timestamp" },
          { name: "dwh_end_date", type: "timestamp" }
        ]
      }
    }
  }
};

const {
  templateBuilderState,
  addComputedColumn,
  updateComputedColumn,
  removeComputedColumn,
  renderComputedColumnsSection
} = await import("../src/ui/templateBuilder.js");

const root = document.getElementById("tb-tl-attr-root");
const section = document.getElementById("tb-computed-section");

templateBuilderState.selectedTables = [{ db: "dds", schema: "core", table: "accounts" }];
templateBuilderState.baseTableKey = "dds.core.accounts";
templateBuilderState.computedColumns = [];

function render() {
  renderComputedColumnsSection(root);
}

// 1. Пустая секция видна и содержит подсказку
render();
assert(section.textContent.includes("Расчётные поля"), "Заголовок секции отрисован");
assert(section.textContent.includes("Нет расчётных полей"), "Пустое состояние показано");

// 2. Добавление константы → чип + SQL
assert(addComputedColumn({ alias: "flag", kind: "boolean", value: true }) === true, "addComputedColumn вернул true");
render();
assert(section.querySelector(".tb-computed-chip") !== null, "Чип появился");
assert(section.textContent.includes("flag"), "Имя поля в чипе");
assert(templateBuilderState.generatedSql.includes("true AS flag"), `SQL содержит константу:\n${templateBuilderState.generatedSql}`);

// 3. Редактирование значения → SQL обновился
const flagId = templateBuilderState.computedColumns[0].id;
assert(updateComputedColumn(flagId, { value: false }) === true, "updateComputedColumn вернул true");
render();
assert(section.textContent.includes("false"), "Новое значение в чипе");
assert(templateBuilderState.generatedSql.includes("false AS flag"), "SQL обновился на false");

// 4. Конфликт имени → чип is-override и нет физической колонки в SQL
assert(addComputedColumn({ alias: "is_active", kind: "boolean", value: true }) === true, "Константа с конфликтом имени добавлена");
render();
assert(section.querySelector(".tb-computed-chip.is-override") !== null, "Чип помечен как заменяющий колонку");
assert(templateBuilderState.generatedSql.includes("true AS is_active"), "Константа в SQL");
assert(!templateBuilderState.generatedSql.includes("accounts.*") && !templateBuilderState.generatedSql.includes("acc.*"),
  `Нет alias.* при конфликте:\n${templateBuilderState.generatedSql}`);
assert(!/\bacc\.is_active\b/.test(templateBuilderState.generatedSql), "Физическая колонка исключена");

// 5. Удаление
const activeId = templateBuilderState.computedColumns.find(c => c.alias === "is_active").id;
assert(removeComputedColumn(activeId) === true, "removeComputedColumn вернул true");
render();
assert(section.querySelector(".tb-computed-chip.is-override") === null, "Конфликтный чип удалён");
assert(!templateBuilderState.generatedSql.includes("true AS is_active"), "Константа пропала из SQL");

// 6. Некорректные данные отклоняются
assert(addComputedColumn({ alias: "1bad", kind: "boolean", value: true }) === false, "Невалидный алиас отклонён");
assert(addComputedColumn({ alias: "num", kind: "number", value: "abc" }) === false, "Невалидное число отклонено");
assert(templateBuilderState.computedColumns.length === 1, "Состояние не испорчено отклонёнными вводами");

// 7. Кнопка добавления присутствует в отрисованной секции
const addBtn = section.querySelector('[data-tl-action="computed-add"]');
assert(addBtn !== null, "Кнопка добавления присутствует");

// 8. Добавление даты → чип и SQL с приведением
assert(addComputedColumn({
  alias: "created_at",
  kind: "date",
  value: "1900-01-01 23:59:59.999",
  castType: "timestamp"
}) === true, "Дата добавлена");
render();
assert(section.textContent.includes("created_at"), "Имя даты в чипе");
assert(section.querySelector(".tb-computed-chip.is-date") !== null, "Чип даты помечен");
assert(section.textContent.includes("1900-01-01 23:59:59.999"), "Значение даты в чипе");
assert(templateBuilderState.generatedSql.includes("'1900-01-01 23:59:59.999'::timestamp AS created_at"),
  `Дата в SQL:\n${templateBuilderState.generatedSql}`);

// 9. Правка значения и типа даты → SQL обновился
const dateId = templateBuilderState.computedColumns.find(c => c.alias === "created_at").id;
assert(updateComputedColumn(dateId, { value: "2001-12-31", castType: "date" }) === true, "Дата обновлена");
render();
assert(templateBuilderState.generatedSql.includes("'2001-12-31'::date AS created_at"),
  `Новое значение и приведение в SQL:\n${templateBuilderState.generatedSql}`);

// 10. Конфликт даты с физической dwh_start_date → is-override, колонка исключена
assert(addComputedColumn({
  alias: "dwh_start_date",
  kind: "date",
  value: "1900-01-01 00:00:00",
  castType: "timestamp"
}) === true, "Дата с конфликтом имени добавлена");
render();
assert(section.querySelectorAll(".tb-computed-chip.is-override").length === 1, "Дата помечена как заменяющая колонку");
assert(templateBuilderState.generatedSql.includes("'1900-01-01 00:00:00'::timestamp AS dwh_start_date"), "Дата-константа в SQL");
assert(!/\bacc\.dwh_start_date\b/.test(templateBuilderState.generatedSql), "Физическая dwh_start_date исключена");

// 11. Некорректная дата отклоняется
assert(addComputedColumn({ alias: "bad_date", kind: "date", value: "ACTIVE" }) === false, "Не-датовое значение отклонено");
assert(addComputedColumn({ alias: "bad_date2", kind: "date", value: "1900-01-01", castType: "integer" }) === false, "Неизвестное приведение отклонено");

cleanupDom({ window });

console.log("\ntest_computed_columns_ui.js: ALL PASSED");
