/*
L2 — Поведенческие тесты UI на настоящем DOM (jsdom, без Chromium).

Проверяем реальные сценарии, которые раньше ловил только браузер:
1. Переключение вкладок (switchTab) и хэш URL.
2. Модальное окно AI-обфускатора: открыть → обезличить → восстановить → закрыть.
3. Поиск в боковой панели: ранжирование, пустой результат, Escape, Enter.
4. Фильтр колонок: счётчики, скрытие строк, Ctrl+F, Escape.
5. Экспорт: модальное окно создаётся и закрывается; копирование в буфер.
6. Навигация по хэшу: шаблон таблицы разворачивается, главная показывается.
7. Режимы скрипта: переключение Dev (CTAS) ↔ Test (DDL + INSERT).
*/
import { createDom, installGlobals, fireInput, fireKey, fireClick, tick } from "./lib/dom.js";
import { installCatalogGlobals } from "./lib/catalog.js";
import { assert, assertEqual, assertIncludes } from "./lib/assert.js";

const MARKUP = `<!DOCTYPE html>
<html><body>
  <div class="search-header"></div>
  <div id="sidebar"></div>

  <div class="sidebar-search-wrapper">
    <input id="sidebar-search-input" type="text">
    <button id="sidebar-search-clear" style="display:none">×</button>
  </div>
  <ul id="tree">
    <li>
      <details open>
        <summary><span class="tree-title" data-title="dds">dds</span></summary>
        <ul>
          <li>
            <details open>
              <summary><span class="tree-title" data-title="core">core</span></summary>
              <ul>
                <li><a href="#dds-core-account_detail"><span class="tree-title" data-title="account_detail"></span></a></li>
                <li><a href="#dds-core-account_card_overview"><span class="tree-title" data-title="account_card_overview"></span></a></li>
                <li><a href="#dds-core-client_account"><span class="tree-title" data-title="client_account"></span></a></li>
                <li><a href="#dds-core-card_detail"><span class="tree-title" data-title="card_detail"></span></a></li>
              </ul>
            </details>
          </li>
        </ul>
      </details>
    </li>
  </ul>

  <div class="main-body">
    <div id="tbl-page" class="table-view" style="display:block">
      <div class="tab-btn active" data-tab="pane-cols">Колонки</div>
      <div class="tab-btn" data-tab="pane-lineage">Lineage</div>
      <div class="tab-btn" data-tab="pane-script">Скрипт</div>

      <div class="tab-pane pane-cols active">
        <div class="col-filter">
          <input class="col-filter-input" type="text">
          <span class="col-filter-count"></span>
          <button class="col-filter-close">×</button>
        </div>
        <table><tbody>
          <tr class="col-row"><td class="col-name">account_id</td><td></td><td></td><td class="col-desc">ID счета</td></tr>
          <tr class="col-row"><td class="col-name">status_code</td><td></td><td></td><td class="col-desc">Статус</td></tr>
        </tbody></table>
      </div>

      <div class="tab-pane pane-script"></div>
      <div class="tab-pane pane-lineage"></div>
    </div>

    <template id="tpl-dds-core-account_detail">
      <div class="table-view">
        <div class="tab-btn" data-tab="pane-cols">Колонки</div>
        <div class="tab-pane pane-cols active"></div>
        <div class="tab-pane pane-script"></div>
      </div>
    </template>

    <div id="script-mode-switch-dm-core-account_card_overview" class="script-mode-switch"
         data-db="dm" data-schema="core" data-table="account_card_overview">
      <button type="button" class="script-mode-btn active" data-mode="dev"></button>
      <button type="button" class="script-mode-btn" data-mode="test"></button>
    </div>
    <pre id="script-dm-core-account_card_overview" data-db="dm" data-schema="core" data-table="account_card_overview"><code>select 1</code></pre>
    <div id="test-script-container-dm-core-account_card_overview" style="display:none"></div>
    <button id="copy-btn-dm-core-account_card_overview"></button>
  </div>

  <div id="welcome-screen" style="display:none">Добро пожаловать</div>
</body></html>`;

const { window, document } = createDom(MARKUP);
installGlobals({ window, document });
const catalogData = installCatalogGlobals(window);

const layout = await import("../src/ui/layout.js");
const obfuscatorModal = await import("../src/ui/aiObfuscatorModal.js");
const sidebarSearch = await import("../src/ui/sidebarSearch.js");
const columnFilter = await import("../src/ui/columnFilter.js");
const helpers = await import("../src/utils/helpers.js");
const navigation = await import("../src/routing/navigation.js");
const scriptTransform = await import("../src/utils/scriptTransform.js");

function step(name) {
  console.log(`  • ${name}`);
}

// ---------------------------------------------------------------------------
// 1. Вкладки
// ---------------------------------------------------------------------------
step("switchTab переключает панели и обновляет хэш");
{
  const parent = document.getElementById("tbl-page");
  const scriptBtn = parent.querySelector('.tab-btn[data-tab="pane-script"]');
  const lineageBtn = parent.querySelector('.tab-btn[data-tab="pane-lineage"]');
  const mainBody = document.querySelector(".main-body");

  layout.switchTab(lineageBtn, "pane-lineage", "tbl-page");
  assert(parent.querySelector(".pane-lineage").classList.contains("active"), "Панель lineage не активировалась");
  assert(mainBody.classList.contains("compressed"), "Нет режима compressed для вкладки lineage");
  assert(mainBody.classList.contains("lineage-scroll-locked"), "Нет блокировки прокрутки для lineage");

  layout.switchTab(scriptBtn, "pane-script", "tbl-page");

  assert(parent.querySelector(".pane-script").classList.contains("active"), "Панель скрипта не активировалась");
  assert(!parent.querySelector(".pane-lineage").classList.contains("active"), "Панель lineage осталась активной");
  assert(scriptBtn.classList.contains("active"), "Кнопка вкладки не стала активной");
  assertIncludes(window.location.hash, "tbl-page:script", "Хэш не обновился");
  assert(!mainBody.classList.contains("compressed"), "Вкладка скрипта не должна включать compressed");
  assert(!mainBody.classList.contains("lineage-scroll-locked"), "Вкладка скрипта не должна блокировать прокрутку");

  // Несуществующий родитель — тихий no-op, без исключения
  layout.switchTab(scriptBtn, "pane-script", "no-such-parent");
}

// ---------------------------------------------------------------------------
// 2. AI-обфускатор: полный цикл
// ---------------------------------------------------------------------------
step("AI-обфускатор: обезличить → восстановить");
{
  const sql = "SELECT d.deal_rk FROM dds.core.account_detail d WHERE d.status_code = 'ACTIVE'";

  obfuscatorModal.openAiObfuscatorModal();
  const modal = document.getElementById("ai-obfuscator-modal");
  assert(modal, "Модальное окно не открылось");

  const input = modal.querySelector("#ai-obf-input");
  input.value = sql;
  fireInput(input, sql, window);
  fireClick(modal.querySelector("#ai-obf-process-btn"), window);

  const resultBox = modal.querySelector("#ai-obf-obfuscated-result-box");
  const combined = modal.querySelector("#ai-obf-combined-output");
  assert(!resultBox.classList.contains("hidden"), "Блок результата не показан");
  assert(combined.value.trim().length > 0, "Результат обезличивания пуст");
  assert(!combined.value.includes("account_detail"), "Реальные имена таблиц не обезличены");
  assertIncludes(combined.value, "OBJ_", "Нет токенов OBJ_ в результате");

  // Переключаемся на вкладку восстановления
  fireClick(modal.querySelector('.ai-obf-tab-btn[data-tab="deobfuscate"]'), window);
  assert(modal.querySelector("#ai-obf-pane-deobfuscate").classList.contains("is-active"), "Вкладка восстановления не активировалась");

  const restoreInput = modal.querySelector("#ai-obf-restore-input");
  fireInput(restoreInput, combined.value, window);
  fireClick(modal.querySelector("#ai-obf-restore-btn"), window);

  const restored = modal.querySelector("#ai-obf-restored-output");
  assertIncludes(restored.value, "account_detail", "Исходное имя таблицы не восстановлено");
  assertIncludes(restored.value, "ACTIVE", "Строковая константа не восстановлена");

  // Закрытие и сохранение введённого текста
  fireClick(modal.querySelector("#ai-obf-close-btn"), window);
  assert(!document.getElementById("ai-obfuscator-modal"), "Модальное окно не закрылось");

  obfuscatorModal.toggleAiObfuscatorModal();
  assert(document.getElementById("ai-obfuscator-modal"), "Модальное окно не открылось повторно");
  assertEqual(
    document.querySelector("#ai-obf-input").value,
    sql,
    "Введённый текст не сохранился между открытиями"
  );
  obfuscatorModal.closeAiObfuscatorModal();
}

// ---------------------------------------------------------------------------
// 3. Поиск в боковой панели
// ---------------------------------------------------------------------------
step("Поиск в сайдбаре: ранжирование, пустой результат, Escape, Enter");
{
  sidebarSearch.initSidebarSearch();
  const input = document.getElementById("sidebar-search-input");
  const dropdown = document.getElementById("sidebar-search-dropdown");
  assert(dropdown, "Дропдаун поиска не создан");
  assertEqual(dropdown.style.display, "none", "Дропдаун должен быть скрыт до ввода");

  fireInput(input, "account", window);
  assertEqual(dropdown.style.display, "block", "Дропдаун не открылся");
  let items = [...dropdown.querySelectorAll(".sidebar-dropdown-item")];
  assertEqual(items.length, 3, "Ожидалось 3 совпадения по 'account'");
  assertEqual(items[0].dataset.table, "account_card_overview", "Префиксные совпадения должны быть первыми");
  assert(!items[0].dataset.table.includes("client_account"), "Совпадение по подстроке не должно быть первым");

  fireInput(input, "client_account", window);
  items = [...dropdown.querySelectorAll(".sidebar-dropdown-item")];
  assertEqual(items[0].dataset.table, "client_account", "Точное совпадение должно быть первым");

  fireInput(input, "zzzz-nothing", window);
  assertIncludes(dropdown.textContent, "не найдено", "Нет сообщения об отсутствии результатов");

  fireInput(input, "account", window);
  fireKey(input, "ArrowDown", window);
  fireKey(input, "Enter", window);
  assertIncludes(window.location.hash, "dds-core-account_card_overview", "Enter не перешёл к первому результату");
  assertEqual(dropdown.style.display, "none", "После перехода дропдаун должен закрыться");

  fireInput(input, "account", window);
  fireKey(input, "Escape", window);
  assertEqual(input.value, "", "Escape должен очищать поле поиска");
  assertEqual(dropdown.style.display, "none", "Escape должен закрывать дропдаун");
}

// ---------------------------------------------------------------------------
// 4. Фильтр колонок
// ---------------------------------------------------------------------------
step("Фильтр колонок: счётчик, скрытие строк, Ctrl+F, Escape");
{
  const colsBtn = document.querySelector('#tbl-page .tab-btn[data-tab="pane-cols"]');
  layout.switchTab(colsBtn, "pane-cols", "tbl-page");

  columnFilter.initColumnFilter();
  columnFilter.refreshColumnFilterCounts();

  const tableView = document.getElementById("tbl-page");
  const input = tableView.querySelector(".col-filter-input");
  const count = tableView.querySelector(".col-filter-count");
  const rows = [...tableView.querySelectorAll(".col-row")];

  assertIncludes(count.textContent, "Всего колонок: 2", "Неверный стартовый счётчик");

  fireInput(input, "acc", window);
  assert(!rows[0].classList.contains("col-row--hidden"), "account_id не должен скрываться по 'acc'");
  assert(rows[1].classList.contains("col-row--hidden"), "status_code должен быть скрыт");
  assertIncludes(count.textContent, "Найдено: 1 из 2", "Неверный счётчик после фильтра");

  // Ctrl+F фокусирует поле, когда вкладка «Колонки» активна
  document.body.focus();
  fireKey(document, "f", window, { ctrlKey: true, code: "KeyF" });
  assertEqual(document.activeElement, input, "Ctrl+F не сфокусировал поиск колонок");

  fireKey(document, "Escape", window);
  assertEqual(input.value, "", "Escape должен сбрасывать фильтр колонок");
  assertIncludes(count.textContent, "Всего колонок: 2", "Счётчик не восстановился после сброса");
}

// ---------------------------------------------------------------------------
// 5. Экспорт и копирование
// ---------------------------------------------------------------------------
step("Экспорт: модалка открывается/закрывается, копирование пишет в буфер");
{
  helpers.exportTableToHTML("dds-core-account_detail", "dds", "core", "account_detail", "t");
  const modal = document.getElementById("export-modal");
  assert(modal, "Модальное окно экспорта не создалось");
  assert(modal.querySelector("#exp-short-name"), "Нет поля краткого названия");
  fireClick(modal.querySelector("#exp-close-btn"), window);
  assert(!document.getElementById("export-modal"), "Модальное окно экспорта не закрылось");

  const btn = document.createElement("button");
  btn.innerHTML = "copy";
  const originalSetTimeout = global.setTimeout;
  // Отключаем 2-секундный таймер возврата иконки, чтобы тест не ждал.
  global.setTimeout = (fn, ms, ...rest) =>
    ms && ms >= 1000 ? 0 : originalSetTimeout(fn, ms, ...rest);
  try {
    helpers.copyText("hello-fast-lane", btn);
    await tick(5);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assertEqual(window.__clipboardText.value, "hello-fast-lane", "Текст не попал в буфер обмена");
}

// ---------------------------------------------------------------------------
// 6. Навигация по хэшу
// ---------------------------------------------------------------------------
step("Навигация: шаблон таблицы разворачивается, главная показывается");
{
  window.location.hash = "#dds-core-account_detail";
  navigation.handleNavigation();

  const page = document.getElementById("dds-core-account_detail");
  assert(page && page.classList.contains("table-view"), "Шаблон таблицы не развернулся");
  assertEqual(page.style.display, "block", "Таблица не показана");
  assert(!document.getElementById("tpl-dds-core-account_detail"), "Шаблон не удалён после разворота");
  assertEqual(document.getElementById("welcome-screen").style.display, "none", "Главная не скрыта");

  window.location.hash = "#no-such-table";
  navigation.handleNavigation();
  assertEqual(document.getElementById("welcome-screen").style.display, "block", "Главная не показана для неизвестной таблицы");
}

// ---------------------------------------------------------------------------
// 7. Режимы скрипта (реальные SQL из каталога)
// ---------------------------------------------------------------------------
step("Режимы скрипта: Dev (CTAS) ↔ Test (DDL + INSERT)");
{
  const info = catalogData.dm.core.account_card_overview;
  const transformed = scriptTransform.transformCtasScript(info, "dm", "core", "account_card_overview");
  assertIncludes(transformed.ddl, "CREATE TABLE", "DDL не содержит CREATE TABLE");
  assertIncludes(transformed.dml, "INSERT INTO", "DML не содержит INSERT INTO");
  assertIncludes(transformed.ddl, info.columns[0].name, "DDL не содержит колонок таблицы");

  const uid = "dm-core-account_card_overview";
  const pre = document.getElementById(`script-${uid}`);
  const testContainer = document.getElementById(`test-script-container-${uid}`);
  const switchBox = document.getElementById(`script-mode-switch-${uid}`);
  const testBtn = switchBox.querySelector('.script-mode-btn[data-mode="test"]');
  const devBtn = switchBox.querySelector('.script-mode-btn[data-mode="dev"]');

  scriptTransform.switchScriptMode(uid, "test", testBtn);
  assertEqual(pre.style.display, "none", "Dev-скрипт не скрылся");
  assertNotHidden(testContainer, "Test-контейнер не показан");
  assertIncludes(testContainer.innerHTML, "CREATE TABLE", "Test-контейнер не содержит DDL");
  assertIncludes(testContainer.innerHTML, "INSERT INTO", "Test-контейнер не содержит INSERT");
  assert(testBtn.classList.contains("active"), "Кнопка Test не активировалась");

  scriptTransform.switchScriptMode(uid, "dev", devBtn);
  assertEqual(pre.style.display, "", "Dev-скрипт не вернулся");
  assertEqual(testContainer.style.display, "none", "Test-контейнер не скрылся");
  assert(devBtn.classList.contains("active"), "Кнопка Dev не активировалась");
}

function assertNotHidden(el, message) {
  assert(el.style.display !== "none", message);
}

console.log("======================================================");
console.log("✓ L2 UI SMOKE: ВСЕ СЦЕНАРИИ ПРОЙДЕНЫ");
console.log("======================================================");
