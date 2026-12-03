"""
Тест защиты от попадания SQL-скриптов и Column Lineage из другой базы данных (dds <-> dm).
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from generate_catalog import attach_sql_scripts, _extract_explicit_target_db, _extract_all_explicit_target_dbs
import lineage.table_lineage as tl_mod
import lineage.column_lineage as cl_mod
from lineage.table_lineage import compute_table_lineage
from lineage.column_lineage import compute_column_lineage


def _make_table(cols=("id",)):
    return {
        "type": "r",
        "description": "",
        "columns": [{"name": c, "type": "bigint", "description": "", "notnull": False} for c in cols],
        "lineage": {"upstream": set(), "downstream": set()},
        "column_lineage": {},
    }


def test_cross_db_script_and_lineage_protection():
    catalog = {
        "ods": {"core": {"src_tab": _make_table(("id", "ods_val"))}},
        "dds": {"core": {"shared_tbl": _make_table(("id", "val")), "dds_only_tbl": _make_table(("id", "val"))}},
        "dm": {"core": {"shared_tbl": _make_table(("id", "val"))}},
    }

    dds_shared_sql = "CREATE TABLE core.shared_tbl AS SELECT id, ods_val AS val FROM ext_ods.src_tab"
    dm_shared_sql = "CREATE TABLE core.shared_tbl AS SELECT id, val FROM ext_dds.shared_tbl"
    # Скрипт в dm для таблицы, которой НЕТ в dm, но есть одноименная в dds (не должен попасть в dds!)
    dm_orphan_sql = "CREATE TABLE core.dds_only_tbl AS SELECT id, 999 AS val FROM ext_dds.shared_tbl"
    # Скрипт в dds (свежий и старый дубль): свежий должен сохраниться, старый не должен перезаписать
    dds_only_fresh_sql = "CREATE TABLE dds.core.dds_only_tbl AS SELECT id, ods_val AS val FROM ext_ods.src_tab"
    dds_only_stale_sql = "CREATE TABLE dds.core.dds_only_tbl AS SELECT id, 0 AS val FROM ext_ods.src_tab"
    # Ошибочный скрипт в dds.sql_inventory, явно создающий таблицу в dm
    misplaced_sql = "CREATE TABLE dm.core.dds_only_tbl AS SELECT id, 123 AS val FROM ext_dds.shared_tbl"

    assert _extract_explicit_target_db("/* comment */\nCREATE TABLE dm.core.tbl AS SELECT 1") == "dm"
    assert _extract_explicit_target_db("CREATE TABLE core.tbl AS SELECT 1") == ""

    sql_data = [
        # Имитируем порядок после sql_loader.py (сначала dds от свежего к старому, затем dm)
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": dds_only_fresh_sql.replace("ext_ods.", "ods.core."),
            "raw_query": dds_only_fresh_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": dds_only_stale_sql.replace("ext_ods.", "ods.core."),
            "raw_query": dds_only_stale_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "shared_tbl",
            "query": dds_shared_sql.replace("ext_ods.", "ods.core."),
            "raw_query": dds_shared_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": misplaced_sql.replace("ext_dds.", "dds.core."),
            "raw_query": misplaced_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "shared_tbl",
            "query": dm_shared_sql.replace("ext_dds.", "dds.core."),
            "raw_query": dm_shared_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": dm_orphan_sql.replace("ext_dds.", "dds.core."),
            "raw_query": dm_orphan_sql,
            "updated_at": None,
        },
    ]

    attach_sql_scripts(catalog, sql_data)

    # 1. Каждая одноименная таблица получила строго свой скрипт
    assert "ext_ods.src_tab" in catalog["dds"]["core"]["shared_tbl"]["sql_script"]
    assert "ext_dds.shared_tbl" in catalog["dm"]["core"]["shared_tbl"]["sql_script"]

    # 2. В dds_only_tbl остался свежий скрипт dds, не затертый старым дублем, ошибочным dm.* или dm_orphan_sql
    dds_only_script = catalog["dds"]["core"]["dds_only_tbl"]["sql_script"]
    assert "ods_val AS val" in dds_only_script, f"Expected fresh dds script, got: {dds_only_script}"
    assert "999 AS val" not in dds_only_script, "dm orphan script leaked into dds!"
    assert "123 AS val" not in dds_only_script, "misplaced dm CREATE script leaked into dds!"
    assert "0 AS val" not in dds_only_script, "stale dds script overwrote fresh script!"

    # 3. Проверяем защиту в случае, когда у dds_only_tbl вообще нет скрипта в dds, а в dm есть одноименный
    catalog_no_dds_script = {
        "dds": {"core": {"dds_only_tbl": _make_table(("id", "val"))}},
        "dm": {"core": {}},
    }
    attach_sql_scripts(catalog_no_dds_script, [
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": dm_orphan_sql.replace("ext_dds.", "dds.core."),
            "raw_query": dm_orphan_sql,
            "updated_at": None,
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": misplaced_sql.replace("ext_dds.", "dds.core."),
            "raw_query": misplaced_sql,
            "updated_at": None,
        },
    ])
    assert "sql_script" not in catalog_no_dds_script["dds"]["core"]["dds_only_tbl"], \
        "dds table must NOT receive script from dm!"

    # 4. Проверяем column_lineage: скрипт из dm (для отсутствующей в dm таблицы) не должен попадать в dds
    compute_column_lineage(catalog_no_dds_script, [
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "dds_only_tbl",
            "query": dm_orphan_sql.replace("ext_dds.", "dds.core."),
            "raw_query": dm_orphan_sql,
        }
    ])
    assert catalog_no_dds_script["dds"]["core"]["dds_only_tbl"]["column_lineage"] == {}, \
        "dm column_lineage leaked into dds table!"

    # 5. Проверяем UNLOGGED TABLE, SELECT INTO и многоинструкционные скрипты
    assert _extract_explicit_target_db("CREATE UNLOGGED TABLE dm.core.tbl AS SELECT 1") == "dm"
    assert _extract_explicit_target_db("SELECT 1+1 INTO dm.core.tbl") == "dm"
    assert _extract_all_explicit_target_dbs("CREATE TABLE tmp_x AS SELECT 1; CREATE TABLE dm.core.tbl AS SELECT 1+1;") == ["dm"]

    catalog_unlogged = {"dds": {"core": {"financial_account": _make_table(("id",))}}, "dm": {"core": {}}}
    attach_sql_scripts(catalog_unlogged, [
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "financial_account",
            "query": "CREATE UNLOGGED TABLE dm.core.financial_account AS SELECT 1+1;",
            "raw_query": "CREATE UNLOGGED TABLE dm.core.financial_account AS SELECT 1+1;",
        },
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "financial_account",
            "query": "SELECT 1+1 INTO dm.core.financial_account;",
            "raw_query": "SELECT 1+1 INTO dm.core.financial_account;",
        },
    ])
    assert "sql_script" not in catalog_unlogged["dds"]["core"]["financial_account"], \
        "UNLOGGED/SELECT INTO dm.* leaked into dds!"

    # 6. Регрессионный тест производительности: отсутствие квадратичного ReDoS на больших CTE-скриптах
    import time
    ctes = ",\n".join(
        f"cte_{i} AS (SELECT col_1, col_2 FROM ods.core.src_tab WHERE col_1 IS NOT NULL)"
        for i in range(70)
    )
    big_sql = "CREATE TABLE dds.core.big_tbl AS\nWITH " + ctes + "\nSELECT * FROM cte_69;"
    while len(big_sql) < 95000:
        big_sql += "\nUNION ALL\nSELECT col_1, col_2 FROM cte_1"
    t0 = time.perf_counter()
    extracted = _extract_all_explicit_target_dbs(big_sql)
    elapsed = time.perf_counter() - t0
    assert extracted == ["dds"], f"Unexpected extracted DBs: {extracted}"
    assert elapsed < 0.2, f"Performance regression in _extract_all_explicit_target_dbs: {elapsed:.3f}s"

    print(f"✓ Тест test_cross_db_script_protection успешно пройден! (95KB CTE extract: {elapsed * 1000:.2f} мс)")


def test_pre_ast_filtering_skips_parse_one():
    """Проверяет, что несуществующие цели, public, чистый SELECT (в table_lineage) и конфликты БД не вызывают sqlglot.parse_one."""
    catalog = {
        "ods": {"core": {"src_tab": _make_table(("id", "ods_val"))}},
        "dds": {
            "core": {"live_tbl": _make_table(("id", "val"))},
            "public": {"ignored_tbl": _make_table(("id", "val"))},
        },
        "dm": {"core": {"live_mart": _make_table(("id", "val"))}},
    }

    skipped_queries = [
        # 1. Несуществующая таблица в SQL и метаданных
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "deleted_tbl",
            "query": "CREATE TABLE dds.core.deleted_tbl AS SELECT id, ods_val AS val FROM ods.core.src_tab",
        },
        # 2. Таблица системной схемы public (не индексируется в lookup)
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "public",
            "target_table": "ignored_tbl",
            "query": "INSERT INTO public.ignored_tbl SELECT id, ods_val FROM ods.core.src_tab",
        },
        # 3. Межбазовый конфликт: скрипт из dds пытается создать таблицу в ods
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "src_tab",
            "query": "CREATE TABLE ods.core.src_tab AS SELECT id, 1 AS ods_val FROM ods.core.src_tab",
        },
        # 4. Чистый SELECT для отсутствующей таблицы
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "missing_select_tbl",
            "query": "SELECT id, ods_val AS val FROM ods.core.src_tab",
        },
    ]

    valid_queries = [
        # Валидный INSERT c предшествующим temp CREATE TABLE
        {
            "source": "public.sql_inventory",
            "db_name": "dds",
            "target_schema": "core",
            "target_table": "live_tbl",
            "query": "CREATE TABLE pg_temp.tmp_stage AS SELECT 1; CREATE TABLE dds.core.live_tbl AS SELECT id, 'INSERT INTO ods.core.src_tab' AS val FROM ods.core.src_tab;",
        },
        # Чистый SELECT с существующей мета-целью (валиден для column_lineage, пропускается до AST в table_lineage)
        {
            "source": "public.sql_inventory",
            "db_name": "dm",
            "target_schema": "core",
            "target_table": "live_mart",
            "query": "SELECT id, val FROM dds.core.live_tbl",
        },
    ]

    orig_tl_parse_one = tl_mod.sqlglot.parse_one
    orig_cl_parse_one = cl_mod.sqlglot.parse_one
    tl_calls = 0
    cl_calls = 0

    def spy_tl_parse_one(*args, **kwargs):
        nonlocal tl_calls
        tl_calls += 1
        return orig_tl_parse_one(*args, **kwargs)

    def spy_cl_parse_one(*args, **kwargs):
        nonlocal cl_calls
        cl_calls += 1
        return orig_cl_parse_one(*args, **kwargs)

    try:
        # Проверяем, что для 4 мусорных запросов parse_one НЕ вызывается ни в table_lineage, ни в column_lineage
        tl_mod.sqlglot.parse_one = spy_tl_parse_one
        cl_mod.sqlglot.parse_one = spy_cl_parse_one

        compute_table_lineage(catalog, skipped_queries)
        assert tl_calls == 0, f"Ожидалось 0 вызовов parse_one в table_lineage для пропущенных запросов, получено: {tl_calls}"

        compute_column_lineage(catalog, skipped_queries)
        assert cl_calls == 0, f"Ожидалось 0 вызовов parse_one в column_lineage для пропущенных запросов, получено: {cl_calls}"

        # Проверяем чистый SELECT на live_mart: table_lineage не тратит parse_one (т.к. нет CREATE/INSERT),
        # а column_lineage успешно строит происхождение колонок!
        tl_calls = 0
        compute_table_lineage(catalog, [valid_queries[1]])
        assert tl_calls == 0, f"table_lineage не должен парсить чистый SELECT без CREATE/INSERT! Вызовов: {tl_calls}"

        # Проверяем валидные сценарии (строковый литерал 'INSERT INTO ods.core.src_tab' НЕ ломает валидный CREATE)
        # Также проверяем _analyze_single_query_lineage напрямую с подсчётом вызовов в этом процессе
        orig_workers_cpu = cl_mod.os.cpu_count
        cl_mod.os.cpu_count = lambda: 1  # однопоточный режим, чтобы spy в текущем процессе посчитал реальные вызовы
        try:
            cl_calls = 0
            compute_column_lineage(catalog, [valid_queries[1]])
            assert cl_calls > 0, "column_lineage обязан распарсить валидный SELECT для существующей таблицы live_mart"
            assert "dds.core.live_tbl" in [
                s["source_table"] for s in catalog["dm"]["core"]["live_mart"]["column_lineage"]["val"]["sources"]
            ], "Lineage для live_mart из SELECT не построился!"

            # Литерал 'INSERT INTO ods.core.src_tab' внутри SELECT не должен триггерить межбазовый конфликт
            cl_mod._init_column_lineage_worker(
                {"ods.core.src_tab": ("ods", "core", "src_tab"), "dds.core.live_tbl": ("dds", "core", "live_tbl")},
                {}, "", {"ods.core.src_tab": ["id", "ods_val"], "dds.core.live_tbl": ["id", "val"]}
            )
            t_res, col_lin, warn = cl_mod._analyze_single_query_lineage({
                "db_name": "dds",
                "target_schema": "core",
                "target_table": "live_tbl",
                "query": "CREATE TABLE dds.core.live_tbl AS SELECT id, 'INSERT INTO ods.core.src_tab' AS val FROM ods.core.src_tab",
            })
            assert warn is None and t_res == "dds.core.live_tbl" and "val" in col_lin, \
                f"Строковый литерал не должен срабатывать как межбазовый конфликт! warn={warn}"
        finally:
            cl_mod.os.cpu_count = orig_workers_cpu
    finally:
        tl_mod.sqlglot.parse_one = orig_tl_parse_one
        cl_mod.sqlglot.parse_one = orig_cl_parse_one

    print("✓ Тест test_pre_ast_filtering_skips_parse_one успешно пройден!")


if __name__ == "__main__":
    test_cross_db_script_and_lineage_protection()
    test_pre_ast_filtering_skips_parse_one()
