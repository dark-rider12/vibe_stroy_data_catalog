"""
MODULE: table_lineage.py
ROLE: Построение связей между таблицами на основе SQL.
"""

import re
import sqlglot
from sqlglot import exp

# Маппинг foreign-table схем → реальные (db, schema).
# Нормализация выполняется в sql_loader.py на уровне текста запроса,
# но _get_table_id может встретить ext_* в уже распарсенном AST,
# если sqlglot заметил остатки или если скрипт пришёл напрямую.
_FOREIGN_SCHEMA_MAP = {
    "ext_ods":  ("ods", "core"),
    "ext_dds":  ("dds", "core"),
    "ext_calc": ("dds", "calc"),
}

_DOLLAR_TAG_RE = re.compile(r"\$([a-zA-Z0-9_]*)\$")

_CREATE_TARGET_RE = re.compile(
    r'\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNLOGGED\s+)?(?:MATERIALIZED\s+)?(?:TABLE|VIEW)\s+'
    r'(?:IF\s+NOT\s+EXISTS\s+)?([\w"]+\.[\w"]+\.[\w"]+)',
    re.IGNORECASE,
)
_INTO_TARGET_RE = re.compile(
    r'\bINTO\s+(?:UNLOGGED\s+|TEMP\s+|TEMPORARY\s+)?(?:TABLE\s+)?([\w"]+\.[\w"]+\.[\w"]+)',
    re.IGNORECASE,
)
_CREATE_TARGET_IDENT_RE = re.compile(
    r'\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNLOGGED\s+)?(?:MATERIALIZED\s+)?(?:(?:LOCAL|GLOBAL)\s+)?'
    r'(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w"]+(?:\.[\w"]+){0,2})',
    re.IGNORECASE,
)
_INSERT_TARGET_IDENT_RE = re.compile(
    r'\bINSERT\s+INTO\s+([\w"]+(?:\.[\w"]+){0,2})',
    re.IGNORECASE,
)


def _strip_sql_comments(sql: str, *, strip_literals: bool = False) -> str:
    """
    Удаляет однострочные (--) и многострочные (/* */) комментарии из SQL,
    поддерживает вложенные блочные комментарии PostgreSQL (/* ... /* ... */ ... */)
    и удаляет осиротевшие маркеры '*/', сохраняя строковые литералы и структуру строк.
    При strip_literals=True дополнительно очищает содержимое строковых литералов ('...' и $tag$...$tag$)
    для безопасного быстрого regex-сканирования заголовков.
    """
    if not sql:
        return ""
    has_comments = ("--" in sql) or ("/*" in sql) or ("*/" in sql)
    has_literals = strip_literals and (("'" in sql) or ("$" in sql))
    if not has_comments and not has_literals:
        return sql

    result = []
    i = 0
    length = len(sql)
    in_single_quote = False
    in_double_quote = False
    in_dollar_quote = False
    dollar_tag = ""
    in_line_comment = False
    block_comment_depth = 0

    while i < length:
        char = sql[i]
        next_char = sql[i + 1] if i + 1 < length else ""

        # Внутри строчного комментария --
        if in_line_comment:
            if char in "\r\n":
                in_line_comment = False
                result.append(char)
            i += 1
            continue

        # Внутри блочного комментария /* ... */ (с учётом вложенности в PostgreSQL)
        if block_comment_depth > 0:
            if char == "/" and next_char == "*":
                block_comment_depth += 1
                i += 2
            elif char == "*" and next_char == "/":
                block_comment_depth -= 1
                i += 2
            else:
                if char in "\r\n":
                    result.append(char)
                i += 1
            continue

        # Проверка dollar-quoted strings: $tag$...$tag$ или $$...$$
        if not in_single_quote and not in_double_quote and not in_dollar_quote:
            if char == "$":
                m = _DOLLAR_TAG_RE.match(sql, i)
                if m:
                    dollar_tag = m.group(0)
                    in_dollar_quote = True
                    result.append("''" if strip_literals else dollar_tag)
                    i += len(dollar_tag)
                    continue
        elif in_dollar_quote:
            if sql.startswith(dollar_tag, i):
                if not strip_literals:
                    result.append(dollar_tag)
                i += len(dollar_tag)
                in_dollar_quote = False
                dollar_tag = ""
                continue
            if strip_literals:
                if char in "\r\n":
                    result.append(char)
            else:
                result.append(char)
            i += 1
            continue

        # Начало/конец комментариев (вне строк)
        if not in_single_quote and not in_double_quote and not in_dollar_quote:
            if char == "-" and next_char == "-":
                in_line_comment = True
                i += 2
                continue
            if char == "/" and next_char == "*":
                block_comment_depth = 1
                i += 2
                continue
            if char == "*" and next_char == "/":
                # Осиротевший закрывающий маркер '*/' (например, когда '/*' был закомментирован '-- /*')
                i += 2
                continue

        # Внутри '...' при strip_literals=True не копируем содержимое литерала
        if in_single_quote and strip_literals:
            if char == "'" and next_char == "'":
                i += 2
                continue
            if char == "'":
                in_single_quote = False
                result.append("'")
            elif char in "\r\n":
                result.append(char)
            i += 1
            continue

        result.append(char)

        # Обработка строк в одинарных кавычках
        if char == "'" and not in_double_quote and not in_dollar_quote:
            if in_single_quote and next_char == "'":
                result.append(next_char)
                i += 2
                continue
            in_single_quote = not in_single_quote
        # Обработка строк в двойных кавычках
        elif char == '"' and not in_single_quote and not in_dollar_quote:
            if in_double_quote and next_char == '"':
                result.append(next_char)
                i += 2
                continue
            in_double_quote = not in_double_quote

        i += 1

    return "".join(result)


def _extract_all_explicit_target_dbs_from_clean(cleaned_sql: str) -> list[str]:
    """
    Линейно (O(N)) извлекает явные db-префиксы из целевых 3-составных инструкций
    (CREATE [UNLOGGED] TABLE/VIEW, INSERT INTO, SELECT ... INTO) из SQL без комментариев.
    """
    if not cleaned_sql:
        return []
    upper = cleaned_sql.upper()
    matches: list[tuple[int, str]] = []
    if "CREATE" in upper:
        for m in _CREATE_TARGET_RE.finditer(cleaned_sql):
            parts = m.group(1).replace('"', '').split('.')
            if len(parts) == 3:
                db_part = parts[0].lower()
                if db_part and db_part != "pg_temp":
                    matches.append((m.start(), db_part))
    if "INTO" in upper:
        for m in _INTO_TARGET_RE.finditer(cleaned_sql):
            parts = m.group(1).replace('"', '').split('.')
            if len(parts) == 3:
                db_part = parts[0].lower()
                if db_part and db_part != "pg_temp":
                    matches.append((m.start(), db_part))
    matches.sort(key=lambda x: x[0])
    seen: list[str] = []
    for _, db_part in matches:
        if db_part not in seen:
            seen.append(db_part)
    return seen


def _extract_all_explicit_target_dbs(script: str) -> list[str]:
    """
    Извлекает все явные db-префиксы из целевых инструкций SQL (после снятия комментариев).
    """
    if not script:
        return []
    cleaned = _strip_sql_comments(script)
    return _extract_all_explicit_target_dbs_from_clean(cleaned)


def _resolve_target_id_text(raw_ident: str, default_db: str = "") -> str:
    """
    Текстовый аналог _get_table_id(exp.Table, default_db) для быстрой предфильтрации до AST.
    """
    if not raw_ident:
        return ""
    parts = [p.strip().strip('"').lower() for p in raw_ident.split('.') if p.strip().strip('"')]
    if not parts:
        return ""

    db = ""
    schema = ""
    name = parts[-1]
    if len(parts) >= 3:
        db, schema, name = parts[-3], parts[-2], parts[-1]
    elif len(parts) == 2:
        schema, name = parts[0], parts[1]

    if schema in _FOREIGN_SCHEMA_MAP:
        db, schema = _FOREIGN_SCHEMA_MAP[schema]
    elif db in _FOREIGN_SCHEMA_MAP:
        db, schema = _FOREIGN_SCHEMA_MAP[db]

    if not db:
        if schema in ("ods", "dds", "dm"):
            db = schema
            schema = ""
        else:
            db = default_db

    if not schema:
        return f"{db}.{name}" if db else name
    return f"{db}.{schema}.{name}"


def _build_lookup_meta(lookup: dict) -> dict:
    """Строит индексы по lookup для быстрого резолвинга fallback-имён таблиц."""
    known_dbs = set()
    by_db_table = {}
    by_schema_table = {}
    by_table = {}
    for full_key in lookup.keys():
        parts = full_key.split('.')
        if len(parts) != 3:
            continue
        db_k, schema_k, tbl_k = parts
        known_dbs.add(db_k)
        by_db_table.setdefault((db_k, tbl_k), []).append(full_key)
        by_schema_table.setdefault((schema_k, tbl_k), []).append(full_key)
        by_table.setdefault(tbl_k, []).append(full_key)
    return {
        "known_dbs": known_dbs,
        "by_db_table": by_db_table,
        "by_schema_table": by_schema_table,
        "by_table": by_table,
    }


def _meta_target_resolves_in_lookup(item: dict, default_db: str, lookup: dict, lookup_meta: dict) -> bool:
    """Проверяет, может ли целевая таблица из метаданных item сопоставиться с lookup."""
    item_db = (item.get("db_name") or "").strip().lower().replace('"', '')
    eff_db = item_db or default_db
    item_schema = (item.get("target_schema") or "").strip().lower().replace('"', '')
    item_tbl = (item.get("target_table") or "").strip().lower().replace('"', '')
    if not item_tbl:
        return False

    if "." in item_tbl:
        tbl_parts = [p for p in item_tbl.split(".") if p]
        if not item_schema and len(tbl_parts) >= 2:
            item_schema = tbl_parts[-2].lower()
        item_tbl_name = tbl_parts[-1].lower()
    else:
        item_tbl_name = item_tbl

    if item_schema and item_tbl_name:
        if f"{eff_db}.{item_schema}.{item_tbl_name}" in lookup:
            return True
        if not item_db and len(lookup_meta["by_schema_table"].get((item_schema, item_tbl_name), [])) == 1:
            return True

    if item_tbl_name and eff_db:
        if len(lookup_meta["by_db_table"].get((eff_db, item_tbl_name), [])) == 1:
            return True

    if item_tbl_name and not item_db:
        if len(lookup_meta["by_table"].get(item_tbl_name, [])) == 1:
            return True

    return False


def _prefilter_query_before_ast(
    item: dict,
    sql_clean: str,
    lookup: dict,
    lookup_meta: dict,
    *,
    require_dml_ddl: bool = False,
    allow_meta_fallback: bool = False,
) -> tuple[bool, str | None]:
    """
    Быстрая проверка целевой таблицы и конфликтов БД ДО тяжёлого разбора через sqlglot.parse_one.
    Возвращает (should_skip, optional_warning).
    Консервативна: при сомнительном синтаксисе заголовка не отбрасывает запрос.
    """
    if not sql_clean:
        return (True, None)

    item_db = (item.get("db_name") or "").strip().lower().replace('"', '')
    default_db = (item.get("db_name") or "dwh").strip().lower().replace('"', '') or "dwh"
    known_dbs = lookup_meta["known_dbs"]

    scan_sql = _strip_sql_comments(sql_clean, strip_literals=True) if ("'" in sql_clean or "$" in sql_clean) else sql_clean
    scan_upper = scan_sql.upper()

    # 1. Межбазовый конфликт по явной 3-составной целевой инструкции (до parse_one)
    if item_db and ("CREATE" in scan_upper or "INTO" in scan_upper):
        explicit_dbs = _extract_all_explicit_target_dbs_from_clean(scan_sql)
        if explicit_dbs:
            first_db = explicit_dbs[0]
            if first_db != item_db and (not known_dbs or first_db in known_dbs or len(explicit_dbs) == 1):
                warn = (
                    f"   [Column Lineage Warning] Скрипт из БД '{item_db}' явно ссылается "
                    f"на целевую БД '{first_db}' — пропущен."
                )
                return (True, warn)

    has_create = "CREATE" in scan_upper
    has_insert = "INSERT" in scan_upper

    # 2. В table_lineage участвуют только CREATE / INSERT
    if require_dml_ddl and not (has_create or has_insert):
        return (True, None)

    # 3. Извлекаем цели из SQL-заголовков CREATE / INSERT INTO
    raw_idents = []
    if has_create:
        raw_idents.extend(m.group(1) for m in _CREATE_TARGET_IDENT_RE.finditer(scan_sql))
    if has_insert:
        raw_idents.extend(m.group(1) for m in _INSERT_TARGET_IDENT_RE.finditer(scan_sql))

    resolved_sql_targets = [_resolve_target_id_text(ident, default_db) for ident in raw_idents]
    resolved_sql_targets = [t for t in resolved_sql_targets if t]

    if not allow_meta_fallback:
        # Строгий режим table_lineage.py: цель определяется исключительно по CREATE/INSERT в SQL
        if resolved_sql_targets and not any(t in lookup for t in resolved_sql_targets):
            return (True, None)
        return (False, None)

    # Режим column_lineage.py: проверяем и SQL-заголовки, и fallback по метаданным item
    sql_matches_lookup = any(
        (t in lookup) and (not item_db or t.split('.')[0] == item_db)
        for t in resolved_sql_targets
    )
    meta_matches_lookup = _meta_target_resolves_in_lookup(item, default_db, lookup, lookup_meta)

    if (has_create or has_insert) and not resolved_sql_targets:
        # Нетипичный синтаксис CREATE/INSERT, который не разобрал regex — отдаём в sqlglot
        return (False, None)

    if not sql_matches_lookup and not meta_matches_lookup:
        return (True, None)

    return (False, None)


def _get_table_id(table_exp, default_db: str = "") -> str:
    """
    Извлекает db.schema.table_name из узла sqlglot.exp.Table.

    Поддерживает три формата:
      table_name              → default_db.name  (fallback, только если нет db/schema)
      schema.table_name       → default_db.schema.table_name
      db.schema.table_name    → db.schema.table_name

    Нормализует foreign-table схемы:
      ext_ods.table → ods.core.table
      ext_dds.table → dds.core.table
    """
    if not table_exp:
        return ""
    if isinstance(table_exp, exp.Schema):
        table_exp = table_exp.this

    db     = (table_exp.catalog or "").lower()
    schema = (table_exp.db      or "").lower()
    name   = (table_exp.name    or "").lower()

    if not name:
        return ""

    # Нормализация foreign tables (на случай если sql_loader не успел)
    if schema in _FOREIGN_SCHEMA_MAP:
        real_db, real_schema = _FOREIGN_SCHEMA_MAP[schema]
        db     = real_db
        schema = real_schema
    elif db in _FOREIGN_SCHEMA_MAP:
        real_db, real_schema = _FOREIGN_SCHEMA_MAP[db]
        db     = real_db
        schema = real_schema

    if not db:
        # Если schema — это имя известной БД (ods, dds, dm), а catalog пуст (2-составное имя вида dm.table):
        # В Postgres нет каталогов, sqlglot помещает первое имя в schema (db).
        if schema in ("ods", "dds", "dm"):
            db = schema
            schema = ""
        else:
            db = default_db

    if not schema:
        # Только имя таблицы — не можем определить схему надёжно
        return f"{db}.{name}"

    return f"{db}.{schema}.{name}"

def compute_table_lineage(catalog: dict, sql_transformations: list[dict], existing_tables: set = None, source_system_map: dict = None) -> dict:
    """
    Строит граф зависимостей таблиц (table_lineage) с помощью sqlglot.
    """
    print(f"   - Анализ {len(sql_transformations)} запросов для table lineage...")
    
    # Инициализация словаря маппинга для case-insensitive поиска таблиц по каталогу
    lookup = {}
    
    # Инициализация пустой структуры lineage для всех таблиц в каталоге (кроме схемы public)
    for db_name, schemas in catalog.items():
        if db_name == "CorpusName": continue # skip metadata
        for schema_name, tables in schemas.items():
            # Пропускаем таблицы схемы public из lineage (они технические)
            if schema_name == 'public':
                continue
            for table_name, table_obj in tables.items():
                # Убеждаемся, что внутри множества для накопления данных
                if "lineage" not in table_obj:
                    table_obj["lineage"] = {"upstream": set(), "downstream": set()}
                else:
                    # Если уже есть (из метадаты), конвертируем в set если это list
                    if isinstance(table_obj["lineage"]["upstream"], list):
                        table_obj["lineage"]["upstream"] = set(table_obj["lineage"]["upstream"])
                    if isinstance(table_obj["lineage"]["downstream"], list):
                        table_obj["lineage"]["downstream"] = set(table_obj["lineage"]["downstream"])
                
                # Ключ: db.schema.table (например ods.core.client)
                full_key = f"{db_name}.{schema_name}.{table_name}".lower()
                lookup[full_key] = (db_name, schema_name, table_name)
    
    lookup_meta = _build_lookup_meta(lookup)
    skipped_pre_ast = 0

    for item in sql_transformations:
        sql = item.get("query", "")
        # default_db: база, из которой пришёл скрипт (для резолвинга таблиц без явного db)
        default_db = item.get("db_name", "dwh").lower()
        try:
            sql_clean = _strip_sql_comments(sql).strip()
            should_skip, _ = _prefilter_query_before_ast(
                item,
                sql_clean,
                lookup,
                lookup_meta,
                require_dml_ddl=True,
                allow_meta_fallback=False,
            )
            if should_skip:
                skipped_pre_ast += 1
                continue

            parsed = sqlglot.parse_one(sql_clean, read="postgres")
            if isinstance(parsed, exp.Command):
                parsed = sqlglot.parse_one(sql, read="postgres")
            
            target_table = None
            source_tables = set()
            
            if isinstance(parsed, exp.Create) and isinstance(parsed.this, exp.Table):
                target_table = _get_table_id(parsed.this, default_db)
            elif isinstance(parsed, exp.Insert):
                target_table = _get_table_id(parsed.this, default_db)
            
            if not target_table or target_table not in lookup:
                continue

            # Ищем все исходные таблицы в запросе
            for table in parsed.find_all(exp.Table):
                src_id = _get_table_id(table, default_db)
                if not src_id or src_id == target_table:
                    continue
                
                if src_id in lookup:
                    source_tables.add(src_id)
                else:
                    # SMART MATCHING: Если схема не указана, пробуем найти таблицу
                    # в любой доступной схеме той же базы данных.
                    # Поддерживает как неквалифицированные таблицы (table_name),
                    # так и 2-составные с именем БД (dm.table_name).
                    target_db = default_db
                    if not table.db:
                        target_db = default_db
                    elif table.db.lower() in ("ods", "dds", "dm") and not table.catalog:
                        target_db = table.db.lower()
                    else:
                        target_db = None

                    if target_db:
                        tbl_name_lower = table.name.lower()
                        for candidate_id in lookup.keys():
                            parts = candidate_id.split('.')
                            if len(parts) == 3 and parts[0] == target_db and parts[2] == tbl_name_lower:
                                source_tables.add(candidate_id)
                                break
            
            if not source_tables:
                continue

            # Канонизируем целевую таблицу
            db_t, schema_t, name_t = lookup[target_table]
            canonical_target = f"{db_t}.{schema_t}.{name_t}"

            # Собираем канонические имена источников
            canonical_sources = []
            for src_id in source_tables:
                db_s, schema_s, name_s = lookup[src_id]
                canonical_sources.append(f"{db_s}.{schema_s}.{name_s}")
            
            # 1. Для целевой таблицы - записываем её источники (upstream)
            catalog[db_t][schema_t][name_t]["lineage"]["upstream"].update(canonical_sources)
            
            # 2. Для каждой исходной таблицы - записываем, что она является источником для целевой (downstream)
            for src_id in source_tables:
                db_s, schema_s, name_s = lookup[src_id]
                catalog[db_s][schema_s][name_s]["lineage"]["downstream"].add(canonical_target)
                        
        except Exception:
            continue

    if skipped_pre_ast > 0:
        print(f"   - Отсечено до парсинга (нет цели в каталоге / SELECT без CREATE/INSERT / конфликт БД): {skipped_pre_ast}")

    # Конвертируем set в list для JSON сериализации
    for db_name, schemas in catalog.items():
        if db_name == "CorpusName": continue
        for schema_name, tables in schemas.items():
            for table_name, table_obj in tables.items():
                if "lineage" in table_obj:
                    table_obj["lineage"]["upstream"] = list(table_obj["lineage"]["upstream"])
                    table_obj["lineage"]["downstream"] = list(table_obj["lineage"]["downstream"])

    return _compute_sources(catalog, source_system_map)

def _compute_sources(catalog: dict, source_system_map: dict = None) -> dict:
    if source_system_map is None:
        source_system_map = {}

    def resolve_source_name(prefix: str) -> str:
        return source_system_map.get(prefix.lower(), prefix)

    lookup = {}
    for db_name, schemas in catalog.items():
        if db_name == "CorpusName": continue
        for schema_name, tables in schemas.items():
            # Пропускаем таблицы схемы public (они технические)
            if schema_name == 'public':
                continue
            for table_name, table_obj in tables.items():
                key = f"{db_name}.{schema_name}.{table_name}".lower()
                lookup[key] = table_obj

    for db_name, schemas in catalog.items():
        if db_name == "CorpusName": continue
        for schema_name, tables in schemas.items():
            # Пропускаем таблицы схемы public (они технические)
            if schema_name == 'public':
                continue
            for table_name, table_obj in tables.items():
                sources = set()
                visited = set()
                
                def dfs(t_key):
                    if t_key in visited:
                        return
                    visited.add(t_key)
                    
                    t_info = lookup.get(t_key.lower())
                    
                    # Источниками считаем таблицы из ods (схема ods или core в базе ods).
                    # Если lineage обрывается на dds/dm — это не источник, а отсутствие данных о загрузке.
                    if not t_info or not t_info.get("lineage", {}).get("upstream"):
                        parts = t_key.split(".")
                        # parts = [db, schema, table] или [db, table]
                        t_db     = parts[0].lower() if len(parts) >= 3 else ""
                        t_schema = parts[-2].lower() if len(parts) >= 2 else ""
                        t_name   = parts[-1].lower()
                        # Источник: схема ods (старая структура) или база ods (новая структура)
                        is_source = (t_schema == 'ods') or (t_db == 'ods')
                        if is_source:
                            prefix = t_name.split("_")[0] if "_" in t_name else t_name
                            sources.add(resolve_source_name(prefix))
                    else:
                        for up in t_info["lineage"]["upstream"]:
                            dfs(up)
                
                # Start DFS from current table's upstream
                if table_obj.get("lineage", {}).get("upstream"):
                    for up in table_obj["lineage"]["upstream"]:
                        dfs(up)
                
                table_obj["sources"] = ", ".join(sorted(sources))
    return catalog