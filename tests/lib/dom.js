// Настоящий DOM в Node.js через jsdom — «браузер без браузера».
// Позволяет проверять реальные клики, ввод и модальные окна, не запуская Chromium.
import { JSDOM } from "jsdom";

export function createDom(html = "<!DOCTYPE html><html><body></body></html>") {
  const dom = new JSDOM(html, {
    url: "http://catalog.local/",
    pretendToBeVisual: true,
  });
  return { dom, window: dom.window, document: dom.window.document };
}

// Прокидывает DOM в глобальную область. Вызывать ДО динамического import() модулей,
// потому что часть модулей читает document/window на этапе загрузки.
export function installGlobals({ window, document }) {
  const define = (name, value) => {
    Object.defineProperty(global, name, { value, configurable: true, writable: true });
  };
  define("window", window);
  define("document", document);
  define("navigator", window.navigator);
  define("location", window.location);
  define("history", window.history);
  define("HTMLElement", window.HTMLElement);
  define("HTMLInputElement", window.HTMLInputElement);
  define("Element", window.Element);
  define("Node", window.Node);
  define("Event", window.Event);
  define("KeyboardEvent", window.KeyboardEvent);
  define("MouseEvent", window.MouseEvent);
  define("CustomEvent", window.CustomEvent);
  define("getComputedStyle", window.getComputedStyle.bind(window));
  define("requestAnimationFrame", (cb) => window.requestAnimationFrame(cb));
  define("cancelAnimationFrame", (id) => window.cancelAnimationFrame(id));

  // jsdom не реализует часть браузерных API — ставим безопасные заглушки.
  window.Element.prototype.scrollIntoView = function scrollIntoView() {};
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};

  const clipboardText = { value: "" };
  const clipboard = {
    writeText: async (text) => {
      clipboardText.value = String(text);
    },
    readText: async () => clipboardText.value,
  };
  Object.defineProperty(window.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
  window.__clipboardText = clipboardText;

  window.alert = (msg) => {
    window.__lastAlert = String(msg);
  };
  window.confirm = () => true;

  return window;
}

export function cleanupDom({ window }) {
  try {
    window.close();
  } catch {
    // ignore
  }
}

export function fireInput(el, value, window) {
  if (value !== undefined) el.value = value;
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
}

export function fireKey(el, key, window, extra = {}) {
  const evt = new window.KeyboardEvent("keydown", {
    key,
    code: extra.code || key,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  el.dispatchEvent(evt);
  return evt;
}

export function fireClick(el, window) {
  const evt = new window.MouseEvent("click", { bubbles: true, cancelable: true });
  el.dispatchEvent(evt);
  return evt;
}

export function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
