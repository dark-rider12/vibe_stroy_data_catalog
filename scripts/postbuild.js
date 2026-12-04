const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..');
const logoOnly = process.argv.includes('--logo-only');

function resolveOutputPaths() {
  const cfgPath = path.join(rootDir, 'config_catalog_gemini.json');
  let outputFile = 'dist/index.html';
  let logoFile = '';

  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.output_file) outputFile = cfg.output_file;
      if (cfg.logo_file) logoFile = String(cfg.logo_file).trim();
    } catch (_) {}
  }

  if (!logoFile) {
    const sbPath = path.join(rootDir, 'site_builder.py');
    if (fs.existsSync(sbPath)) {
      const sb = fs.readFileSync(sbPath, 'utf8');
      const m = sb.match(/DEFAULT_LOGO_FILE\s*=\s*["']([^"']+)["']/);
      if (m) logoFile = m[1];
    }
  }

  const distHtml = path.resolve(rootDir, outputFile);
  const distDir = path.join(path.dirname(distHtml), 'static');
  return { distHtml, distDir, logoFile: path.basename(logoFile || 'logo.png') };
}

const { distHtml, distDir, logoFile } = resolveOutputPaths();

if (!logoOnly) {
  // 1. Копируем static/main.js -> dist/static/main.js
  const srcMain = path.join(rootDir, 'static', 'main.js');
  const distMain = path.join(distDir, 'main.js');
  if (fs.existsSync(srcMain) && fs.existsSync(distDir)) {
    fs.copyFileSync(srcMain, distMain);
    console.log('✓ Скопирован: static/main.js -> dist/static/main.js');
  }

  // 1б. Копируем static/style.css -> dist/static/style.css
  const srcCss = path.join(rootDir, 'static', 'style.css');
  const distCss = path.join(distDir, 'style.css');
  if (fs.existsSync(srcCss) && fs.existsSync(distDir)) {
    fs.copyFileSync(srcCss, distCss);
    console.log('✓ Скопирован: static/style.css -> dist/static/style.css');
  }
}

// 1в. Копируем активный логотип -> dist/static/logo.png
let srcLogo = path.join(rootDir, logoFile);
if (!fs.existsSync(srcLogo)) {
  srcLogo = path.join(rootDir, 'logo.png');
}
const isBannerLogo = fs.existsSync(srcLogo) && path.basename(srcLogo) !== 'logo.png';
if (fs.existsSync(srcLogo) && fs.existsSync(distDir)) {
  fs.copyFileSync(srcLogo, path.join(distDir, 'logo.png'));
  console.log(`✓ Логотип обновлён: ${path.basename(srcLogo)} -> dist/static/logo.png`);
}

// 2. Обновляем версию кэша (?v=...) и класс баннера в dist/index.html
if (fs.existsSync(distHtml)) {
  let html = fs.readFileSync(distHtml, 'utf8');
  const v = Date.now();
  let updatedHtml = html;

  if (!logoOnly) {
    updatedHtml = updatedHtml
      .replace(/(static\/main\.js\?v=)[^"']*/g, '$1' + v)
      .replace(/(static\/style\.css\?v=)[^"']*/g, '$1' + v)
      .replace(/(static\/catalog\.js\?v=)[^"']*/g, '$1' + v);

    if (!updatedHtml.includes('static/main.js?v=')) {
      updatedHtml = updatedHtml
        .replace(/src="static\/main\.js"/g, `src="static/main.js?v=${v}"`)
        .replace(/href="static\/style\.css"/g, `href="static/style.css?v=${v}"`)
        .replace(/src="static\/catalog\.js"/g, `src="static/catalog.js?v=${v}"`);
    }
  }

  if (updatedHtml.includes('static/logo.png?v=')) {
    updatedHtml = updatedHtml.replace(/(static\/logo\.png\?v=)[^"']*/g, '$1' + v);
  } else {
    updatedHtml = updatedHtml.replace(/src="static\/logo\.png"/g, `src="static/logo.png?v=${v}"`);
  }

  const headerCls = isBannerLogo ? 'sidebar-header sidebar-header--banner' : 'sidebar-header';
  const logoCls = isBannerLogo ? 'sidebar-logo sidebar-logo--banner' : 'sidebar-logo';
  updatedHtml = updatedHtml
    .replace(/class="sidebar-header(?:\s+sidebar-header--banner)?"/g, `class="${headerCls}"`)
    .replace(/class="sidebar-logo(?:\s+sidebar-logo--banner)?"/g, `class="${logoCls}"`);

  if (updatedHtml !== html) {
    fs.writeFileSync(distHtml, updatedHtml, 'utf8');
    console.log(`✓ Обновлена версия кэша в dist/index.html: ?v=${v}`);
  }
}
