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
  findBridgeSuggestions,
  extractCleanKeyCondition,
  resetJoinKnowledgeGraph,
  hasHistoricalDates,
  canApplyTimelineSlicing,
  isDdsScd2Dimension,
  isDdsFactTable,
  getDateTimestampColumns,
  getDmReportDateColumn,
  getScdFilterCapabilities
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

  // 5. Тест ручного переключения источника (userSelectedSources) со строго чистым ключевым условием
  const planUserChoice = buildJoinPlan(tablesWithForeign, {
    catalogData,
    userSelectedSources: {
      "dm.core.account_card_overview": "dm.core.master_wide_join:clean"
    }
  });
  const acoUserChoice = planUserChoice.joinPlan.find(j => j.table.table === "account_card_overview");

  if (acoUserChoice.sourceMart !== "dm.core.master_wide_join") {
    throw new Error("Ручной выбор источника через userSelectedSources должен переопределять источник связи");
  }
    if (acoUserChoice.missingTables.length !== 0) {
      throw new Error("При строгом выборе чистого ключа (ad <-> aco) чужие таблицы не должны требоваться в условии");
    }
      if (acoUserChoice.condition.includes("cd.card_id")) {
        throw new Error("Условие JOIN обязано оставаться строго чистым бинарным ключом без чужих алиасов (cd.card_id)");
      }
        if (!acoUserChoice.condition.includes("account_id")) {
          throw new Error("В очищенном условии связи должно сохраняться ключевое равенство account_id");
        }

        // 6. Тест выбора моста и связывания с card_detail при добавлении card_detail
        const tablesWithDependencyResolved = [
          { db: "dds", schema: "core", table: "account_detail" },
          { db: "dds", schema: "core", table: "card_detail" },
          { db: "dm", schema: "core", table: "account_card_overview" }
        ];
        const planResolved = buildJoinPlan(tablesWithDependencyResolved, {
          catalogData,
          userSelectedSources: {
            "dm.core.account_card_overview": "dm.core.master_wide_join:clean"
          }
        });
        const acoResolved = planResolved.joinPlan.find(j => j.table.table === "account_card_overview");

        if (acoResolved.sourceMart !== "dm.core.master_wide_join") {
          throw new Error("При явном выборе dm.core.master_wide_join источник должен сохраняться");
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

        // 13. Тест строгого выбора чистого ключа без вариантов «исходное с фильтрами»
        const filterTables = [
          { db: "ods", schema: "core", table: "crm_client" },
          { db: "ods", schema: "core", table: "crm_client_document" }
        ];
        const planFilters = buildJoinPlan(filterTables, { catalogData });
        const docJoin = planFilters.joinPlan[0];

        const cleanOption = docJoin.availableSources.find(s => s.id.endsWith(":clean"));
        const fullOption = docJoin.availableSources.find(s => !s.id.endsWith(":clean") && !s.isBridge && s.id.includes("master_account_party"));

        if (!cleanOption) {
          throw new Error("В availableSources должен присутствовать вариант чистого ключа (:clean)");
        }
          if (fullOption) {
            throw new Error("В availableSources НЕ должно быть варианта [исходное с фильтрами] — берётся строго чистый ключ");
          }
          if (!docJoin.condition.includes("client_id") || docJoin.condition.includes("is_active")) {
            throw new Error(`Должно браться строго чистое ключевое равенство без is_active! Получено: ${docJoin.condition}`);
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

          // 18. Тест кейса 1 пользователя: ON со скобками (tsrange, внешние скобки) + строго чистый ключ + 2-hop мост из одной витрины
          resetJoinKnowledgeGraph();
          const mockRealWorldCatalog = {
            dds: {
              core: {
                contract_account_link: { columns: [{ name: "contract_id" }, { name: "account_id" }, { name: "dwh_start_date" }, { name: "dwh_end_date" }] },
                account_rest: { columns: [{ name: "account_id" }, { name: "rest_amt" }] },
                financial_account: { columns: [{ name: "account_id" }, { name: "acc_num" }, { name: "dwh_start_date" }, { name: "dwh_end_date" }] },
                clients: { columns: [{ name: "client_id" }, { name: "client_name" }] },
                client_group_link: { columns: [{ name: "client_id" }, { name: "client_group_id" }] },
                ref_client_group: { columns: [{ name: "client_group_id" }, { name: "group_name" }] }
              }
            },
            dm: {
              calc: {
                int_rest: {
                  sql_script: `
            CREATE TABLE dm.calc.int_rest AS
            SELECT cal.contract_id, fa.acc_num
            FROM dds.core.contract_account_link cal
            JOIN dds.core.account_rest ar
              ON (cal.account_id = ar.account_id AND ar.is_active = true)
            JOIN dds.core.financial_account fa
              ON 1=1
             AND ar.account_id = fa.account_id
             AND (tsrange(cal.dwh_start_date, cal.dwh_end_date) && tsrange(fa.dwh_start_date, fa.dwh_end_date))
          `
                }
              },
              core: {
                normativ_frame_1: {
                  sql_script: `
            SELECT cal.contract_id, fa.acc_num
            FROM dds.core.contract_account_link cal
            LEFT JOIN dds.core.financial_account fa
              ON cal.account_id = fa.account_id AND fa.is_active = true
          `
                },
                client_groups_mart: {
                  sql_script: `
            WITH cte_prep AS (
              SELECT 1 AS x
            )
            SELECT cli.client_id, rcg.group_name
            FROM dds.core.clients cli
            LEFT JOIN dds.core.client_group_link cgl
              ON (cli.client_id = cgl.client_id)
            LEFT JOIN dds.core.ref_client_group rcg
              ON cgl.client_group_id = rcg.client_group_id
             AND rcg.is_deleted = false
          `
                }
              }
            }
          };

          // 18a. Проверка экстракции чистого ключа при скобках и tsrange(...)
          const extractedFromParen = extractCleanKeyCondition(
            "1=1 AND ar.account_id = fa.account_id AND (tsrange(cal.dwh_start_date, cal.dwh_end_date) && tsrange(fa.dwh_start_date, fa.dwh_end_date))",
            "ar",
            "fa",
            "account_rest",
            "financial_account"
          );
          if (extractedFromParen !== "ar.account_id = fa.account_id") {
            throw new Error(`Ожидался строго чистый ключ ar.account_id = fa.account_id, получено: ${extractedFromParen}`);
          }
          const falseDirectFromTsrange = extractCleanKeyCondition(
            "1=1 AND ar.account_id = fa.account_id AND (tsrange(cal.dwh_start_date, cal.dwh_end_date) && tsrange(fa.dwh_start_date, fa.dwh_end_date))",
            "cal",
            "fa",
            "contract_account_link",
            "financial_account"
          );
          if (falseDirectFromTsrange !== null) {
            throw new Error(`Ссылка внутри tsrange(cal.dwh_start_date, ...) не должна образовывать прямую связь cal <-> fa! Получено: ${falseDirectFromTsrange}`);
          }

          // 18b. В списке Связь для (cal, fa) есть прямая чистая связь normativ_frame_1 и bridge-опция dm.calc.int_rest (через account_rest),
          // но НЕТ битого прямого ребра с незакрытой скобкой tsrange!
          const case1Plan = buildJoinPlan(
            [
              { db: "dds", schema: "core", table: "contract_account_link" },
              { db: "dds", schema: "core", table: "financial_account" }
            ],
            { catalogData: mockRealWorldCatalog }
          );
          const faItem = case1Plan.joinPlan[0];
          if (faItem.condition.includes("tsrange") || faItem.condition.includes("1=1") || faItem.condition.includes("(")) {
            throw new Error(`В SQL не должно быть tsrange, 1=1 или незакрытых скобок! Получено: ${faItem.condition}`);
          }
          if (faItem.availableSources.some(s => !s.isBridge && s.sourceMart === "dm.calc.int_rest")) {
            throw new Error("dm.calc.int_rest не должна попадать как прямая связь между cal и fa (только через мост account_rest)");
          }
          const intRestBridgeOpt = faItem.availableSources.find(s => s.isBridge && s.sourceMart === "dm.calc.int_rest");
          if (!intRestBridgeOpt) {
            throw new Error("В списке Связь должна предлагаться bridge-опция dm.calc.int_rest (через account_rest)");
          }

          // При выборе bridge-опции и последующей вставке account_rest между cal и fa получаем валидный SQL cal -> ar -> fa
          const case1BridgeSelected = buildJoinPlan(
            [
              { db: "dds", schema: "core", table: "contract_account_link" },
              { db: "dds", schema: "core", table: "financial_account" }
            ],
            {
              catalogData: mockRealWorldCatalog,
              userSelectedSources: { "dds.core.financial_account": intRestBridgeOpt.id }
            }
          );
          if (!case1BridgeSelected.joinPlan[0].activeBridge ||
            case1BridgeSelected.joinPlan[0].bridgeSuggestions[0]?.bridgeTables[0]?.table !== "account_rest") {
            throw new Error("При выборе bridge-опции должен активироваться мост account_rest");
          }

          const case1InsertedSql = generateSqlTemplate(
            [
              { db: "dds", schema: "core", table: "contract_account_link" },
              { db: "dds", schema: "core", table: "financial_account" },
              { db: "dds", schema: "core", table: "account_rest" }
            ],
            {
              catalogData: mockRealWorldCatalog,
              baseTableKey: "dds.core.contract_account_link",
              userSelectedParents: {
                "dds.core.account_rest": "dds.core.contract_account_link",
                "dds.core.financial_account": "dds.core.account_rest"
              },
              userSelectedSources: {
                "dds.core.account_rest": "dm.calc.int_rest",
                "dds.core.financial_account": "dm.calc.int_rest"
              }
            }
          );
          if (!case1InsertedSql.includes("LEFT JOIN dds.core.account_rest ar\n    ON cal.account_id = ar.account_id") ||
            !case1InsertedSql.includes("LEFT JOIN dds.core.financial_account fa\n    ON ar.account_id = fa.account_id") ||
            case1InsertedSql.includes("tsrange")) {
            throw new Error(`После вставки промежуточной account_rest должен строиться чистый SQL cal -> ar -> fa! Получено:\n${case1InsertedSql}`);
          }

          // 19. Тест кейса 2 пользователя: clients + ref_client_group (нет прямой связи -> найден мост client_group_link)
          const case2Tables = [
            { db: "dds", schema: "core", table: "clients" },
            { db: "dds", schema: "core", table: "ref_client_group" }
          ];
          const case2Plan = buildJoinPlan(case2Tables, { catalogData: mockRealWorldCatalog });
          const rcgItem = case2Plan.joinPlan[0];
          if (!rcgItem.condition.includes("/* TODO")) {
            throw new Error("Без моста для clients <-> ref_client_group ожидается TODO");
          }
          if (!rcgItem.bridgeSuggestions || rcgItem.bridgeSuggestions.length === 0) {
            throw new Error("Для clients <-> ref_client_group должен быть автоматически найден мост client_group_link");
          }
          if (rcgItem.bridgeSuggestions[0].bridgeTables[0].table !== "client_group_link" ||
            rcgItem.bridgeSuggestions[0].sourceMart !== "dm.core.client_groups_mart") {
            throw new Error(`Ожидался мост client_group_link из dm.core.client_groups_mart, получено: ${JSON.stringify(rcgItem.bridgeSuggestions[0])}`);
          }

          // После добавления промежуточной таблицы client_group_link строится цепочка clients -> client_group_link -> ref_client_group
          const case2WithBridgeSql = generateSqlTemplate(
            [
              { db: "dds", schema: "core", table: "clients" },
              { db: "dds", schema: "core", table: "ref_client_group" },
              { db: "dds", schema: "core", table: "client_group_link" }
            ],
            {
              catalogData: mockRealWorldCatalog,
              baseTableKey: "dds.core.clients",
              userSelectedParents: {
                "dds.core.client_group_link": "dds.core.clients",
                "dds.core.ref_client_group": "dds.core.client_group_link"
              }
            }
          );
          if (!case2WithBridgeSql.includes("LEFT JOIN dds.core.client_group_link cgl\n    ON cli.client_id = cgl.client_id") ||
            !case2WithBridgeSql.includes("LEFT JOIN dds.core.ref_client_group rcg\n    ON cgl.client_group_id = rcg.client_group_id") ||
            case2WithBridgeSql.includes("is_deleted")) {
            throw new Error(`После вставки client_group_link должен генерироваться чистый SQL без фильтров! Получено:\n${case2WithBridgeSql}`);
          }

          // 19a. Поиск 3-hop моста (A -> b1 -> b2 -> D) при отсутствии 2-hop
          resetJoinKnowledgeGraph();
          const mock3HopCatalog = {
            dds: {
              core: {
                tbl_a: { columns: [{ name: "a_id" }] },
                tbl_b1: { columns: [{ name: "a_id" }, { name: "b1_id" }] },
                tbl_b2: { columns: [{ name: "b1_id" }, { name: "b2_id" }] },
                tbl_d: { columns: [{ name: "b2_id" }] }
              }
            },
            dm: {
              core: {
                chain_3hop_mart: {
                  sql_script: `
            SELECT 1
            FROM dds.core.tbl_a a
            JOIN dds.core.tbl_b1 b1 ON a.a_id = b1.a_id
            JOIN dds.core.tbl_b2 b2 ON b1.b1_id = b2.b1_id
            JOIN dds.core.tbl_d d ON b2.b2_id = d.b2_id
          `
                }
              }
            }
          };
          const hop3Bridges = findBridgeSuggestions(
            { db: "dds", schema: "core", table: "tbl_a" },
            { db: "dds", schema: "core", table: "tbl_d" },
            [{ db: "dds", schema: "core", table: "tbl_a" }, { db: "dds", schema: "core", table: "tbl_d" }],
            mock3HopCatalog
          );
          if (hop3Bridges.length === 0 || hop3Bridges[0].hops !== 3 ||
            hop3Bridges[0].bridgeTables.map(b => b.table).join("->") !== "tbl_b1->tbl_b2") {
            throw new Error(`Ожидался 3-hop мост tbl_b1->tbl_b2, получено: ${JSON.stringify(hop3Bridges)}`);
          }

          // 20. Восстанавливаем кеш графа на реальном catalogData и проверяем CTE/подзапросы (unified_client_directory)
          resetJoinKnowledgeGraph();
          const ucdSubqueryPlan = buildJoinPlan(
            [
              { db: "dds", schema: "core", table: "transaction_detail" },
              { db: "dds", schema: "core", table: "account_detail" }
            ],
            { catalogData }
          );
          const tdPlan = ucdSubqueryPlan.joinPlan[0];
          if (!tdPlan.availableSources.some(s => s.sourceMart === "dm.core.unified_client_directory")) {
            throw new Error("Парсер обязан извлекать связи из вложенных подзапросов CTE (dm.core.unified_client_directory)");
          }

          // 21. При явной привязке (userSelectedParents) к таблице без прямых связей и общих ключей НЕ должен синтезироваться фейковый ключ
          const manualNoMatchPlan = buildJoinPlan(
            [
              { db: "dm", schema: "core", table: "account_activity" },
              { db: "dm", schema: "core", table: "card_risk_analysis" },
              { db: "dm", schema: "core", table: "collateral_risk_analysis" }
            ],
            {
              catalogData,
              baseTableKey: "dm.core.account_activity",
              userSelectedParents: {
                "dm.core.collateral_risk_analysis": "dm.core.card_risk_analysis"
              }
            }
          );
          const cra2Join = manualNoMatchPlan.joinPlan.find(j => j.table.table === "collateral_risk_analysis");
          if (!cra2Join || cra2Join.parentTableKey !== "dm.core.card_risk_analysis") {
            throw new Error("collateral_risk_analysis должна оставаться прикреплённой к выбранному родителю card_risk_analysis");
          }
          if (!cra2Join.condition.includes("/* TODO: укажите условие соединения с")) {
            throw new Error(`При отсутствии связи с выбранным родителем должен выводиться честный TODO вместо вымышленного ключа! Получено: ${cra2Join.condition}`);
          }
          if (cra2Join.condition.includes("card_risk_analysis_id") || cra2Join.condition.includes("collateral_risk_analysis_id")) {
            throw new Error(`Не должен синтезироваться несуществующий ключ! Получено: ${cra2Join.condition}`);
          }

          // 22. Выбор конкретных полей в обычном режиме SQL (enableTimelineSlicing = false)
          const normalSelectCatalog = {
            dds: {
              core: {
                acct_base: {
                  columns: [
                    { name: "account_id", type: "bigint" },
                    { name: "account_number", type: "text" },
                    { name: "is_active", type: "boolean" }
                  ]
                },
                acct_prop: {
                  columns: [
                    { name: "account_id", type: "bigint" },
                    { name: "prop_value", type: "text" },
                    { name: "is_active", type: "boolean" },
                    { name: "dwh_start_date", type: "timestamp" }
                  ]
                },
                acct_unused: {
                  columns: [
                    { name: "account_id", type: "bigint" },
                    { name: "unused_note", type: "text" }
                  ]
                }
              }
            }
          };
          const normalSelectTables = [
            { db: "dds", schema: "core", table: "acct_base" },
            { db: "dds", schema: "core", table: "acct_prop" },
            { db: "dds", schema: "core", table: "acct_unused" }
          ];
          const normalSelectedSql = generateSqlTemplate(normalSelectTables, {
            catalogData: normalSelectCatalog,
            baseTableKey: "dds.core.acct_base",
            enableTimelineSlicing: false,
            selectedColumns: {
              "dds.core.acct_base": ["account_id", "is_active"],
              "dds.core.acct_prop": ["prop_value", "is_active", "dwh_start_date"]
            }
          });
          if (normalSelectedSql.includes(".*")) {
            throw new Error(`В режиме выбранных полей обычного SQL не должно быть alias.*! Получено:\n${normalSelectedSql}`);
          }
          if (!normalSelectedSql.includes("ab.account_id,") ||
              !normalSelectedSql.includes("ab.is_active,") ||
              !normalSelectedSql.includes("ap.prop_value,") ||
              !normalSelectedSql.includes("ap.is_active AS ap_is_active,") ||
              !normalSelectedSql.includes("ap.dwh_start_date")) {
            throw new Error(`Некорректный SELECT выбранных/технических/одноименных полей в обычном режиме! Получено:\n${normalSelectedSql}`);
          }
          if (normalSelectedSql.includes("LEFT JOIN dds.core.acct_unused")) {
            throw new Error(`Неиспользуемая LEFT JOIN таблица acct_unused без выбранных полей должна исключаться! Получено:\n${normalSelectedSql}`);
          }
          if (!normalSelectedSql.includes("Пропущенные таблицы") || !normalSelectedSql.includes("acct_unused")) {
            throw new Error(`Ожидалось упоминание пропущенной таблицы acct_unused в комментарии! Получено:\n${normalSelectedSql}`);
          }

          // Пустой словарь выбранных колонок должен безопасно откатываться к alias.*
          const normalEmptyFallbackSql = generateSqlTemplate(normalSelectTables, {
            catalogData: normalSelectCatalog,
            baseTableKey: "dds.core.acct_base",
            enableTimelineSlicing: false,
            selectedColumns: {}
          });
          if (!normalEmptyFallbackSql.includes("ab.*") || !normalEmptyFallbackSql.includes("LEFT JOIN dds.core.acct_unused")) {
            throw new Error(`Пустой словарь selectedColumns должен откатываться к стандартному alias.*! Получено:\n${normalEmptyFallbackSql}`);
          }

          // 21. Тест опционального фильтра is_active = true для таблиц-измерений DDS (SCD2)
          resetJoinKnowledgeGraph();
          const scdFilterTables = [
            { db: "dds", schema: "core", table: "account_detail" },
            { db: "dds", schema: "core", table: "card_detail" },
            { db: "dds", schema: "core", table: "client_account_profile" }
          ];
          const sqlDefaultNoIsActive = generateSqlTemplate(scdFilterTables, {
            catalogData,
            baseTableKey: "dds.core.account_detail"
          });
          if (sqlDefaultNoIsActive.includes("is_active = true")) {
            throw new Error(`По умолчанию фильтр is_active = true не должен добавляться!\n${sqlDefaultNoIsActive}`);
          }

          const sqlWithIsActive = generateSqlTemplate(scdFilterTables, {
            catalogData,
            baseTableKey: "dds.core.account_detail",
            filterIsActiveOnly: true
          });
          if (!sqlWithIsActive.includes("WHERE ad.is_active = true")) {
            throw new Error(`При filterIsActiveOnly=true и базовом измерении DDS ожидалось WHERE ad.is_active = true!\n${sqlWithIsActive}`);
          }
          if (!sqlWithIsActive.includes("AND cd.is_active = true")) {
            throw new Error(`При filterIsActiveOnly=true ожидалось AND cd.is_active = true для присоединённого измерения DDS!\n${sqlWithIsActive}`);
          }
          if (sqlWithIsActive.includes("cap.is_active = true")) {
            throw new Error(`Для таблицы без SCD2-полей (client_account_profile) не должно добавляться is_active = true!\n${sqlWithIsActive}`);
          }

          // Одиночная таблица-измерение DDS с filterIsActiveOnly: true
          const sqlSingleDimIsActive = generateSqlTemplate(
            [{ db: "dds", schema: "core", table: "account_detail" }],
            { catalogData, filterIsActiveOnly: true }
          );
          if (!sqlSingleDimIsActive.includes("WHERE ad.is_active = true")) {
            throw new Error(`Для одиночного измерения DDS ожидалось WHERE ad.is_active = true!\n${sqlSingleDimIsActive}`);
          }

          // Таблицы других слоёв (dm / ods) не должны считаться измерениями DDS
          if (isDdsScd2Dimension({ db: "dm", schema: "core", table: "branch_performance_overview" }, catalogData)) {
            throw new Error("Таблица слоя dm не должна распознаваться как измерение DDS");
          }
          if (isDdsScd2Dimension({ db: "ods", schema: "core", table: "crm_client_address" }, catalogData)) {
            throw new Error("Таблица слоя ods не должна распознаваться как измерение DDS");
          }

          // 22. Тест выбора date/timestamp-поля таблицы-факта DDS (FROM) -> BETWEEN в джойнах DDS-измерений
          const factAndDims = [
            { db: "dds", schema: "core", table: "transaction_detail" },
            { db: "dds", schema: "core", table: "account_detail" },
            { db: "dds", schema: "core", table: "card_detail" },
            { db: "dds", schema: "core", table: "client_account_profile" }
          ];
          const factPlan = buildJoinPlan(factAndDims, {
            catalogData,
            baseTableKey: "dds.core.transaction_detail"
          });
          const factCaps = getScdFilterCapabilities(factPlan, catalogData);
          if (!factCaps.hasAnyDdsDim || !factCaps.hasJoinedDdsDim || factCaps.fromIsDdsDim) {
            throw new Error(`Некорректные capabilities для факта transaction_detail: ${JSON.stringify(factCaps)}`);
          }
          const factDateNames = factCaps.fromDateColumns.map(c => c.name);
          if (!factDateNames.includes("transaction_date") || !factDateNames.includes("transaction_ts")) {
            throw new Error(`В списке date/timestamp полей transaction_detail ожидались transaction_date и transaction_ts, получено: ${JSON.stringify(factDateNames)}`);
          }

          const sqlFactBetween = generateSqlTemplate(factAndDims, {
            catalogData,
            baseTableKey: "dds.core.transaction_detail",
            factDateSliceColumn: "transaction_date",
            filterIsActiveOnly: true
          });
          const tdAlias = factPlan.fromAlias;
          if (!sqlFactBetween.includes(`AND ${tdAlias}.transaction_date BETWEEN ad.dwh_start_date AND ad.dwh_end_date`) ||
              !sqlFactBetween.includes(`AND ${tdAlias}.transaction_date BETWEEN cd.dwh_start_date AND cd.dwh_end_date`)) {
            throw new Error(`Ожидалось условие BETWEEN для всех присоединённых измерений DDS (ad и cd)!\n${sqlFactBetween}`);
          }
          if (sqlFactBetween.includes(`WHERE ${tdAlias}.is_active = true`)) {
            throw new Error(`Для таблицы-факта transaction_detail в FROM не должно добавляться WHERE is_active = true!\n${sqlFactBetween}`);
          }
          if (sqlFactBetween.includes("is_active = true") || sqlFactBetween.includes("cap.dwh_start_date")) {
            throw new Error(`При активном factDateSliceColumn (BETWEEN) не должно одновременно добавляться is_active = true (или условие на cap)!\n${sqlFactBetween}`);
          }

          // При передаче только filterIsActiveOnly: true без BETWEEN — добавляется is_active = true на ad и cd
          const sqlFactOnlyIsActive = generateSqlTemplate(factAndDims, {
            catalogData,
            baseTableKey: "dds.core.transaction_detail",
            filterIsActiveOnly: true
          });
          if (!sqlFactOnlyIsActive.includes("AND ad.is_active = true") ||
              !sqlFactOnlyIsActive.includes("AND cd.is_active = true") ||
              sqlFactOnlyIsActive.includes("BETWEEN")) {
            throw new Error(`При filterIsActiveOnly без BETWEEN должно добавляться is_active = true на ad и cd!\n${sqlFactOnlyIsActive}`);
          }

          // Ручной справочник dds.core.ref_manual_* не должен определяться как таблица-факт даже при наличии date-поля
          const manualRefMockCatalog = {
            dds: {
              core: {
                ref_manual_rates: {
                  columns: [
                    { name: "rate_id", type: "integer" },
                    { name: "valid_date", type: "date" }
                  ]
                },
                account_detail: catalogData.dds.core.account_detail
              }
            }
          };
          if (isDdsFactTable({ db: "dds", schema: "core", table: "ref_manual_rates" }, manualRefMockCatalog)) {
            throw new Error("Ручной справочник dds.core.ref_manual_* не должен считаться таблицей-фактом DDS");
          }
          if (isDdsFactTable({ db: "dds", schema: "core", table: "account_detail" }, catalogData)) {
            throw new Error("SCD2-измерение account_detail не должно считаться таблицей-фактом DDS");
          }
          const manualRefSql = generateSqlTemplate(
            [
              { db: "dds", schema: "core", table: "ref_manual_rates" },
              { db: "dds", schema: "core", table: "account_detail" }
            ],
            {
              catalogData: manualRefMockCatalog,
              baseTableKey: "dds.core.ref_manual_rates",
              factDateSliceColumn: "valid_date"
            }
          );
          if (manualRefSql.includes("BETWEEN")) {
            throw new Error(`Для ref_manual_* в FROM не должно добавляться условие BETWEEN!\n${manualRefSql}`);
          }

          // 23. Тест витрины DM с полем report_date в FROM -> report_date BETWEEN dwh_start_date AND dwh_end_date
          const dmAndDdsDims = [
            { db: "dm", schema: "core", table: "daily_account_snapshot" },
            { db: "dds", schema: "core", table: "account_detail" },
            { db: "dm", schema: "core", table: "branch_performance_overview" }
          ];
          const dmPlan = buildJoinPlan(dmAndDdsDims, {
            catalogData,
            baseTableKey: "dm.core.daily_account_snapshot"
          });
          const dmCaps = getScdFilterCapabilities(dmPlan, catalogData);
          if (dmCaps.dmReportDateCol !== "report_date" || !dmCaps.hasJoinedDdsDim) {
            throw new Error(`Для daily_account_snapshot + account_detail ожидалось dmReportDateCol='report_date', получено: ${JSON.stringify(dmCaps)}`);
          }
          const sqlDmBetween = generateSqlTemplate(dmAndDdsDims, {
            catalogData,
            baseTableKey: "dm.core.daily_account_snapshot",
            enableDmReportDateSlice: true,
            filterIsActiveOnly: true
          });
          if (!sqlDmBetween.includes("JOIN dm.ext_dds.account_detail ad")) {
            throw new Error(`В кросс-базовом запросе dm+dds ожидался dm.ext_dds.account_detail!\n${sqlDmBetween}`);
          }
          if (!sqlDmBetween.includes(`AND ${dmPlan.fromAlias}.report_date BETWEEN ad.dwh_start_date AND ad.dwh_end_date`)) {
            throw new Error(`Для присоединённого DDS-измерения ad ожидалось условие report_date BETWEEN!\n${sqlDmBetween}`);
          }
          if (sqlDmBetween.includes("is_active = true")) {
            throw new Error(`При активном enableDmReportDateSlice (BETWEEN) не должно одновременно добавляться is_active = true!\n${sqlDmBetween}`);
          }
          if (sqlDmBetween.includes("bpo.dwh_start_date") || sqlDmBetween.includes("bpo.is_active = true")) {
            throw new Error(`Для витрины dm (branch_performance_overview) не должны добавляться фильтры DDS-измерений!\n${sqlDmBetween}`);
          }
          if (sqlDmBetween.includes(`WHERE ${dmPlan.fromAlias}.is_active = true`)) {
            throw new Error(`Для витрины dm в FROM не должно добавляться WHERE is_active = true!\n${sqlDmBetween}`);
          }

          if (getDmReportDateColumn({ db: "dm", schema: "core", table: "account_card_overview" }, catalogData) !== null) {
            throw new Error("Для витрины dm без поля report_date getDmReportDateColumn должен возвращать null");
          }

          // 24. В самом теле SQL-запроса не должно быть инлайн-комментариев /* Связь из ... */ на строках ON —
          //     информация об источниках выводится только в нижнем комментарии под запросом
          if (sqlSameDb.includes("/* Связь из") || sqlDmBetween.includes("/* Связь из") || manualRefSql.includes("/* Прямая связь")) {
            throw new Error(`В строках ON не должно быть инлайн-комментариев источника связи!\n${sqlSameDb}`);
          }
          if (!sqlSameDb.includes("Использованные источники связей:") || !sqlDmBetween.includes("Использованные источники связей:")) {
            throw new Error("Нижний блок комментариев 'Использованные источники связей:' должен сохраняться под запросом");
          }

          console.log("✓ Чистый SELECT формируется без CTAS и без шапки");
          console.log("✓ Таблицы из одной БД dds остаются локальными (без ext_*)");
          console.log("✓ Автоматический переход dds.core -> dm.ext_dds при кросс-базовом запросе (dm + dds)");
          console.log("✓ Автоматический переход ods.core -> dds.ext_ods при кросс-базовом запросе (dds + ods)");
          console.log("✓ Соединения account_id и client_id определены корректно");
          console.log("✓ Умное ранжирование отдает приоритет чистым условиям без внешних зависимостей");
          console.log("✓ Ручной выбор источника связи (userSelectedSources) корректно активируется со строго чистым ключом");
          console.log("✓ Временные таблицы (tmp_*) полностью отфильтровываются из ранжирования и подсказок");
          console.log("✓ Технические поля (source_system_id, etl_process_id и др.) исключены из предложений JOIN");
          console.log("✓ Транзитивное связывание ключа в timeline_events через JOIN-цепочки работает корректно");
          console.log("✓ Выбор связей берёт строго чистые ключевые равенства без вариантов [исходное с фильтрами]");
          console.log("✓ Сквозная дедупликация колонок в финальном SELECT (Timeline Slicing) предотвращает SQL Error 42701");
          console.log("✓ Атрибутивный режим Timeline Slicing (выбор полей + Gaps & Islands + мосты + ARRAY_AGG uuid + коллизии) работает корректно");
          console.log("✓ Выбор конкретных полей в обычном режиме SELECT (включая ключи/тех. поля, алиасирование коллизий и пропуск пустых LEFT JOIN) работает корректно");
          console.log("✓ Пользовательские WHERE-фильтры таблиц (filtered_<alias> CTE) корректно работают в Timeline Slicing и обычном режиме");
          console.log("✓ Парсинг ON с балансом скобок (tsrange, внешние скобки) и поиск промежуточных таблиц-мостов (2-hop/CTE) работают корректно");
          console.log("✓ Фильтр is_active = true и исторические срезы BETWEEN (факты DDS и витрины DM с report_date) работают корректно");
          console.log("✓ Строки ON генерируются без инлайн-комментариев /* Связь из ... */ при сохранении блока внизу запроса");
          console.log("✓ ВСЕ ПРОВЕРКИ JOIN INFERENCE ПРОЙДЕНЫ УСПЕШНО");
          console.log("======================================================");
        }

        runTest();
