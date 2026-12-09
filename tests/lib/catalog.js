// Загрузка реальных метаданных каталога из dist/static/catalog.js (как в verify_lineages.js).
// Никакого браузера: файл исполняется в изолированном vm-контексте.
import fs from "fs";
import path from "path";
import vm from "vm";

const CATALOG_PATH = path.resolve("dist/static/catalog.js");

let cached = null;

export function catalogExists() {
  return fs.existsSync(CATALOG_PATH);
}

export function loadCatalog() {
  if (cached) return cached;
  if (!catalogExists()) {
    throw new Error(
      `Не найден ${CATALOG_PATH}. Сначала соберите каталог: python generate_catalog.py`
    );
  }
  const sandbox = { window: {}, console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CATALOG_PATH, "utf8"), sandbox);
  cached = sandbox.window.catalogData;
  if (!cached || typeof cached !== "object") {
    throw new Error("catalog.js загрузился, но window.catalogData пуст");
  }
  return cached;
}

export function getTableInfo(fullId) {
  const [db, schema, ...rest] = String(fullId).split(".");
  const table = rest.join(".");
  return loadCatalog()?.[db]?.[schema]?.[table] || null;
}

export function listTables({ includeSystem = false } = {}) {
  const data = loadCatalog();
  const result = [];
  for (const [db, schemas] of Object.entries(data)) {
    if (db === "source_system_map" || !schemas || typeof schemas !== "object") continue;
    if (!includeSystem && !["ods", "dds", "dm"].includes(db.toLowerCase())) continue;
    for (const [schema, tables] of Object.entries(schemas)) {
      if (!tables || typeof tables !== "object") continue;
      for (const table of Object.keys(tables)) {
        result.push(`${db}.${schema}.${table}`);
      }
    }
  }
  return result;
}

// Для модулей, которые читают window.catalogData напрямую (поиск, обфускатор, экспорт).
export function installCatalogGlobals(targetWindow = global.window) {
  const data = loadCatalog();
  targetWindow.catalogData = data;
  if (typeof global.window !== "undefined") {
    global.window.catalogData = data;
  }
  return data;
}
