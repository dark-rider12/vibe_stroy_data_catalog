/* 
Тест движка JOIN Inference Engine для генератора шаблонов витрин
*/

import fs from "fs";
import path from "path";
import { 
  generateSqlTemplate, 
  buildJoinPlan, 
  buildHierarchyTree,
  isTemporaryTable, 
  findMissingTables,
  hasHistoricalDates,
  canApplyTimelineSlicing 
} from "../src/utils/sqlJoinInference.js";

function runTest() {
  console.log("======================================================");
  console.log("ТЕСТИРОВАНИЕ: JOIN Inference Engine (Генератор шаблонов)");
  console.log("======================================================");

  const catalogJsPath = path.resolve("dist/static/catalog.js");
  if (!fs.existsSync(catalogJsPath)) {
    console.error("dist/static/catalog.js не найден");
    process.exit(1);
  }

  const content = fs.readFileSync(catalogJsPath, "utf8");
  const m = content.match(/window\.catalogData\s*=\s*(\{[\s\S]*?\});\s*window\.hiddenSchemas/);
  if (!m) {
    console.error("Не удалось распарсить catalogData из catalog.js");
    process.exit(1);
  }

  const catalogData = JSON.parse(m[1]);

  const testTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "card_detail" },
    { db: "dds", schema: "core", table: "client_contact_detail" }
  ];

  const plan = buildJoinPlan(testTables, { catalogData });

  console.log(`Базовая таблица FROM: ${plan.fromTable.table} (${plan.fromAlias})`);
  console.log(`Количество запланированных JOIN: ${plan.joinPlan.length}`);

  if (plan.joinPlan.length !== 2) {
    throw new Error(`Ожидалось 2 JOIN, получено: ${plan.joinPlan.length}`);
  }

  // 1. Тест автоматического режима для таблиц из одной БД (без ext_*)
  const sqlSameDb = generateSqlTemplate(testTables, { catalogData });

  if (!sqlSameDb.startsWith("SELECT")) {
    throw new Error("Скрипт должен начинаться сразу с SELECT");
  }
  if (sqlSameDb.includes("CREATE TABLE") || sqlSameDb.includes("CREATE OR REPLACE VIEW")) {
    throw new Error("В сгенерированном SQL не должно быть DDL команд (CTAS/VIEW)");
  }
  if (sqlSameDb.includes("ШАБЛОН ВИТРИНЫ")) {
    throw new Error("В сгенерированном SQL не должно быть комментариев шапки");
  }
  if (sqlSameDb.includes("-- Поля таблицы")) {
    throw new Error("В сгенерированном SQL не должно быть комментариев '-- Поля таблицы'");
  }
  if (!sqlSameDb.includes("FROM dds.core.account_detail ad")) {
    throw new Error("Таблицы из одной БД должны оставаться dds.core без ext_*");
  }
  if (!sqlSameDb.includes("ad.*,")) {
    throw new Error("В сгенерированном SQL отсутствует запятая после полей таблицы в блоке SELECT");
  }
  if (!sqlSameDb.includes("JOIN dds.core.card_detail cd")) {
    throw new Error("JOIN таблицы из одной БД должен оставаться dds.core");
  }
  if (sqlSameDb.includes("INNER JOIN")) {
    throw new Error("В сгенерированном SQL обнаружен INNER JOIN вместо чистого JOIN");
  }
  if (!sqlSameDb.includes("account_id")) {
    throw new Error("В сгенерированном SQL отсутствует ключ соединения account_id");
  }

  // 2. Тест автоматического перехода в ext_dds при перетаскивании таблиц из разных БД (dm + dds)
  const crossTablesDm = [
    { db: "dm", schema: "core", table: "account_activity" },
    { db: "dds", schema: "core", table: "card_detail" }
  ];
  const sqlAutoCrossDm = generateSqlTemplate(crossTablesDm, { catalogData });

  if (!sqlAutoCrossDm.includes("dm.core.account_activity")) {
    throw new Error("Таблица dm.core должна оставаться dm.core");
  }
  if (!sqlAutoCrossDm.includes("dm.ext_dds.card_detail")) {
    throw new Error("При перетаскивании таблиц из разных БД (dm + dds) таблица dds должна переходить в dm.ext_dds");
  }

  // 3. Тест перехода ODS таблицы в ext_ods при перетаскивании из dds + ods
  const crossTablesDdsOds = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "ods", schema: "core", table: "abs_account" }
  ];
  const sqlAutoCrossDds = generateSqlTemplate(crossTablesDdsOds, { catalogData });

  if (!sqlAutoCrossDds.includes("dds.core.account_detail")) {
    throw new Error("Таблица dds.core должна оставаться dds.core при целевой БД dds");
  }
  if (!sqlAutoCrossDds.includes("dds.ext_ods.abs_account")) {
    throw new Error("При перетаскивании таблиц из разных БД (dds + ods) таблица ods должна переходить в dds.ext_ods");
  }

  // 4. Тест умного ранжирования: чистые условия побеждают условия с недостающими зависимостями
  const tablesWithForeign = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dm", schema: "core", table: "account_card_overview" }
  ];
  const planRanking = buildJoinPlan(tablesWithForeign, { catalogData });
  const acoPlanItem = planRanking.joinPlan.find(j => j.table.table === "account_card_overview");

  if (!acoPlanItem) {
    throw new Error("Не найден элемент плана для account_card_overview");
  }
  if (!acoPlanItem.availableSources || acoPlanItem.availableSources.length < 2) {
    throw new Error("Для account_card_overview должно быть найдено минимум 2 источника связей");
  }
  // По умолчанию должно быть выбрано чистое условие без недостающих таблиц
  if (acoPlanItem.missingTables.length !== 0) {
    throw new Error("По умолчанию должно побеждать чистое условие без недостающих таблиц");
  }

  // 5. Тест ручного переключения источника (userSelectedSources) и обнаружения недостающих таблиц
  const planUserChoice = buildJoinPlan(tablesWithForeign, {
    catalogData,
    userSelectedSources: {
      "dm.core.account_card_overview": "dm.core.master_wide_join"
    }
  });
  const acoUserChoice = planUserChoice.joinPlan.find(j => j.table.table === "account_card_overview");

  if (acoUserChoice.sourceMart !== "dm.core.master_wide_join") {
    throw new Error("Ручной выбор источника через userSelectedSources должен переопределять источник связи");
  }
  if (acoUserChoice.missingTables.length === 0) {
    throw new Error("Скрипт dm.core.master_wide_join должен сообщать о недостающей таблице card_detail");
  }
  if (acoUserChoice.missingTables[0].table !== "card_detail") {
    throw new Error(`Ожидалась недостающая таблица card_detail, получено: ${acoUserChoice.missingTables[0].table}`);
  }
  // Проверяем, что условие с чужим алиасом cd не было обрезано
  if (!acoUserChoice.condition.includes("cd.card_id")) {
    throw new Error("Условие JOIN не должно очищаться от чужих алиасов (требование пользователя)");
  }

  // 6. Тест автоматического исчезновения предупреждения при добавлении недостающей таблицы
  const tablesWithDependencyResolved = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "card_detail" },
    { db: "dm", schema: "core", table: "account_card_overview" }
  ];
  const planResolved = buildJoinPlan(tablesWithDependencyResolved, { catalogData });
  const acoResolved = planResolved.joinPlan.find(j => j.table.table === "account_card_overview");

  if (acoResolved.sourceMart !== "dm.core.master_wide_join") {
    throw new Error("При наличии card_detail должен выбираться полный джойн из dm.core.master_wide_join");
  }
  if (acoResolved.missingTables.length !== 0) {
    throw new Error("После добавления card_detail список missingTables должен быть пустым");
  }

  // 7. Тест фильтрации временных таблиц (tmp_*)
  if (!isTemporaryTable("tmp_draft") || !isTemporaryTable("dds.core.tmp_calc") || !isTemporaryTable("dm.ext_dds.tmp_tbl")) {
    throw new Error("isTemporaryTable должна возвращать true для любых таблиц с префиксом tmp_");
  }
  if (isTemporaryTable("account_detail") || isTemporaryTable("dds.core.card_detail")) {
    throw new Error("isTemporaryTable должна возвращать false для постоянных таблиц");
  }

  // Проверяем, что временные таблицы tmp_* не попадают в missingTables
  const edgeWithTmp = {
    condition: "ad.account_id = cd.account_id AND tmp_test.id = cd.id",
    originalLeftTable: "account_detail",
    originalRightTable: "card_detail",
    originalLeftAlias: "ad",
    originalRightAlias: "cd",
    sourceAliasMap: {
      "tmp_test": "dds.core.tmp_test"
    }
  };
  const missingTmp = findMissingTables(
    edgeWithTmp,
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "card_detail" },
    testTables,
    catalogData
  );
  if (missingTmp.some(m => m.table.startsWith("tmp_"))) {
    throw new Error("Таблицы с префиксом tmp_ не должны попадать в подсказки missingTables");
  }

  // 8. Тест детектора версионных измерений (Timeline Slicing Detector)
  const mockScdCatalog = {
    dds: {
      core: {
        dim_client: {
          columns: [
            { name: "client_id", type: "bigint" },
            { name: "client_name", type: "text" },
            { name: "dwh_start_date", type: "timestamp" },
            { name: "dwh_end_date", type: "timestamp" }
          ]
        },
        dim_account: {
          columns: [
            { name: "account_id", type: "bigint" },
            { name: "client_id", type: "bigint" },
            { name: "account_num", type: "text" },
            { name: "dwh_start_date", type: "timestamp" },
            { name: "dwh_end_date", type: "timestamp" }
          ]
        },
        no_dates_table: {
          columns: [
            { name: "id", type: "bigint" },
            { name: "name", type: "text" }
          ]
        }
      }
    }
  };

  const scdTables = [
    { db: "dds", schema: "core", table: "dim_client" },
    { db: "dds", schema: "core", table: "dim_account" }
  ];

  if (!hasHistoricalDates(scdTables[0], mockScdCatalog) || !hasHistoricalDates(scdTables[1], mockScdCatalog)) {
    throw new Error("hasHistoricalDates должна возвращать true для таблиц с dwh_start_date и dwh_end_date");
  }
  if (hasHistoricalDates({ db: "dds", schema: "core", table: "no_dates_table" }, mockScdCatalog)) {
    throw new Error("hasHistoricalDates должна возвращать false для таблиц без исторических дат");
  }

  if (!canApplyTimelineSlicing(scdTables, mockScdCatalog)) {
    throw new Error("canApplyTimelineSlicing должна возвращать true, если все таблицы содержат исторические даты");
  }
  if (canApplyTimelineSlicing([scdTables[0]], mockScdCatalog)) {
    throw new Error("canApplyTimelineSlicing должна возвращать false для 1 таблицы");
  }
  if (canApplyTimelineSlicing([...scdTables, { db: "dds", schema: "core", table: "no_dates_table" }], mockScdCatalog)) {
    throw new Error("canApplyTimelineSlicing должна возвращать false, если хотя бы одна таблица не имеет SCD2 дат");
  }

  // 9. Тест генерации SQL-шаблона в режиме Timeline Slicing
  const normalSql = generateSqlTemplate(scdTables, { 
    catalogData: mockScdCatalog, 
    enableTimelineSlicing: false 
  });
  if (normalSql.includes("WITH timeline_events") || !normalSql.startsWith("SELECT")) {
    throw new Error("При enableTimelineSlicing: false должен формироваться обычный SELECT без CTE");
  }

  const timelineSql = generateSqlTemplate(scdTables, { 
    catalogData: mockScdCatalog, 
    enableTimelineSlicing: true 
  });

  if (timelineSql.startsWith("--")) {
    throw new Error("В режиме Timeline Slicing скрипт не должен начинаться с закомментированной шапки");
  }
  if (timelineSql.includes("CASE,") || timelineSql.includes("THEN true,") || timelineSql.includes("ELSE false,")) {
    throw new Error("В CASE-выражении для is_active присутствуют лишние запятые после CASE, true или false");
  }

  if (!timelineSql.includes("WITH timeline_events AS (")) {
    throw new Error("В режиме Timeline Slicing должен генерироваться CTE timeline_events");
  }
  if (!timelineSql.includes("timeline_intervals AS (") || !timelineSql.includes("LEAD(change_dt) OVER")) {
    throw new Error("В режиме Timeline Slicing должна выполняться нарезка интервалов через LEAD(change_dt)");
  }
  if (!timelineSql.includes("FROM timeline_events") || timelineSql.includes("SELECT DISTINCT")) {
    throw new Error("В timeline_intervals не должно быть лишнего подзапроса SELECT DISTINCT, чтение идет прямо из timeline_events");
  }
  if (!timelineSql.includes("clean_intervals AS (") || !timelineSql.includes("valid_from < valid_to")) {
    throw new Error("В режиме Timeline Slicing должен генерироваться CTE clean_intervals с отсечением пустых интервалов");
  }
  if (!timelineSql.includes("FROM clean_intervals i")) {
    throw new Error("Главный SELECT должен строиться от clean_intervals i");
  }
  if (!timelineSql.includes("(i.valid_to >= '9999-12-31 23:59:59.999'::timestamp) AS is_active")) {
    throw new Error("Поле is_active должно вычисляться лаконично через булево выражение с датой 9999-12-31 23:59:59.999");
  }
  if (!timelineSql.includes("i.valid_from >= dc.dwh_start_date") || !timelineSql.includes("i.valid_from <  dc.dwh_end_date")) {
    throw new Error("Джойны таблиц должны содержать фильтр попадания в интервал valid_from");
  }
  if (!timelineSql.includes("i.valid_from AS dwh_start_date, -- Дата начала действия записи") || !timelineSql.includes("i.valid_to   AS dwh_end_date,   -- Дата окончания действия записи")) {
    throw new Error("Результирующие поля dwh_start_date и dwh_end_date должны содержать канонические комментарии");
  }
  if (!timelineSql.includes("i.client_id,")) {
    throw new Error("Мастер-ключ client_id должен выбираться из таблицы интервалов i.client_id");
  }
  if (timelineSql.includes("dc.client_id,")) {
    throw new Error("Мастер-ключ client_id не должен дублироваться как dc.client_id");
  }
  if (!timelineSql.includes("COALESCE(dc.source_system_id, da.source_system_id) AS source_system_id")) {
    throw new Error("source_system_id должен оборачиваться в COALESCE по всем таблицам");
  }
  if (!timelineSql.includes("WHERE (dc.dwh_start_date IS NOT NULL") || !timelineSql.includes("da.dwh_start_date IS NOT NULL)")) {
    throw new Error("Скрипт Timeline Slicing должен содержать WHERE-фильтр отсечения пустых интервалов по dwh_start_date");
  }

  // 10. Тест ветвления соединений (userSelectedParents) и построения Join Tree (buildHierarchyTree)
  const branchTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "card_detail" },
    { db: "dds", schema: "core", table: "client_account_profile" }
  ];
  // Зададим явное ветвление: card_detail и client_account_profile соединяются напрямую с базовой account_detail
  const branchPlan = buildJoinPlan(branchTables, {
    catalogData,
    baseTableKey: "dds.core.account_detail",
    userSelectedParents: {
      "dds.core.card_detail": "dds.core.account_detail",
      "dds.core.client_account_profile": "dds.core.account_detail"
    }
  });

  const cardJoin = branchPlan.joinPlan.find(j => j.table.table === "card_detail");
  const clientJoin = branchPlan.joinPlan.find(j => j.table.table === "client_account_profile");
  if (!cardJoin || cardJoin.joinedWith.table !== "account_detail") {
    throw new Error("card_detail должна быть соединена с account_detail по userSelectedParents");
  }
  if (!clientJoin || clientJoin.joinedWith.table !== "account_detail") {
    throw new Error("client_account_profile должна быть соединена с account_detail по userSelectedParents");
  }

  // Проверяем buildHierarchyTree
  const tree = buildHierarchyTree(branchPlan.fromTable, branchPlan.joinPlan, branchPlan.aliasMap);
  if (!tree.root || tree.root.table.table !== "account_detail") {
    throw new Error("buildHierarchyTree: корень дерева должен быть account_detail");
  }
  if (tree.root.children.length !== 2) {
    throw new Error("buildHierarchyTree: у корня должно быть 2 потомка (card_detail и client_account_profile)");
  }
  if (tree.flatTreeList.length !== 3) {
    throw new Error("buildHierarchyTree: в flatTreeList должно быть 3 узла");
  }

  // 11. Тест исключения технических полей (source_system_id, etl_process_id) из условий JOIN
  const techTables = [
    { db: "dds", schema: "core", table: "transaction_detail" },
    { db: "dds", schema: "core", table: "manager_detail" }
  ];
  const techPlan = buildJoinPlan(techTables, { catalogData });
  const techJoin = techPlan.joinPlan[0];

  if (!techJoin) {
    throw new Error("Ожидался план соединения для manager_detail");
  }
  if (techJoin.condition.includes("source_system_id") || techJoin.condition.includes("etl_process_id")) {
    throw new Error(`Технические поля (source_system_id / etl_process_id) не должны предлагаться для JOIN! Получено: ${techJoin.condition}`);
  }
  if (!techJoin.condition.includes("/* TODO")) {
    throw new Error(`Для таблиц без общих бизнес-ключей ожидалось условие TODO, получено: ${techJoin.condition}`);
  }
  if (techJoin.availableSources.length !== 0) {
    throw new Error(`Для таблиц без бизнес-связей не должно предлагаться источников, получено: ${techJoin.availableSources.length}`);
  }

  // 12. Тест транзитивного связывания ключа в timeline_events (когда у дочерней таблицы нет мастер-ключа)
  const nestedScdTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "account_property_group_detail" },
    { db: "dds", schema: "core", table: "account_property_detail" }
  ];
  const nestedTimelineSql = generateSqlTemplate(nestedScdTables, {
    catalogData,
    enableTimelineSlicing: true
  });

  if (nestedTimelineSql.includes("SELECT account_id, dwh_start_date AS change_dt FROM dds.core.account_property_detail")) {
    throw new Error("account_property_detail не имеет account_id, прямой SELECT в timeline_events недопустим!");
  }
  if (!nestedTimelineSql.includes("SELECT apgd.account_id, apd.dwh_start_date AS change_dt") ||
      !nestedTimelineSql.includes("JOIN dds.core.account_property_group_detail apgd")) {
    throw new Error("В timeline_events должен быть построен транзитивный JOIN для получения account_id для account_property_detail");
  }

  // 13. Тест разделения на чистый ключ и полное условие (Вариант 3)
  const filterTables = [
    { db: "ods", schema: "core", table: "crm_client" },
    { db: "ods", schema: "core", table: "crm_client_document" }
  ];
  const planFilters = buildJoinPlan(filterTables, { catalogData });
  const docJoin = planFilters.joinPlan[0];

  const cleanOption = docJoin.availableSources.find(s => s.id.endsWith(":clean"));
  const fullOption = docJoin.availableSources.find(s => !s.id.endsWith(":clean") && s.id.includes("master_account_party"));

  if (!cleanOption) {
    throw new Error("В availableSources должен присутствовать вариант чистого ключа (:clean)");
  }
  if (!fullOption) {
    throw new Error("В availableSources должен присутствовать исходный полный вариант условия");
  }
  if (!docJoin.condition.includes("client_id") || docJoin.condition.includes("is_active")) {
    throw new Error(`По умолчанию должно выбираться чистое ключевое равенство без is_active! Получено: ${docJoin.condition}`);
  }
  if (!cleanOption.isSelected) {
    throw new Error("Вариант чистого ключа должен быть выбран по умолчанию");
  }

  // 14. Тест дедупликации выходных колонок в финальном SELECT режима Timeline Slicing (защита от SQL Error 42701)
  const dedupTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "account_property_group_detail" },
    { db: "dds", schema: "core", table: "account_property_detail" }
  ];
  const dedupSql = generateSqlTemplate(dedupTables, {
    catalogData,
    enableTimelineSlicing: true
  });

  // Извлекаем только финальный блок SELECT перед FROM clean_intervals
  const parts = dedupSql.split("FROM clean_intervals");
  if (parts.length < 2) {
    throw new Error("Не найден блок FROM clean_intervals в сгенерированном Timeline Slicing SQL");
  }
  const lastSelectIdx = parts[0].lastIndexOf("\nSELECT\n");
  if (lastSelectIdx === -1) {
    throw new Error("Не найден финальный SELECT перед FROM clean_intervals");
  }
  const selectBlock = parts[0].slice(lastSelectIdx + 8);
  
  // Собираем все выходные имена колонок (вида alias.colName, expr AS colName или i.colName)
  const outColNames = [];
  const lines = selectBlock.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("--")) continue;
    // Удаляем комментарии и хвостовую запятую
    const cleanLine = line.replace(/--.*$/, "").trim().replace(/,$/, "").trim();
    const asMatch = cleanLine.match(/AS\s+([a-zA-Z0-9_]+)$/i);
    if (asMatch) {
      outColNames.push(asMatch[1].toLowerCase());
    } else {
      const colMatch = cleanLine.match(/(?:[a-zA-Z0-9_]+\.)?([a-zA-Z0-9_]+)$/);
      if (colMatch) {
        outColNames.push(colMatch[1].toLowerCase());
      }
    }
  }

  // Проверяем уникальность всех имен
  const seenNames = new Set();
  const duplicates = [];
  for (const name of outColNames) {
    if (seenNames.has(name)) {
      duplicates.push(name);
    }
    seenNames.add(name);
  }

  if (duplicates.length > 0) {
    throw new Error(`Обнаружены дублирующиеся колонки в финальном SELECT: ${duplicates.join(", ")}`);
  }

  // Проверяем, что apgd.account_property_group_id присутствует, а apd.account_property_group_id не дублируется
  if (!selectBlock.includes("apgd.account_property_group_id")) {
    throw new Error("apgd.account_property_group_id должен присутствовать в финальном SELECT");
  }
  if (selectBlock.includes("apd.account_property_group_id")) {
    throw new Error("apd.account_property_group_id не должен дублироваться в финальном SELECT");
  }

  // 15. Тест атрибутивного режима Timeline Slicing (выбор конкретных полей + Gaps & Islands + мост + отсечение лишних листьев)
  const attrTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "account_property_group_detail" },
    { db: "dds", schema: "core", table: "account_property_detail" },
    { db: "dds", schema: "core", table: "card_detail" }
  ];
  const attrSql = generateSqlTemplate(attrTables, {
    catalogData,
    enableTimelineSlicing: true,
    timelineColumns: {
      "dds.core.account_detail": ["account_status", "account_type"],
      "dds.core.account_property_detail": ["property_value_txt"]
    }
  });

  if (!attrSql.includes("raw_attribute_slices AS (") ||
      !attrSql.includes("dedup_slices AS (") ||
      !attrSql.includes("coalesce_flags AS (") ||
      !attrSql.includes("coalesce_islands AS (")) {
    throw new Error("В атрибутивном режиме должны генерироваться CTE raw_attribute_slices, dedup_slices, coalesce_flags, coalesce_islands");
  }
  if (!attrSql.includes("ARRAY_AGG(_tl_source_system_id ORDER BY _tl_valid_from)") || attrSql.includes("MAX(source_system_id)")) {
    throw new Error("Для uuid поля source_system_id должна использоваться агрегация через ARRAY_AGG, а не MAX()");
  }
  if (!attrSql.includes("dds.core.account_property_group_detail")) {
    throw new Error("Промежуточная таблица-мост account_property_group_detail обязана остаться в запросе для связи с account_property_detail");
  }
  const expectedNestedBridge = [
    "    LEFT JOIN (",
    "        dds.core.account_property_group_detail apgd",
    "        JOIN dds.core.account_property_detail apd"
  ].join("\n");
  if (!attrSql.includes(expectedNestedBridge)) {
    throw new Error("Таблица-мост apgd без выбранных колонок должна объединяться с дочерней apd в скобочный LEFT JOIN (apgd JOIN apd ...)");
  }
  if (attrSql.includes("LEFT JOIN dds.core.account_property_detail apd")) {
    throw new Error("Дочерняя таблица apd за таблицей-мостом не должна оставаться плоским LEFT JOIN (иначе пустые группы дадут дубли [NULL])");
  }
  const nestedOnIdx = attrSql.indexOf("    ) ON apgd.");
  const validApgdIdx = attrSql.indexOf("AND i.valid_from >= apgd.dwh_start_date", nestedOnIdx);
  const validApdIdx = attrSql.indexOf("AND i.valid_from >= apd.dwh_start_date", nestedOnIdx);
  if (nestedOnIdx === -1 || validApgdIdx === -1 || validApdIdx === -1) {
    throw new Error("Условия i.valid_from для моста apgd и потомка apd должны находиться во внешнем ON за пределами скобок (...)");
  }

  // 15a. Атрибутивный режим + фильтр WHERE на дочернюю таблицу apd за мостом apgd (сценарий tariff_plan)
  const attrFilteredBridgeSql = generateSqlTemplate(attrTables.slice(0, 3), {
    catalogData,
    enableTimelineSlicing: true,
    timelineColumns: {
      "dds.core.account_detail": ["account_status"],
      "dds.core.account_property_detail": ["property_value_txt"]
    },
    userTableFilters: {
      "dds.core.account_property_detail": "WHERE group_cd = 'tariff_plan'"
    }
  });
  if (!attrFilteredBridgeSql.includes("WITH filtered_apd AS") ||
      !attrFilteredBridgeSql.includes("    LEFT JOIN (\n        dds.core.account_property_group_detail apgd\n        JOIN filtered_apd apd")) {
    throw new Error("В атрибутивном режиме с WHERE-фильтром на дочернюю таблицу за мостом должен строиться LEFT JOIN (apgd JOIN filtered_apd apd)");
  }

  // 15b. Если у самой таблицы-моста выбрана хотя бы одна колонка — вложенная группировка не применяется
  const attrWithBridgeColSql = generateSqlTemplate(attrTables.slice(0, 3), {
    catalogData,
    enableTimelineSlicing: true,
    timelineColumns: {
      "dds.core.account_detail": ["account_status"],
      "dds.core.account_property_group_detail": ["group_cd"],
      "dds.core.account_property_detail": ["property_value_txt"]
    }
  });
  if (attrWithBridgeColSql.includes("LEFT JOIN (\n        dds.core.account_property_group_detail") ||
      !attrWithBridgeColSql.includes("LEFT JOIN dds.core.account_property_group_detail apgd\n        ON") ||
      !attrWithBridgeColSql.includes("LEFT JOIN dds.core.account_property_detail apd\n        ON")) {
    throw new Error("Когда у промежуточной таблицы выбраны колонки, она должна соединяться обычным плоским LEFT JOIN");
  }
  if (attrSql.includes("FROM dds.core.card_detail") || attrSql.includes("LEFT JOIN dds.core.card_detail")) {
    throw new Error("Неиспользуемая листовая LEFT JOIN таблица card_detail не должна дробить timeline_events и попадать в JOIN");
  }

  const finalAttrParts = attrSql.split("FROM coalesce_islands");
  if (finalAttrParts.length < 2) {
    throw new Error("Не найден финальный SELECT ... FROM coalesce_islands");
  }
  const lastSelAttr = finalAttrParts[0].lastIndexOf("\nSELECT\n");
  const finalAttrSelect = finalAttrParts[0].slice(lastSelAttr + 8);
  if (!finalAttrSelect.includes("account_status,") ||
      !finalAttrSelect.includes("account_type,") ||
      !finalAttrSelect.includes("property_value_txt,") ||
      !finalAttrSelect.includes("account_id,")) {
    throw new Error("Финальный SELECT обязан содержать мастер-ключ account_id и все выбранные поля");
  }
  if (finalAttrSelect.includes("balance_amt") ||
      finalAttrSelect.includes("account_property_group_id") ||
      finalAttrSelect.includes("card_number") ||
      finalAttrSelect.includes("group_cd")) {
    throw new Error("Финальный SELECT не должен содержать невыбранные поля и ключи мостовых таблиц");
  }
  if (/\bORDER\s+BY\s+account_id,\s*dwh_start_date/i.test(attrSql)) {
    throw new Error("Финальный ORDER BY в конце атрибутивного Timeline Slicing не должен добавляться");
  }

  // 16. Тест разрешения коллизии имен при выборе одноименных полей из разных таблиц и поля valid_from
  const mockCollisionCatalog = {
    dds: {
      core: {
        dim_client: {
          columns: [
            { name: "client_id", type: "bigint" },
            { name: "status_cd", type: "text" },
            { name: "valid_from", type: "date" },
            { name: "dwh_start_date", type: "timestamp" },
            { name: "dwh_end_date", type: "timestamp" }
          ]
        },
        dim_account: {
          columns: [
            { name: "account_id", type: "bigint" },
            { name: "client_id", type: "bigint" },
            { name: "status_cd", type: "text" },
            { name: "dwh_start_date", type: "timestamp" },
            { name: "dwh_end_date", type: "timestamp" }
          ]
        }
      }
    }
  };
  const collisionSql = generateSqlTemplate(
    [
      { db: "dds", schema: "core", table: "dim_client" },
      { db: "dds", schema: "core", table: "dim_account" }
    ],
    {
      catalogData: mockCollisionCatalog,
      enableTimelineSlicing: true,
      timelineColumns: {
        "dds.core.dim_client": ["status_cd", "valid_from"],
        "dds.core.dim_account": ["status_cd"]
      }
    }
  );
  if (!collisionSql.includes("da.status_cd AS da_status_cd")) {
    throw new Error("Повторно выбранная одноименная колонка из другой таблицы должна автоматически получать алиас da_status_cd");
  }
  if (!collisionSql.includes("PARTITION BY client_id, status_cd, valid_from, da_status_cd, _tl_is_deleted")) {
    throw new Error("Бизнес-поле valid_from и алиас da_status_cd должны безопасно участвовать в PARTITION BY без конфликтов с _tl_valid_from");
  }

  // 17. Тест пользовательских WHERE-фильтров на таблицы (filtered_<alias> CTE) в Timeline Slicing и обычном режиме
  const filteredTables = [
    { db: "dds", schema: "core", table: "account_detail" },
    { db: "dds", schema: "core", table: "account_property_group_detail" },
    { db: "dds", schema: "core", table: "account_property_detail" }
  ];
  const userFilters = {
    "dds.core.account_detail": "WHERE account_type = 'DEPOSIT';",
    "dds.core.account_property_detail": "apd.property_cd = 'VIP'"
  };

  // 17a. Timeline Slicing (с фильтром на FROM, дочернюю транзитивную apd и без лишнего WHERE/;)
  const filteredTimelineSql = generateSqlTemplate(filteredTables, {
    catalogData,
    enableTimelineSlicing: true,
    userTableFilters: userFilters
  });

  if (!filteredTimelineSql.includes("WITH filtered_ad AS (\n    SELECT *\n    FROM dds.core.account_detail ad\n    WHERE account_type = 'DEPOSIT'\n)") ||
      !filteredTimelineSql.includes("filtered_apd AS (\n    SELECT *\n    FROM dds.core.account_property_detail apd\n    WHERE apd.property_cd = 'VIP'\n)")) {
    throw new Error("В Timeline Slicing должны создаваться предфильтрующие CTE filtered_ad и filtered_apd с нормализованным WHERE");
  }
  if (!filteredTimelineSql.includes("FROM filtered_ad\n") ||
      !filteredTimelineSql.includes("FROM filtered_apd apd\n    JOIN dds.core.account_property_group_detail apgd")) {
    throw new Error("timeline_events (включая транзитивный JOIN для apd) должен читать из CTE filtered_ad и filtered_apd");
  }
  if (!filteredTimelineSql.includes("FROM clean_intervals i\nJOIN filtered_ad ad")) {
    throw new Error("При фильтре на базовой FROM-таблице соединение с clean_intervals должно быть INNER JOIN (JOIN filtered_ad)");
  }
  if (!filteredTimelineSql.includes("LEFT JOIN filtered_apd apd")) {
    throw new Error("Для дочерней LEFT JOIN таблицы должен сохраняться LEFT JOIN filtered_apd apd");
  }

  // 17b. Проверка совместимости фильтров с обычным (не-Timeline) режимом SELECT
  const filteredNormalSql = generateSqlTemplate(filteredTables, {
    catalogData,
    enableTimelineSlicing: false,
    userTableFilters: userFilters
  });
  if (!filteredNormalSql.includes("WITH filtered_ad AS") ||
      !filteredNormalSql.includes("FROM filtered_ad ad") ||
      !filteredNormalSql.includes("LEFT JOIN filtered_apd apd")) {
    throw new Error("В обычном режиме SELECT фильтры таблиц также должны применяться через WITH filtered_<alias>");
  }

  console.log("✓ Чистый SELECT формируется без CTAS и без шапки");
  console.log("✓ Таблицы из одной БД dds остаются локальными (без ext_*)");
  console.log("✓ Автоматический переход dds.core -> dm.ext_dds при кросс-базовом запросе (dm + dds)");
  console.log("✓ Автоматический переход ods.core -> dds.ext_ods при кросс-базовом запросе (dds + ods)");
  console.log("✓ Соединения account_id и client_id определены корректно");
  console.log("✓ Умное ранжирование отдает приоритет чистым условиям без внешних зависимостей");
  console.log("✓ Ручной выбор источника связи (userSelectedSources) корректно активируется");
  console.log("✓ Недостающие таблицы (missingTables) корректно выявляются с исходными алиасами");
  console.log("✓ Условия с чужими алиасами сохраняются без принудительной очистки");
  console.log("✓ При добавлении зависимой таблицы в шаблон статус становится чистым");
  console.log("✓ Временные таблицы (tmp_*) полностью отфильтровываются из ранжирования и подсказок");
  console.log("✓ Технические поля (source_system_id, etl_process_id и др.) исключены из предложений JOIN");
  console.log("✓ Транзитивное связывание ключа в timeline_events через JOIN-цепочки работает корректно");
  console.log("✓ Двойной выбор связей (чистый ключ vs полное условие с фильтрами) работает корректно");
  console.log("✓ Сквозная дедупликация колонок в финальном SELECT (Timeline Slicing) предотвращает SQL Error 42701");
  console.log("✓ Атрибутивный режим Timeline Slicing (выбор полей + Gaps & Islands + мосты + ARRAY_AGG uuid + коллизии) работает корректно");
  console.log("✓ Пользовательские WHERE-фильтры таблиц (filtered_<alias> CTE) корректно работают в Timeline Slicing и обычном режиме");
  console.log("✓ ВСЕ ПРОВЕРКИ JOIN INFERENCE ПРОЙДЕНЫ УСПЕШНО");
  console.log("======================================================");
}

runTest();
