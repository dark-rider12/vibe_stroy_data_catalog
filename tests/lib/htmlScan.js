// Статический анализ HTML и JS: дешёвая проверка связки «кнопка → обработчик → элемент».
import fs from "fs";
import path from "path";

const TEMPLATES_DIR = path.resolve("templates");
const DIST_INDEX = path.resolve("dist/index.html");
const SRC_DIR = path.resolve("src");

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

export function readTemplates() {
  return walk(TEMPLATES_DIR, (f) => f.endsWith(".html")).map((file) => ({
    file,
    name: path.relative(process.cwd(), file),
    content: fs.readFileSync(file, "utf8"),
  }));
}

export function readSrcFiles() {
  return walk(SRC_DIR, (f) => f.endsWith(".js")).map((file) => ({
    file,
    name: path.relative(process.cwd(), file),
    content: fs.readFileSync(file, "utf8"),
  }));
}

export function readDistIndex() {
  if (!fs.existsSync(DIST_INDEX)) return null;
  return fs.readFileSync(DIST_INDEX, "utf8");
}

// id="..." из обычного HTML, без динамических Jinja-вставок внутри id.
export function collectStaticIds(html) {
  const ids = new Set();
  const re = /\bid\s*=\s*["']([^"'{}]+)["']/g;
  let m;
  while ((m = re.exec(html))) ids.add(m[1]);
  return ids;
}

// id="prefix-{{ ... }}" → префикс "prefix-"
export function collectDynamicIdPrefixes(html) {
  const prefixes = new Set();
  const re = /\bid\s*=\s*["']([^"'{}]*)\{\{/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) prefixes.add(m[1]);
  }
  return prefixes;
}

// Inline-обработчики: onclick="fn(...)", oninput="fn(...)" и т.п.
export function collectInlineHandlers(html) {
  const handlers = [];
  const re = /\bon([a-z]+)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const code = m[2];
    const fnRe = /([A-Za-z_$][\w$]*)\s*\(/g;
    let fm;
    while ((fm = fnRe.exec(code))) {
      const name = fm[1];
      handlers.push({ event: m[1].toLowerCase(), name, code, index: m.index });
    }
  }
  return handlers;
}

export function collectWindowExports(srcFiles) {
  const exposed = new Set();
  for (const { content } of srcFiles) {
    const re = /\bwindow\.([A-Za-z_$][\w$]*)\s*=/g;
    let m;
    while ((m = re.exec(content))) exposed.add(m[1]);
  }
  return exposed;
}

// Вызовы switchTab(btn, "pane-xxx", parentId) в шаблонах.
export function collectSwitchTabPanes(html) {
  const panes = new Set();
  const re = /switchTab\s*\([^)]*?["']([\w-]+)["']/g;
  let m;
  while ((m = re.exec(html))) panes.add(m[1]);
  return panes;
}

// Ссылки на элементы из JS: getElementById("x") и querySelector("#x").
export function collectElementRefs(srcFiles) {
  const refs = new Map(); // id → [файлы]
  for (const { name, content } of srcFiles) {
    let m;
    const byId = /getElementById\(\s*["'`]([^"'`${}]+)["'`]/g;
    while ((m = byId.exec(content))) {
      if (!refs.has(m[1])) refs.set(m[1], new Set());
      refs.get(m[1]).add(name);
    }
    const bySelector = /querySelector(?:All)?\(\s*["'`]#([\w-]+)["'`]/g;
    while ((m = bySelector.exec(content))) {
      if (!refs.has(m[1])) refs.set(m[1], new Set());
      refs.get(m[1]).add(name);
    }
  }
  return refs;
}

// id, которые JS создаёт сам (el.id = "...", id: "...", id="..." внутри innerHTML).
export function collectRuntimeIds(srcFiles) {
  const ids = new Set();
  const prefixes = new Set();
  for (const { content } of srcFiles) {
    let m;
    const assignments = /\.id\s*=\s*["'`]([^"'`${}]+)["'`]/g;
    while ((m = assignments.exec(content))) ids.add(m[1]);

    const objectProps = /\bid\s*:\s*["'`]([^"'`${}]+)["'`]/g;
    while ((m = objectProps.exec(content))) ids.add(m[1]);

    const innerHtmlIds = /\bid\s*=\s*\\?["']([^"'\\{}]+)\\?["']/g;
    while ((m = innerHtmlIds.exec(content))) ids.add(m[1]);

    // Шаблоны вида `node-${...}` / "script-" + uniqueId
    const templated = /["'`]([A-Za-z][\w-]*-)\$\{/g;
    while ((m = templated.exec(content))) prefixes.add(m[1]);

    const concatenated = /["'`]([A-Za-z][\w-]*-)["'`]\s*\+/g;
    while ((m = concatenated.exec(content))) prefixes.add(m[1]);
  }
  return { ids, prefixes };
}

export function allHtml() {
  const parts = readTemplates().map((t) => t.content);
  const dist = readDistIndex();
  if (dist) parts.push(dist);
  return parts.join("\n");
}
