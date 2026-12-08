"""
MODULE: sql_loader.py
ROLE: Загрузка SQL-кода из надежных источников для анализа lineage и отображения скриптов.
INPUT: Подключение к БД
OUTPUT: list[dict] с SQL запросами
DATA STRUCTURE: [{"source": ..., "target_schema": ..., "target_table": ..., "query": ...}]
USED BY: generate_catalog.py
DEPENDENCIES: db.py

Источники:
  - public.sql_inventory в БД dds и dm (скрипты трансформаций CTAS/INSERT)
  - pg_views в каждой из трёх баз (ods, dds, dm) — системные вьюхи

Нормализация foreign tables (двухуровневая):
  Postgres не поддерживает кросс-базные запросы, поэтому сделаны foreign tables.

  Уровень 1 — жёсткий маппинг (приоритет, существующие схемы):
    ext_ods.*  → ods.core.*
    ext_dds.*  → dds.core.*
    ext_calc.* → dds.calc.*

  Уровень 2 — динамический fallback (для новых/нестандартных схем):
    Если ext_X не попал в жёсткий маппинг:
      ext_X.table → [бд_на_слой_ниже].X.table
    Иерархия слоёв: dm → dds → ods
    Примеры (скрипт в dm):
      ext_staging.orders → dds.staging.orders
    Примеры (скрипт в dds):
      ext_landing.customers → ods.landing.customers

  Если имя таблицы начинается с v_ — объект трактуется как view (type hint, не влияет на SQL).
"""

import re
from db import get_connection


# Базы данных, в которых есть public.sql_inventory
_SQL_INVENTORY_DBS = ["dds", "dm"]

# Базы данных, из которых берём pg_views
_PG_VIEWS_DBS = ["ods", "dds", "dm"]

# Схемы views, которые нас интересуют в каждой базе
_VIEWS_SCHEMAS = ["core", "ods", "dds", "dm"]

# Маппинг foreign-table схем → реальные (db, schema)
# ext_ods → ods.core,  ext_dds → dds.core,  ext_calc → dds.calc
_FOREIGN_SCHEMA_MAP = {
    "ext_ods":  ("ods", "core"),
    "ext_dds":  ("dds", "core"),
    "ext_calc": ("dds", "calc"),
}

# Иерархия слоёв для динамического fallback: db → бд на слой ниже
_LAYER_BELOW = {
    "dm":  "dds",
    "dds": "ods",
}

# Системные команды создания/удаления расширений (не являются трансформациями данных)
_IS_PURE_EXTENSION_REGEX = re.compile(
    r'^\s*(?:--[^\r\n]*(?:\r?\n|\Z)\s*)*(?:CREATE|DROP)\s+EXTENSION\b[^;]*;?\s*$',
    re.IGNORECASE
)

_EXTENSION_STMT_REGEX = re.compile(
    r'(?:^|;)\s*(?:--[^\r\n]*(?:\r?\n|\Z)\s*)*(?:CREATE|DROP)\s+EXTENSION\b[^;]*;?',
    re.IGNORECASE
)

# Анонимные PL/pgSQL-блоки DO $...$ (не являются трансформациями таблиц для lineage)
_IS_PURE_DO_BLOCK_REGEX = re.compile(
    r'^(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*DO\b(?:\s+LANGUAGE\s+\w+)?\s*(\$[A-Za-z0-9_]*\$).*?\1(?:\s+LANGUAGE\s+\w+)?\s*;?(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*$',
    re.IGNORECASE | re.DOTALL
)

_DO_BLOCK_STMT_REGEX = re.compile(
    r'(?:^|(?<=;))(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*DO\b(?:\s+LANGUAGE\s+\w+)?\s*(\$[A-Za-z0-9_]*\$).*?\1(?:\s+LANGUAGE\s+\w+)?\s*;?',
    re.IGNORECASE | re.DOTALL
)

# Чистые DDL/служебные команды очистки или сессии (не являются трансформациями данных)
_IS_PURE_DROP_TRUNCATE_SET_REGEX = re.compile(
    r'^(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*(?:DROP\s+(?:TEMPORARY\s+|TEMP\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)|TRUNCATE(?:\s+TABLE)?|SET\s+)\b[^;]*;?(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*$',
    re.IGNORECASE
)

# Инструкции DROP / TRUNCATE / SET внутри комплексных скриптов (отсекаются для lineage)
_DROP_TRUNCATE_SET_STMT_REGEX = re.compile(
    r'(?:^|(?<=;))\s*(?:--[^\r\n]*(?:\r?\n|\Z)|/\*[\s\S]*?\*/|\s)*(?:DROP\s+(?:TEMPORARY\s+|TEMP\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)|TRUNCATE(?:\s+TABLE)?|SET\s+)\b[^;]*;?',
    re.IGNORECASE
)


def _normalize_foreign_tables(sql: str, db_name: str = "") -> str:
    """
    Заменяет ссылки на foreign tables в тексте SQL на реальные таблицы.

    Уровень 1 — жёсткий маппинг (приоритет):
      ext_ods.table_name       →  ods.core.table_name
      db.ext_ods.table_name    →  ods.core.table_name  (с явным db-префиксом)
      ext_dds.table_name       →  dds.core.table_name
      ext_calc.table_name      →  dds.calc.table_name

    Уровень 2 — динамический fallback для неизвестных ext_* схем:
      Если ext_X не совпал с жёстким маппингом, применяется правило:
        ext_X.table → [слой_ниже_db_name].X.table
      Иерархия: dm → dds → ods
      Применяется только если db_name передан и входит в _LAYER_BELOW.
    """
    # Уровень 1: жёсткий маппинг
    for foreign_schema, (real_db, real_schema) in _FOREIGN_SCHEMA_MAP.items():
        replacement = f'{real_db}.{real_schema}.'

        # Вариант A: ext_schema.table (без db-префикса)
        pattern_a = re.compile(
            rf'(?<![.\w]){re.escape(foreign_schema)}\.',
            re.IGNORECASE
        )
        sql = pattern_a.sub(replacement, sql)

        # Вариант B: db.ext_schema.table (с явным db-префиксом, напр. dds.ext_ods.table)
        # Lookbehind не позволяет захватить ext_schema в этом случае через паттерн A,
        # поэтому явно матчим «\w+.ext_schema.» и заменяем всё целиком.
        pattern_b = re.compile(
            rf'(?<![.\w])\w+\.{re.escape(foreign_schema)}\.',
            re.IGNORECASE
        )
        sql = pattern_b.sub(replacement, sql)

    # Уровень 2: динамический fallback для оставшихся ext_* схем
    lower_db = _LAYER_BELOW.get(db_name, "")
    if lower_db:
        # Вариант A: ext_X.table
        fallback_pattern_a = re.compile(
            r'(?<![.\w])ext_(\w+)\.',
            re.IGNORECASE
        )
        sql = fallback_pattern_a.sub(
            lambda m: f'{lower_db}.{m.group(1)}.',
            sql
        )

        # Вариант B: db.ext_X.table (с явным db-префиксом)
        fallback_pattern_b = re.compile(
            r'(?<![.\w])\w+\.ext_(\w+)\.',
            re.IGNORECASE
        )
        sql = fallback_pattern_b.sub(
            lambda m: f'{lower_db}.{m.group(1)}.',
            sql
        )

    return sql


def _build_inventory_exists_filter(db_name: str, target_schemas: list[str] | None = None) -> tuple[str, tuple]:
    """
    Формирует SQL-условие EXISTS для отбора из public.sql_inventory только тех записей,
    чьи целевые таблицы/представления реально существуют в текущей БД (pg_class + pg_namespace).
    """
    clean_tbl_expr = "btrim(lower(replace(COALESCE(i.target_table, ''), '\"', '')), '. ')"
    parts_expr = f"string_to_array({clean_tbl_expr}, '.')"
    len_expr = f"array_length({parts_expr}, 1)"
    clean_schema_expr = "NULLIF(btrim(lower(replace(COALESCE(i.target_schema, ''), '\"', ''))), '')"
    resolved_schema_expr = (
        f"COALESCE({clean_schema_expr}, "
        f"CASE WHEN {len_expr} >= 2 THEN ({parts_expr})[{len_expr} - 1] ELSE NULL END)"
    )
    resolved_table_expr = f"({parts_expr})[{len_expr}]"

    if target_schemas:
        nsp_filter = "n.nspname = ANY(%s)"
        params: tuple = (db_name.lower(), list(target_schemas))
    else:
        nsp_filter = "n.nspname NOT IN ('information_schema', 'pg_catalog')"
        params = (db_name.lower(),)

    where_sql = f"""
        NULLIF({clean_tbl_expr}, '') IS NOT NULL
        AND ({len_expr} < 3 OR ({parts_expr})[{len_expr} - 2] = %s)
        AND EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'v', 'm', 'p')
              AND {nsp_filter}
              AND lower(n.nspname) = {resolved_schema_expr}
              AND lower(c.relname) = {resolved_table_expr}
        )
    """

    return where_sql, params


def load_sql_transformations(config: dict) -> list[dict]:
    """
    Загружает скрипты трансформации данных из двух источников:
      1. public.sql_inventory — из баз dds и dm
      2. pg_views             — из баз ods, dds, dm

    В обоих случаях ссылки на foreign tables нормализуются:
      ext_ods.* → ods.core.*
      ext_dds.* → dds.core.*
    """
    results = []

    # ── 1. public.sql_inventory ────────────────────────────────────────────────
    for db_name in _SQL_INVENTORY_DBS:
        if db_name not in config.get("databases", []):
            continue
        conn = None
        try:
            conn = get_connection(config, db_name)
            cursor = conn.cursor()
            # Проверяем наличие колонки created_by для обратной совместимости
            cursor.execute("""
                SELECT column_name 
                FROM information_schema.columns 
                WHERE table_schema = 'public' 
                  AND table_name = 'sql_inventory' 
                  AND column_name = 'created_by'
            """)
            has_created_by = bool(cursor.fetchone())

            cols = "i.target_schema, i.target_table, i.query_text, i.updated_at"
            if has_created_by:
                cols += ", i.created_by"

            where_sql, where_params = _build_inventory_exists_filter(
                db_name,
                config.get("schemas", []),
            )

            cursor.execute(
                f"""
                SELECT {cols}
                FROM public.sql_inventory i
                WHERE {where_sql}
                ORDER BY i.updated_at DESC NULLS LAST
                """,
                where_params,
            )
            rows = cursor.fetchall()
            print(f"   - [sql_inventory/{db_name}] Загружено {len(rows)} запросов")
            for row in rows:
                target_schema = row[0]
                target_table  = row[1]
                raw_query     = row[2] or ""
                updated_at    = row[3]
                created_by    = row[4] if has_created_by else None
                # Пропускаем чисто системные команды (CREATE/DROP EXTENSION), PL/pgSQL блоки DO $...$ и чисто DROP/TRUNCATE/SET
                is_pure_ext  = "EXTENSION" in raw_query.upper() and bool(_IS_PURE_EXTENSION_REGEX.match(raw_query))
                is_pure_do   = "DO" in raw_query.upper() and bool(_IS_PURE_DO_BLOCK_REGEX.match(raw_query))
                is_pure_drop = bool(re.search(r'\b(DROP|TRUNCATE|SET)\b', raw_query, re.IGNORECASE)) and bool(_IS_PURE_DROP_TRUNCATE_SET_REGEX.match(raw_query))
                if is_pure_ext or is_pure_do or is_pure_drop:
                    continue
                query         = _normalize_foreign_tables(raw_query, db_name)
                # Если в комплексном скрипте есть преамбула EXTENSION, отсекаем её из query для lineage
                if "EXTENSION" in query.upper():
                    query = _EXTENSION_STMT_REGEX.sub(';', query).strip(' ;\n\r\t')
                    if not query:
                        continue
                # Если в комплексном скрипте есть PL/pgSQL блок DO $...$, отсекаем его из query для lineage
                if re.search(r'\bDO\b', query, re.IGNORECASE):
                    query = _DO_BLOCK_STMT_REGEX.sub('', query).strip(' ;\n\r\t')
                    if not query:
                        continue
                # Если в комплексном скрипте есть преамбула DROP / TRUNCATE / SET, отсекаем её из query для lineage
                if re.search(r'\b(DROP|TRUNCATE|SET)\b', query, re.IGNORECASE):
                    query = _DROP_TRUNCATE_SET_STMT_REGEX.sub('', query).strip(' ;\n\r\t')
                    if not query:
                        continue
                results.append({
                    "source":        "public.sql_inventory",
                    "db_name":       db_name,
                    "target_schema": target_schema,
                    "target_table":  target_table,
                    "query":         query,
                    "raw_query":     raw_query,
                    "updated_at":    updated_at,
                    "created_by":    created_by,
                })
        except Exception as e:
            print(f"   - [Warning] sql_inventory в БД '{db_name}': {e}")
        finally:
            if conn:
                conn.close()

    # ── 2. pg_views ────────────────────────────────────────────────────────────
    for db_name in _PG_VIEWS_DBS:
        if db_name not in config.get("databases", []):
            continue
        conn = None
        try:
            conn = get_connection(config, db_name)
            cursor = conn.cursor()
            # Формируем строку вида  'core','ods','dds','dm'
            schemas_literal = ",".join(f"'{s}'" for s in _VIEWS_SCHEMAS)
            cursor.execute(f"""
                SELECT schemaname, viewname,
                       'CREATE OR REPLACE VIEW ' || schemaname || '.' || viewname
                       || ' AS ' || definition AS full_sql
                FROM pg_views
                WHERE schemaname IN ({schemas_literal})
            """)
            rows = cursor.fetchall()
            print(f"   - [pg_views/{db_name}] Загружено {len(rows)} вьюх")
            for row in rows:
                schema_name = row[0]
                view_name   = row[1]
                raw_sql     = row[2] or ""
                full_sql    = _normalize_foreign_tables(raw_sql, db_name)
                results.append({
                    "source":        "pg_views",
                    "db_name":       db_name,
                    "target_schema": schema_name,
                    "target_table":  view_name,
                    "query":         full_sql,
                    "raw_query":     raw_sql,
                })
        except Exception as e:
            print(f"   - [Warning] pg_views в БД '{db_name}': {e}")
        finally:
            if conn:
                conn.close()

    print(f"   - Итого загружено SQL-записей: {len(results)}")
    return results
