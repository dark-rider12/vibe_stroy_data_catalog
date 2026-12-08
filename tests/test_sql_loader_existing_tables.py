"""
Unit-тесты фильтрации public.sql_inventory по реально существующим таблицам в sql_loader.py.
"""

import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import sql_loader


class _FakeCursor:
    def __init__(self, has_created_by=True, inventory_rows=None, view_rows=None):
        self.has_created_by = has_created_by
        self.inventory_rows = inventory_rows or []
        self.view_rows = view_rows or []
        self.executed = []
        self._mode = None

    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        if "information_schema.columns" in sql:
            self._mode = "has_col"
        elif "FROM public.sql_inventory" in sql:
            self._mode = "inventory"
        elif "FROM pg_views" in sql:
            self._mode = "views"
        else:
            self._mode = None

    def fetchone(self):
        if self._mode == "has_col":
            return ("created_by",) if self.has_created_by else None
        return None

    def fetchall(self):
        if self._mode == "inventory":
            return self.inventory_rows
        if self._mode == "views":
            return self.view_rows
        return []


class _FakeConn:
    def __init__(self, cursor):
        self._cursor = cursor
        self.closed = False

    def cursor(self):
        return self._cursor

    def close(self):
        self.closed = True


class TestSqlLoaderExistingTables(unittest.TestCase):
    def test_build_inventory_exists_filter_with_schemas(self):
        where_sql, params = sql_loader._build_inventory_exists_filter("DM", ["core", "calc"])
        self.assertIn("FROM pg_catalog.pg_class c", where_sql)
        self.assertIn("JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace", where_sql)
        self.assertIn("c.relkind IN ('r', 'v', 'm', 'p')", where_sql)
        self.assertIn("n.nspname = ANY(%s)", where_sql)
        # Первый %s в WHERE — проверка префикса db, второй %s — ANY(%s)
        self.assertEqual(params, ("dm", ["core", "calc"]))
        self.assertEqual(where_sql.count("%s"), len(params))

    def test_build_inventory_exists_filter_without_schemas(self):
        where_sql, params = sql_loader._build_inventory_exists_filter("dds", [])
        self.assertIn("n.nspname NOT IN ('information_schema', 'pg_catalog')", where_sql)
        self.assertEqual(params, ("dds",))
        self.assertEqual(where_sql.count("%s"), len(params))

    def test_load_sql_transformations_passes_exists_filter_and_normalizes_foreign_tables(self):
        fake_rows = [
            (
                "core",
                "my_mart",
                "CREATE TABLE core.my_mart AS SELECT * FROM ext_dds.account_detail;",
                "2026-12-01",
                "etl_user",
            ),
            (
                "core",
                "pure_ext",
                "CREATE EXTENSION IF NOT EXISTS pgcrypto;",
                "2026-12-01",
                "etl_user",
            ),
        ]
        created_cursors = {}

        def fake_get_connection(cfg, db_name):
            cur = _FakeCursor(
                has_created_by=True,
                inventory_rows=fake_rows if db_name == "dm" else [],
                view_rows=[],
            )
            created_cursors.setdefault(db_name, []).append(cur)
            return _FakeConn(cur)

        config = {
            "databases": ["dds", "dm"],
            "schemas": ["core", "calc"],
        }

        with patch.object(sql_loader, "get_connection", side_effect=fake_get_connection):
            results = sql_loader.load_sql_transformations(config)

        # Проверяем, что запрос к public.sql_inventory содержит EXISTS-фильтр и корректные параметры
        dm_executed = [item for c in created_cursors["dm"] for item in c.executed]
        inv_queries = [(sql, p) for sql, p in dm_executed if "FROM public.sql_inventory" in sql]
        self.assertEqual(len(inv_queries), 1)
        inv_sql, inv_params = inv_queries[0]
        self.assertIn("EXISTS (", inv_sql)
        self.assertIn("pg_catalog.pg_class", inv_sql)
        self.assertEqual(inv_params, ("dm", ["core", "calc"]))

        # Проверяем, что реальная запись загрузилась и foreign table нормализовался, а CREATE EXTENSION отсеялся
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["source"], "public.sql_inventory")
        self.assertEqual(results[0]["target_table"], "my_mart")
        self.assertEqual(results[0]["created_by"], "etl_user")
        self.assertIn("dds.core.account_detail", results[0]["query"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
