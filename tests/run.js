// Единый раннер Fast Lane: запускает Node-тесты без браузера и печатает сводку.
//
//   node tests/run.js --fast     быстрые проверки (wiring + UI-поведение)
//   node tests/run.js --full     все Node-тесты проекта (по умолчанию)
//   node tests/run.js --filter=search   только файлы, в имени которых есть подстрока
//
// Каждый тест выполняется отдельным процессом: тесты меняют global.window/document
// и не должны влиять друг на друга.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const TESTS_DIR = path.resolve("tests");
const args = process.argv.slice(2);

const mode = args.includes("--fast") ? "fast" : "full";
const verbose = args.includes("--verbose") || args.includes("-v");
const filterArg = args.find((a) => a.startsWith("--filter="));
const filter = filterArg ? filterArg.split("=").slice(1).join("=").toLowerCase() : "";

// Быстрый набор: секунды, для итераций во время разработки.
const FAST_TESTS = ["test_wiring_contract.js", "test_ui_smoke.js"];

// Крупные/perf-тесты, которым нужно больше времени.
const SLOW_TESTS = new Set([
  "test_table_lineage_perf.js",
  "test_column_lineage_perf.js",
]);

function discoverTests() {
  return fs
    .readdirSync(TESTS_DIR)
    .filter((name) => /^test_.*\.js$/.test(name))
    .sort();
}

function buildList() {
  if (mode === "fast") {
    return FAST_TESTS.filter((name) => fs.existsSync(path.join(TESTS_DIR, name)));
  }
  const list = discoverTests();
  // Собранный esbuild-бандл основного lineage-раннера (создаётся npm run test:build).
  const lineageBundle = path.join(TESTS_DIR, ".run_test.cjs");
  if (fs.existsSync(lineageBundle)) list.push(".run_test.cjs");
  return list;
}

function runFile(fileName) {
  const full = path.join(TESTS_DIR, fileName);
  const started = Date.now();
  const timeout = SLOW_TESTS.has(fileName) ? 300_000 : 120_000;
  const childArgs = mode === "full" ? ["--full"] : ["--fast"];
  const res = spawnSync(process.execPath, [full, ...childArgs], {
    encoding: "utf8",
    timeout,
    env: { ...process.env, FORCE_COLOR: "0" },
  });
  const ms = Date.now() - started;
  const output = `${res.stdout || ""}${res.stderr || ""}`;
  return { fileName, ms, code: res.status, output };
}

function indent(text, prefix = "    ") {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => prefix + line)
    .join("\n");
}

function tail(text, lines = 25) {
  const all = String(text).split(/\r?\n/).filter((l) => l.trim().length > 0);
  return all.slice(-lines).join("\n");
}

let files = buildList();
if (filter) files = files.filter((f) => f.toLowerCase().includes(filter));

if (files.length === 0) {
  console.error("Не найдено тестов для запуска. Проверьте флаг --filter.");
  process.exit(1);
}

console.log("=".repeat(64));
console.log(`FAST LANE: ${mode === "fast" ? "быстрый набор" : "полный набор"} — ${files.length} тест(ов)`);
console.log("=".repeat(64));

const results = [];
for (const file of files) {
  process.stdout.write(`  • ${file} ... `);
  const result = runFile(file);
  results.push(result);
  if (result.code === 0) {
    console.log(`OK (${result.ms} мс)`);
    if (verbose) console.log(indent(result.output));
  } else {
    console.log(`ПРОВАЛ (${result.ms} мс)`);
  }
}

const failed = results.filter((r) => r.code !== 0);

console.log("\n" + "=".repeat(64));
console.log("СВОДКА");
console.log("=".repeat(64));
for (const r of results) {
  const status = r.code === 0 ? "✓ OK    " : "✗ ПРОВАЛ";
  console.log(`  ${status}  ${String(r.ms + " мс").padStart(8)}  ${r.fileName}`);
}

if (failed.length > 0) {
  console.log("\n" + "-".repeat(64));
  for (const r of failed) {
    console.log(`\n[${r.fileName}] последние строки вывода:`);
    console.log(indent(tail(r.output), "    "));
  }
  console.log("\n" + "=".repeat(64));
  console.error(`✗ ПРОВАЛЕНО ТЕСТОВ: ${failed.length} из ${results.length}`);
  process.exit(1);
}

const totalMs = results.reduce((sum, r) => sum + r.ms, 0);
console.log("\n" + "=".repeat(64));
console.log(`✓ ВСЕ ТЕСТЫ ПРОЙДЕНЫ: ${results.length} (суммарно ${totalMs} мс)`);
console.log("=".repeat(64));
