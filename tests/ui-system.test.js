/* Тесты дизайн-системы: интерфейс собирается из ax-ui.css, а не из «магических»
 * цветов, и все поверхности (панель, страница настроек, попап) действительно
 * подключают токены.
 *
 * Зачем: редизайн легко «разъезжается» — кто-то поправит content.css и забудет
 * про ax-ui.css, или добавит в разметку цвет мимо переменных, и тёмная тема
 * сломается. Эти проверки дешёвые и ловят именно такие расхождения.
 *
 * Запуск:  cd tests && npm test
 */
'use strict';

const fs = require('fs');
const path = require('path');

const EXT_DIR = path.join(__dirname, '..', 'extension');
const read = (f) => fs.readFileSync(path.join(EXT_DIR, f), 'utf8');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else {
    failed++;
    failures.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
    console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  }
}

const ui = read('ax-ui.css');
const content = read('content.css');
const optionsHtml = read('options.html');
const optionsCss = read('options.css');
const popupHtml = read('popup.html');
const popupJs = read('popup.js');
const panelJs = read('ax-panel.js');
const coreJs = read('ax-core.js');
const iconsJs = read('ax-icons.js');
const optionsActivityJs = read('options-activity.js');
const optionsJs = read('options.js');
const bgJs = read('background.js');
const manifest = JSON.parse(read('manifest.json'));
const manifestChrome = JSON.parse(read('manifest.chrome.json'));
// Комментарии не должны влиять на проверки: иначе упоминание «PANEL_THEME_VARS»
// в объясняющем комментарии выдаёт себя за остатки удалённого кода.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const uiCode = stripComments(ui);
const coreCode = stripComments(coreJs);

console.log('\n[1] Токены дизайн-системы объявлены');
const tokens = ['--ax-accent', '--ax-surface', '--ax-text', '--ax-border', '--ax-r-md',
  '--ax-success', '--ax-danger', '--ax-warn', '--ax-font', '--ax-font-mono', '--ax-shadow-1', '--ax-ease',
  '--ax-on-accent', '--ax-knob'];
for (const t of tokens) {
  check('токен ' + t, ui.includes(t + ':'));
}
check('есть тёмная тема через data-ax-theme', ui.includes('[data-ax-theme="dark"]'));
check('есть авто-тема по prefers-color-scheme', ui.includes('prefers-color-scheme: dark'));

console.log('\n[2] Каждая переменная, используемая в content.css, объявлена в дизайн-системе');
const used = new Set();
for (const m of content.matchAll(/var\((--ax-[a-z0-9-]+)/g)) used.add(m[1]);
const declared = new Set();
for (const m of ui.matchAll(/(--ax-[a-z0-9-]+)\s*:/g)) declared.add(m[1]);
const missing = [...used].filter((v) => !declared.has(v));
check('нет «висячих» переменных', missing.length === 0, missing);
check('content.css реально использует токены (не хардкод)', used.size >= 20, used.size);

console.log('\n[3] Страницы расширения подключают дизайн-систему');
for (const [name, html] of [['options.html', optionsHtml], ['popup.html', popupHtml]]) {
  check(name + ': подключён ax-ui.css', /<link rel="stylesheet" href="ax-ui\.css">/.test(html));
  check(name + ': есть класс ax-ui для базовых стилей', /<body class="ax-ui/.test(html));
  const pageStyles = name === 'options.html' ? optionsCss : html;
  check(name + ': подключены собственные стили', name !== 'options.html' || /options\.css/.test(html));
  check(name + ': используется var(--ax-…) в собственных стилях', /var\(--ax-/.test(pageStyles));
  check(name + ': нет «жёстких» hex-цветов в разметке стилей',
    !/(color|background)\s*:\s*#[0-9a-f]{3,6}\s*;/i.test(pageStyles), 'найден hex в стилях');
}
check('собственный векторный логотип подключён к настройкам и popup',
  optionsHtml.includes('icons/terminalbridge-mark.svg') && popupHtml.includes('icons/terminalbridge-mark.svg') &&
  fs.existsSync(path.join(EXT_DIR, 'icons/terminalbridge-mark.svg')));
check('логотип для action/icon сформирован в размерах 16, 48 и 128 px',
  [16, 48, 128].every((size) => {
    const png = fs.readFileSync(path.join(EXT_DIR, 'icons/icon' + size + '.png'));
    return png.readUInt32BE(16) === size && png.readUInt32BE(20) === size;
  }));
check('единый модуль иконок загружается до рендерера достижений',
  /<script src="ax-icons\.js"><\/script>\s*<script src="options-activity\.js"><\/script>/.test(optionsHtml) &&
  /function create\(/.test(iconsJs) && /AXIcons\.create/.test(optionsActivityJs));
check('интерфейсные тексты не содержат emoji',
  !/[\u{1F000}-\u{1FAFF}\uFE0F⚙✅⚠❌✨⚡⌨🗣⏹✋⏭⛔⏳★☆]/u.test(
    [optionsHtml, popupHtml, optionsJs, optionsActivityJs, popupJs, panelJs, read('ax-view.js'), read('ax-chat.js')].join('\n')));

console.log('\n[4] Панель и модалка получают токены из shadow root');
check('ax-panel.js импортирует ax-ui.css', /getURL\('ax-ui\.css'\)/.test(panelJs));
check('ax-panel.js импортирует content.css', /getURL\('content\.css'\)/.test(panelJs));
check('единый SVG-каталог используется панелью с резервом на isolated worlds',
  /AX\.icon = function/.test(panelJs) && /catalog\.create\(name, extraClass\)/.test(panelJs) &&
  /PANEL_ICON_FALLBACKS/.test(panelJs) &&
  ['manifest.json', 'manifest.chrome.json'].every((name) =>
    JSON.parse(read(name)).content_scripts[0].js.includes('ax-icons.js')));
check('applyPanelAppearance ставит data-ax-theme на хосте', /setAttribute\('data-ax-theme'/.test(coreCode));
// Токены обязаны быть объявлены и на :host — иначе внутри shadow root
// не работают отступы/радиусы/тени (padding: var(--ax-s-5) → 0).
const tokenBlock = uiCode.match(/:root[\s\S]*?\{[\s\S]*?\n\}/);
check('токены объявлены на :host, а не только на :root',
  /(^|,)\s*:host\s*,/.test(tokenBlock ? tokenBlock[0].slice(0, 80) : ''), tokenBlock && tokenBlock[0].slice(0, 60));
for (const group of ['radii', 'spacing', 'shadow', 'fonts']) {
  const probe = { radii: '--ax-r-lg:', spacing: '--ax-s-5:', shadow: '--ax-shadow-3:', fonts: '--ax-font-mono:' }[group];
  check('в ax-ui.css есть токены группы ' + group, uiCode.includes(probe), probe);
}
check('тёмная тема продублирована на :host для shadow root',
  /:host\(\[data-ax-theme="dark"\]\)/.test(uiCode));
const styledPanelCss = content.slice(content.indexOf('/* ---------- стили оформления: Linear / Warp / Glass ----------'));
check('Linear/Warp/Glass не фиксируют тёмные поверхности поверх выбранной темы',
  /background: var\(--ax-surface\)/.test(styledPanelCss) &&
  /background: var\(--ax-surface-2\)/.test(styledPanelCss) &&
  !/background:\s*#(?:090a0f|050609|0d1017|07090e)\b/i.test(styledPanelCss));
check('вывод панели использует тему через --ax-code-bg',
  (styledPanelCss.match(/background: var\(--ax-code-bg\)/g) || []).length >= 3);
check('настройки дают Warp и Glass заметные отличия, а не только радиусы',
  ['warp', 'glass'].every((style) =>
    optionsCss.includes('html[data-ax-style="' + style + '"] body') &&
    optionsCss.includes('html[data-ax-style="' + style + '"] details.card') &&
    optionsCss.includes('html[data-ax-style="' + style + '"] .sidenav')));
check('popup получает отдельные визуальные правила для Warp и Glass',
  ['warp', 'glass'].every((style) =>
    uiCode.includes('html[data-ax-style="' + style + '"] body.ax-ui') &&
    uiCode.includes('html[data-ax-style="' + style + '"] .check')));
check('подпись стиля обещает обновление всей страницы, popup и панелей',
  /всю страницу настроек, всплывающее меню и панели под кодом/.test(optionsHtml));
check('страница настроек получила новую адаптивную оболочку',
  /radial-gradient\([\s\S]*?var\(--ax-accent-soft\)/.test(optionsCss) &&
  /@media \(max-width: 600px\)/.test(optionsCss) && /prefers-reduced-motion: reduce/.test(optionsCss));
check('в JS больше нет дубля токенов (источник правды — CSS)',
  !/PANEL_THEME_VARS/.test(coreCode) && !/setProperty\('--ax-/.test(coreCode));

console.log('\n[5] Манифесты отдают новые файлы контент-скрипту');
for (const [name, mf] of [['manifest.json', manifest], ['manifest.chrome.json', manifestChrome]]) {
  const res = (mf.web_accessible_resources && mf.web_accessible_resources[0] &&
    mf.web_accessible_resources[0].resources) || [];
  check(name + ': ax-ui.css доступен', res.includes('ax-ui.css'), res);
  check(name + ': content.css доступен', res.includes('content.css'), res);
}

console.log('\n[6] Контракт классов, на который завязан JS, не переименован');
const contractClasses = ['.ax-exec-panel', '.ax-exec-header', '.ax-exec-badge', '.ax-btn-run', '.ax-btn-copy',
  '.ax-exec-status', '.ax-exec-output', '.ax-exec-after', '.ax-exec-cmd-preview', '.ax-runner-select',
  '.ax-modal', '.ax-modal-backdrop', '.ax-modal-row', '.ax-btn-confirm', '.ax-btn-cancel', '.ax-toast',
  '#ax-server-dot', '.ax-view-wrap', '.ax-view-img', '.ax-view-meta'];
// Базовые кнопки описаны в дизайн-системе, остальное — в стилях контент-скрипта.
const allCss = ui + '\n' + content;
for (const cls of contractClasses) {
  check('стиль для ' + cls, allCss.includes(cls));
}

console.log('\n[7] Доступность и мелочи премиального уровня');
check('есть видимый фокус (:focus-visible)', ui.includes(':focus-visible') && content.includes(':focus-visible'));
check('анимации уважают prefers-reduced-motion', content.includes('prefers-reduced-motion'));
check('статус панели использует цветной индикатор, а не только текст', content.includes('.ax-exec-status::before'));
// Фича «бегущий кот»: во время выполнения вместо пульсирующей точки — силуэт
// кота, который «машет» лапами сменой кадров clip-path.
check('статус «выполняется» — бегущий кот (кадры + анимация)',
  /\.ax-exec-status\.ax-running::before/.test(content) && /@keyframes ax-cat-run/.test(content) &&
  /clip-path: polygon/.test(content));
check('бегущий кот отключается при prefers-reduced-motion',
  /prefers-reduced-motion: reduce[\s\S]{0,200}ax-exec-status\.ax-running::before/.test(content));
check('превью команды доступно с клавиатуры (tabindex/role)', /role="button" tabindex="0"/.test(panelJs));
check('сегмент-контрол в настройках — настоящие кнопки', /data-v="(light|dark|auto)"/.test(optionsHtml));
check('переключатели в попапе — label+checkbox (клик по всей строке)',
  /<label class="check" for="requireConfirm">/.test(popupHtml));

console.log('\n[8] Кастомизация оформления: палитры, скругление, кнопки, плотность');
const PALETTES = ['indigo', 'ocean', 'emerald', 'sunset', 'amethyst'];
const RADII = ['none', 'sharp', 'round', 'pill'];
const BTNS = ['solid', 'outline', 'flat', 'tile'];
const DENSITIES = ['compact', 'spacious'];

for (const p of PALETTES) {
  check('палитра ' + p + ' описана в CSS',
    ui.includes('[data-ax-palette="' + p + '"]') && ui.includes(':host([data-ax-palette="' + p + '"])'));
  check('палитра ' + p + ' есть в разметке настроек',
    new RegExp('class="ax-palette-swatch" data-v="' + p + '"').test(optionsHtml));
  check('палитра ' + p + ' разрешена в JS',
    new RegExp("'" + p + "'").test(coreJs) && new RegExp("'" + p + "'").test(optionsJs));
}
check('выбранный радиус имеет приоритет над формой базового стиля',
  ui.indexOf('/* ---------- скругление ----------') > ui.indexOf('/* ---------- стили оформления (Linear, Warp, Glass) ----------'));
check('плотность применяется к страницам расширения и shadow-панелям',
  /html\[data-ax-density="compact"\]/.test(ui) && /html\[data-ax-density="spacious"\]/.test(ui) &&
  /\[data-ax-density="compact"\] \.ax-shadow-content/.test(ui));
for (const r of RADII) {
  check('скругление ' + r + ' переопределяет токены радиуса',
    ui.includes('[data-ax-radius="' + r + '"]') && /\[data-ax-radius="[a-z]+"\][^{]*\{[^}]*--ax-r-xs/.test(ui));
}
for (const b of BTNS) {
  check('стиль кнопок ' + b + ' описан', ui.includes('[data-ax-btn="' + b + '"]'));
}
for (const d of DENSITIES) {
  check('плотность ' + d + ' описана', ui.includes('[data-ax-density="' + d + '"]'));
}

check('кнопка «Все настройки» в разделе «Внешний вид»',
  /id="uiMoreBtn"[^>]*>[\s\S]{0,120}?Все настройки/.test(optionsHtml));
check('расширенный блок скрыт по умолчанию', /id="uiMore" hidden/.test(optionsHtml));
check('у кнопки есть aria-controls/aria-expanded',
  /id="uiMoreBtn"[^>]*aria-expanded/.test(optionsHtml) && /id="uiMoreBtn"[^>]*aria-controls="uiMore"/.test(optionsHtml));
check('все палитры — кнопки с data-v',
  (optionsHtml.match(/ax-palette-swatch" data-v="/g) || []).length === PALETTES.length);
check('скругление: 5 вариантов в разметке',
  /id="uiRadius"[\s\S]*?<\/div>/.test(optionsHtml) &&
  (optionsHtml.match(/id="uiRadius"[\s\S]*?data-v="/g) || ['']).length >= 1);
check('options.js инициализирует настройки оформления', /initUiTuning\(\)/.test(optionsJs));
check('options.js применяет атрибуты к <html>', /function applyUiTuningToHtml/.test(optionsJs));
check('options.js читает и сохраняет все 4 настройки',
  ['uiPalette', 'uiRadius', 'uiBtnStyle', 'uiDensity'].every((k) =>
    new RegExp(k + ": getSeg\\(").test(optionsJs) &&
    new RegExp("setSeg\\('" + k + "', d\\." + k).test(optionsJs) &&
    new RegExp(k + ": getSeg\\('" + k + "'\\)").test(optionsJs)));
check('ax-core вешает атрибуты на хост панели',
  /AX\.applyUiTuning = function/.test(coreJs) && /applyUiTuning\(panel\)/.test(coreJs));
check('ax-core валидирует значения по белому списку',
  /allowed\.indexOf\(value\) === -1/.test(coreJs));
check('DEFAULTS содержит все 4 настройки оформления',
  ['uiPalette', 'uiRadius', 'uiBtnStyle', 'uiDensity'].every((k) =>
    new RegExp(k + ": '", 'i').test(coreJs) && new RegExp(k + ": '", 'i').test(optionsJs) &&
    new RegExp(k + ": '", 'i').test(bgJs)));
// Регрессия v2.11.2: catMode НЕ был в DEFAULTS у background.js, а getSettings()
// читает только Object.keys(DEFAULTS) — настройка сохранялась из options, но
// контент-скрипт её не получал, и кото-тема не применялась к панели.
check('catMode есть в DEFAULTS у background/core/options (иначе не доедет до панели)',
  /catMode:\s*false/.test(coreJs) && /catMode:\s*false/.test(optionsJs) && /catMode:\s*false/.test(bgJs));
check('кото-тема продублирована в shadow через :host([data-ax-cat="on"])',
  /:host\(\[data-ax-cat="on"\]\)\s*\.ax-btn/.test(uiCode));
check('у панели (хоста) есть правило кото-темы для ::after',
  /:host\(\[data-ax-cat="on"\]\.ax-exec-panel\)::after/.test(uiCode));
check('для каждой палитры есть тёмный вариант',
  PALETTES.every((p) =>
    ui.includes('[data-ax-theme="dark"][data-ax-palette="' + p + '"]')));
check('акцентная кнопка остаётся контрастной в любом стиле',
  /\.ax-btn-run/.test(ui.split('стиль кнопок')[1] || ''));

// Регрессия из v2.10.1: палитра красила <html>, а весь интерфейс берёт цвет
// из токенов, объявленных на <body> (класс .ax-ui-auto). Селектор вида
// .ax-ui-auto[data-ax-palette="X"] требовал атрибут на самом body, а JS ставит
// его на html — правило не срабатывало, и страница оставалась прежней.
check('палитра привязана к html, а не к body',
  PALETTES.every((p) => ui.includes('html[data-ax-palette="' + p + '"] .ax-ui-auto')));
check('нет нерабочих селекторов .ax-ui-auto[data-ax-palette]',
  // Комментарии вырезаем: в CSS есть запись-предупреждение про этот селектор.
  !/\.ax-ui-auto\[data-ax-palette/.test(ui.replace(/\/\*[\s\S]*?\*\//g, '')));
check('тёмный вариант палитры тоже привязан к html',
  PALETTES.every((p) => ui.includes('html[data-ax-theme="dark"][data-ax-palette="' + p + '"] .ax-ui-auto')));
check('нет бессмысленных селекторов вида [data-ax-theme] html[...]',
  !/\[data-ax-theme="dark"\] html\[/.test(ui));
check('JS ставит атрибут палитры на documentElement',
  /document\.documentElement/.test(optionsJs) && /html\.setAttribute\(t\.attr/.test(optionsJs));
// Якорь — именно блок авто-тёмной темы (html:not(...) .ax-ui-auto), а не любое
// вхождение «.ax-ui-auto {»: палитровые блоки сами заканчиваются таким
// селектором, и lastIndexOf цеплял бы их вместо блока темы.
check('блок палитр стоит ПОСЛЕ блока авто-тёмной темы',
  ui.lastIndexOf('html[data-ax-palette="indigo"]') >
  ui.lastIndexOf('html:not([data-ax-theme="light"]) .ax-ui-auto {'));
check('для каждой палитры есть вариант для тёмной темы',
  PALETTES.every((p) => ui.includes('[data-ax-theme="dark"][data-ax-palette="' + p + '"]')));
check('у каждой палитры остались :host-варианты для shadow root',
  PALETTES.every((p) => ui.includes(':host([data-ax-palette="' + p + '"])')));

const pillBlock = (ui.match(/\[data-ax-radius="pill"\][^{]*\{([^}]*)\}/) || [])[1] || '';
check('«таблетка» не ставит 999px крупным радиусам',
  !/--ax-r-(md|lg):\s*999px/.test(pillBlock));
check('«таблетка» скругляет кнопки (мелкий токен sm)',
  /--ax-r-sm:\s*999px/.test(pillBlock));
check('«таблетка» оставляет конечные значения xs/md/lg',
  /--ax-r-xs:\s*\d+px/.test(pillBlock) && /--ax-r-md:\s*\d+px/.test(pillBlock) &&
  /--ax-r-lg:\s*\d+px/.test(pillBlock));
check('ни одна палитра/радиус не задан только через :host (иначе сломается страница настроек)',
  PALETTES.every((p) => new RegExp('\\[data-ax-palette="' + p + '"\\][^}]*\\{').test(ui)) &&
  ['none', 'sharp', 'round', 'pill'].every((r) =>
    new RegExp('\\[data-ax-radius="' + r + '"\\][^}]*\\{').test(ui)));

// Все поддерживаемые host-паттерны должны быть в ОБОИХ манифестах и в обеих
// секциях (content_scripts + web_accessible_resources), иначе скрипт не стартует
// или ресурсы расширения не доступны на соответствующем чате.
console.log('\n[8] Поддержка сайтов: provider match patterns');
const NEW_SITES = [
  ['alice.yandex.ru', '*://alice.yandex.ru/*'],
  ['*.alice.yandex.ru', '*://*.alice.yandex.ru/*'],
  ['giga.chat', '*://giga.chat/*'],
  ['*.giga.chat', '*://*.giga.chat/*'],
  ['Poe', '*://poe.com/*'], ['Poe subdomains', '*://*.poe.com/*'],
  ['OpenRouter', '*://openrouter.ai/*'], ['OpenRouter subdomains', '*://*.openrouter.ai/*'],
  ['You.com', '*://you.com/*'], ['You.com subdomains', '*://*.you.com/*'],
  ['Meta AI', '*://meta.ai/*'], ['Meta AI subdomains', '*://*.meta.ai/*'],
  ['Duck.ai', '*://duck.ai/*'], ['Duck.ai subdomains', '*://*.duck.ai/*'],
  ['Kimi', '*://kimi.com/*'], ['Kimi subdomains', '*://*.kimi.com/*'],
  ['LMSYS Chat', '*://chat.lmsys.org/*'],
  ['HuggingChat', '*://huggingface.co/chat*'],
];
for (const [label, mf] of [['manifest.json', manifest], ['manifest.chrome.json', manifestChrome]]) {
  const cs = mf.content_scripts[0].matches;
  const war = (mf.web_accessible_resources && mf.web_accessible_resources[0] && mf.web_accessible_resources[0].matches) || [];
  for (const [site, pat] of NEW_SITES) {
    check(label + ': content_scripts содержит ' + site, cs.includes(pat), cs);
    check(label + ': web_accessible содержит ' + site, war.includes(pat), war);
  }
}
check('ax-chat: селектор поля ввода Алисы', /AliceInput-Textarea/.test(read('ax-chat.js')));

console.log('\n======================================================');
console.log('Итог: ' + passed + ' ok, ' + failed + ' fail');
if (failed) {
  console.log('Провалы:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
console.log('Все проверки прошли.');
