/* 
MODULE: src/index.js
ROLE: Главный входной файл (Entry Point). Инициализирует приложение и прокидывает нужные функции в глобальную область видимости (window).
*/

import { initLayout, switchTab, toggleSidebar, initTableColumnResize } from "./ui/layout.js";
import { initSearch } from "./ui/search.js";
import { initSidebarSearch } from "./ui/sidebarSearch.js";
import { initColumnFilter } from "./ui/columnFilter.js";
import { initNavigation, navigateTo, handleNavigation } from "./routing/navigation.js";
import { copyText, copySearchResult, copyTableData, exportTableToHTML, copyScriptContent, copyDqScript, generateDqScript, generateFillDqScript, fillDmComments, initScriptLineNumbers, initScriptWordHighlight, initDqScripts } from "./utils/helpers.js";
import { handleLineageClick, handleLineageContextMenu, renderLineage } from "./lineage/tableLineage.js";
import { openColumnLineage } from "./lineage/columnLineage.js";
import { initHomeSchemaAnimation } from "./ui/homeAnimation.js";
import { initMedallionSchemaAnimation } from "./ui/medallionAnimation.js";
import {
  toggleNewDataSource,
  toggleCheckDescendant,
  selectAllEligibleDescendants,
  selectPreviousLayerParents,
  resetRebuildFlow,
  openRebuildSqlModal,
  openExtractModal,
} from "./lineage/tableLineageRebuild.js";
import {
  toggleStaleMode,
  isStaleModeActive,
  openStaleModal,
  closeStaleModal,
} from "./lineage/tableLineageStale.js";
import { initAiObfuscator, toggleAiObfuscatorModal } from "./ui/aiObfuscatorModal.js";
import { switchScriptMode, initEnhancedScript, toggleScriptRawMode, getCleanScriptText } from "./utils/scriptTransform.js";
import { initTemplateBuilder, toggleTemplateBuilder, clearBuilderTables, generateTemplateSql, importSqlToTemplateBuilder, dismissImportBanner } from "./ui/templateBuilder.js";

// Экспортируем данные и функции в глобальную область видимости,
// так как они вызываются из inline-обработчиков в HTML (onclick, ondblclick и т.д.)
// window.catalogData is already set by the Python backend in index.html template
window.switchTab = switchTab;
window.switchScriptMode = switchScriptMode;
window.initEnhancedScript = initEnhancedScript;
window.toggleScriptRawMode = toggleScriptRawMode;
window.toggleSidebar = toggleSidebar;
window.initTableColumnResize = initTableColumnResize;
window.navigateTo = navigateTo;
window.copyText = copyText;
window.copySearchResult = copySearchResult;
window.copyTableData = copyTableData;
window.exportTableToHTML = exportTableToHTML;
window.copyScriptContent = copyScriptContent;
window.copyDqScript = copyDqScript;
window.generateDqScript = generateDqScript;
window.generateFillDqScript = generateFillDqScript;
window.fillDmComments = fillDmComments;
window.handleLineageClick = handleLineageClick;
window.handleLineageContextMenu = handleLineageContextMenu;
window.renderLineage = renderLineage;
window.openColumnLineage = openColumnLineage;
window.toggleNewDataSource = toggleNewDataSource;
window.toggleCheckDescendant = toggleCheckDescendant;
window.selectAllEligibleDescendants = selectAllEligibleDescendants;
window.selectPreviousLayerParents = selectPreviousLayerParents;
window.resetRebuildFlow = resetRebuildFlow;
window.openRebuildSqlModal = openRebuildSqlModal;
window.openExtractModal = openExtractModal;
window.toggleStaleMode = toggleStaleMode;
window.isStaleModeActive = isStaleModeActive;
window.openStaleModal = openStaleModal;
window.closeStaleModal = closeStaleModal;
window.toggleAiObfuscatorModal = toggleAiObfuscatorModal;
window.importSqlToTemplateBuilder = importSqlToTemplateBuilder;
window.dismissImportBanner = dismissImportBanner;

// Вспомогательная функция кнопки «Разобрать в конструктор» на вкладке «Скрипт»
window._tbParseScriptBtn = function (uniqueId, dbName) {
  const pre = document.getElementById("script-" + uniqueId);
  if (!pre) return;
  const code = pre.querySelector("code");
  // getCleanScriptText: приоритет catalogData → dataset.rawScript → .line-code → textContent
  const rawSql = getCleanScriptText(pre, code);
  if (!rawSql || !rawSql.trim()) return;
  importSqlToTemplateBuilder(rawSql, { contextDb: dbName });
};

// Инициализация приложения при загрузке DOM
document.addEventListener("DOMContentLoaded", () => {
  // Инициализируем UI компоненты
  initLayout();
  initSearch();
  initColumnFilter();
  initSidebarSearch();
  
  // Инициализируем роутинг
  initNavigation();
  
  // Запускаем анимации на главном экране
  initMedallionSchemaAnimation();
  initHomeSchemaAnimation();
  
  // Нумерация строк в блоках скрипта (стиль DBeaver)
  initScriptLineNumbers();

  // Подсветка совпадений при выделении слова (стиль DBeaver)
  initScriptWordHighlight();

  // Инициализация скриптов Data Quality
  initDqScripts();

  // Инициализация AI-обфускатора (хоткей Alt + O)
  initAiObfuscator();
  initTemplateBuilder();

  // Вызываем обработчик навигации для текущего URL
  handleNavigation();

  // Скрываем спиннер загрузки — приложение готово
  const overlay = document.getElementById("app-loading-overlay");
  if (overlay) {
    overlay.classList.add("hidden");
    // Удаляем из DOM после завершения transition (0.25s)
    overlay.addEventListener("transitionend", () => overlay.remove(), { once: true });
  }
});
