// Единый набор проверок для тестов Fast Lane.
export function assert(condition, message) {
  if (!condition) {
    throw new Error(message || "Ожидалось истинное значение, получено: " + condition);
  }
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      `${message || "Значения не равны"}: ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`
    );
  }
}

export function assertNotEqual(actual, notExpected, message) {
  if (actual === notExpected) {
    throw new Error(`${message || "Значение не должно совпадать"}: ${JSON.stringify(actual)}`);
  }
}

export function assertIncludes(haystack, needle, message) {
  if (!String(haystack).includes(needle)) {
    throw new Error(
      `${message || "Подстрока не найдена"}: искали ${JSON.stringify(needle)} в ${JSON.stringify(String(haystack).slice(0, 300))}`
    );
  }
}

export function assertMatch(value, regexp, message) {
  if (!regexp.test(String(value))) {
    throw new Error(
      `${message || "Строка не соответствует шаблону"} ${regexp}: ${JSON.stringify(String(value).slice(0, 300))}`
    );
  }
}

export function assertClose(actual, expected, epsilon, message) {
  if (Math.abs(actual - expected) > epsilon) {
    throw new Error(
      `${message || "Числа не близки"}: ожидалось ${expected} ± ${epsilon}, получено ${actual}`
    );
  }
}

export function assertFiniteNumber(value, message) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${message || "Ожидалось конечное число"}, получено: ${value}`);
  }
}

export function assertNoThrow(fn, message) {
  try {
    return fn();
  } catch (e) {
    throw new Error(`${message || "Функция бросила исключение"}: ${e && e.stack ? e.stack : e}`);
  }
}

export function assertThrows(fn, message) {
  let thrown = false;
  try {
    fn();
  } catch {
    thrown = true;
  }
  if (!thrown) {
    throw new Error(message || "Ожидалось исключение, но его не было");
  }
}
