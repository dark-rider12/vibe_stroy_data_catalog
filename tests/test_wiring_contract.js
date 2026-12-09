/*
L1 — Contract-тест (статика, без запуска браузера).

Проверяет, что интерфейс «сшит» правильно:
1. Каждая функция из inline-обработчиков (onclick/oninput/...) реально существует в window.*.
   Если экспорт пропал — кнопка молча перестаёт работать, и этот тест падает.
2. Все вкладки switchTab(..., "pane-xxx", ...) имеют соответствующий pane в HTML.
3. Каждый id, который JS ищет через getElementById/querySelector("#..."), есть в шаблонах
   либо создаётся самим JS (динамический id).
4. В собранном dist/index.html не осталось незакрытых Jinja-вставок.

Тест намеренно статический: миллисекунды, ноль зависимостей от браузера.
*/
import {
  readTemplates,
  readSrcFiles,
  readDistIndex,
  collectInlineHandlers,
  collectWindowExports,
  collectSwitchTabPanes,
  collectElementRefs,
  collectRuntimeIds,
  collectStaticIds,
  collectDynamicIdPrefixes,
} from "./lib/htmlScan.js";
import { assert } from "./lib/assert.js";

// Известные «мёртвые» id, которые код проверяет через if (el), поэтому они безопасны.
// Пополнять осознанно и с комментарием.
const KNOWN_UNRESOLVED_IDS = new Map([
  // Легаси-зона drag&drop Генератора шаблонов: в разметке её заменил #tb-edge-dropzone,
  // все обращения защищены if (dz), поэтому ничего не ломают.
  ["tb-dropzone", "legacy: заменён на #tb-edge-dropzone"],
]);

const HANDLER_BUILTINS = new Set([
  "this",
  "event",
  "window",
  "document",
  "alert",
  "confirm",
  "return",
  "if",
  "typeof",
]);

function locate(fileNames, id) {
  return fileNames.length ? ` (${fileNames.slice(0, 3).join(", ")})` : "";
}

function main() {
  console.log("======================================================");
  console.log("L1: Contract-тест HTML <-> JS");
  console.log("======================================================");

  const templates = readTemplates();
  const srcFiles = readSrcFiles();
  const distHtml = readDistIndex();
  const templateHtml = templates.map((t) => t.content).join("\n");

  assert(templates.length > 0, "Не найдены шаблоны в templates/");
  assert(srcFiles.length > 0, "Не найдены исходники в src/");
  assert(
    distHtml !== null,
    "Не найден dist/index.html. Соберите каталог: python generate_catalog.py"
  );

  // --- 1. Inline-обработчики -> window.* -----------------------------------
  const exportedToWindow = collectWindowExports(srcFiles);
  const handlers = collectInlineHandlers(templateHtml + "\n" + distHtml);
  const missingHandlers = new Map();
  for (const h of handlers) {
    if (HANDLER_BUILTINS.has(h.name)) continue;
    if (exportedToWindow.has(h.name)) continue;
    if (!missingHandlers.has(h.name)) missingHandlers.set(h.name, h.code);
  }

  if (missingHandlers.size > 0) {
    const details = [...missingHandlers.entries()]
      .map(([name, code]) => `  ✗ ${name}()  →  ${code.slice(0, 120)}`)
      .join("\n");
    assert(
      false,
      `Найдены «мёртвые кнопки»: обработчики в HTML вызывают функции, которых нет в window.*.\n` +
        `Добавьте export в src/index.js или удалите обработчик:\n${details}`
    );
  }
  console.log(`  ✓ Inline-обработчиков проверено: ${handlers.length}, все функции доступны`);

  // --- 2. Вкладки switchTab -> pane-классы ---------------------------------
  const switchPanes = collectSwitchTabPanes(templateHtml + "\n" + distHtml);
  const paneClasses = new Set();
  for (const html of [templateHtml, distHtml]) {
    const re = /class\s*=\s*["'][^"']*\b(pane-[\w-]+)/g;
    let m;
    while ((m = re.exec(html))) paneClasses.add(m[1]);
  }
  const missingPanes = [...switchPanes].filter((p) => !paneClasses.has(p));
  assert(
    missingPanes.length === 0,
    `switchTab переключает несуществующие панели: ${missingPanes.join(", ")}`
  );
  console.log(`  ✓ Вкладок проверено: ${switchPanes.size}, панели найдены`);

  // --- 3. getElementById/querySelector("#id") -> id в HTML -----------------
  const staticIds = collectStaticIds(templateHtml + "\n" + distHtml);
  const dynamicPrefixes = collectDynamicIdPrefixes(templateHtml);
  const runtime = collectRuntimeIds(srcFiles);
  const refs = collectElementRefs(srcFiles);

  const unresolved = [];
  for (const [id, files] of refs) {
    if (staticIds.has(id) || runtime.ids.has(id)) continue;
    if ([...staticIds].some((sid) => sid.startsWith(id))) continue;
    if ([...dynamicPrefixes].some((prefix) => id.startsWith(prefix))) continue;
    if ([...runtime.prefixes].some((prefix) => id.startsWith(prefix))) continue;
    const known = KNOWN_UNRESOLVED_IDS.get(id);
    if (known) continue;
    unresolved.push({ id, files: [...files] });
  }

  if (unresolved.length > 0) {
    const details = unresolved
      .map((u) => `  ✗ #${u.id}${locate(u.files, u.id)}`)
      .join("\n");
    assert(
      false,
      `JS ищет элементы, которых нет ни в одном шаблоне и которые он не создаёт сам:\n${details}\n` +
        `Либо добавьте id в HTML, либо, если элемент создаётся динамически, расширьте KNOWN_UNRESOLVED_IDS с комментарием.`
    );
  }
  console.log(
    `  ✓ Ссылок на элементы проверено: ${refs.size}, известных исключений: ${KNOWN_UNRESOLVED_IDS.size}`
  );

  // --- 4. Собранный HTML не содержит сырых Jinja-вставок -------------------
  const jinjaLeaks = (distHtml.match(/\{\{|\{%/g) || []).length;
  assert(
    jinjaLeaks === 0,
    `В dist/index.html осталось ${jinjaLeaks} незакрытых Jinja-вставок — сборка сломана`
  );
  console.log("  ✓ Собранный index.html чистый (нет незакрытых Jinja-вставок)");

  console.log("======================================================");
  console.log("✓ L1 CONTRACT: ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ");
  console.log("======================================================");
}

main();
