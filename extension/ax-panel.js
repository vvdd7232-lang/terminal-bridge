/* TerminalBridge — powered by Marusya — ax-panel.js
 * Подтверждение запуска, панель под execute-блоком, очередь автозапусков и
 * логика автопилота (дедуп, история, loop-guard, лимиты). Зависит от AX (core)
 * и AXDetector.
 */
(function () {
  'use strict';
  const AX = window.AX;
  const D = window.AXDetector;
  if (!AX || !D || AX.__panelLoaded) return;
  AX.__panelLoaded = true;

  const MSG_WEAK_AUTO_OFF = 'EXECUTE?: автозапуск для таких блоков выключен — нажми «Выполнить» вручную (или включи «Автозапуск блоков EXECUTE?» в настройках).';
  const MSG_LOOP_OFF = 'Автопилот остановлен (зацикливание) — дальше вручную.';

  // ---------- модалка подтверждения ----------
  AX.confirmModal = function ({ lang, runner, command, danger, note }) {
    return new Promise((resolve) => {
      const backdrop = AX.createShadowModal();
      // danger приходит из вызывающего кода (например, MCP-блок опасен по
      // имени инструмента, а не по тексту команды), level — по содержимому.
      // Приоритет у явного danger.
      const level = danger || D.dangerLevel(command);
      const dangerous = level !== null;
      backdrop.innerContent.innerHTML =
        '<div class="ax-modal">' +
          '<h3></h3>' +
          '<div class="ax-modal-desc"></div>' +
          '<div class="ax-runner-row">Среда выполнения<select class="ax-runner-select ax-modal-select"></select></div>' +
          '<pre></pre>' +
          '<div class="ax-modal-warn"></div>' +
          '<div class="ax-modal-row">' +
            '<button class="ax-btn ax-btn-cancel">Отмена</button>' +
            '<button class="ax-btn ax-btn-confirm">Выполнить</button>' +
          '</div>' +
        '</div>';

      const heading = backdrop.$('h3');
      heading.textContent = '';
      heading.appendChild(AX.icon('bolt'));
      heading.appendChild(document.createTextNode('Выполнить команду локально?'));
      AX.setBtnLabel(backdrop.$('.ax-btn-cancel'), null, 'Отмена');
      AX.setBtnLabel(backdrop.$('.ax-btn-confirm'), 'play', 'Выполнить');

      backdrop.$('.ax-modal-desc').textContent = 'Блок ' + lang + ' · сервер ' + AX.settings.serverUrl;
      const warnBox = backdrop.$('.ax-modal-warn');
      if (level === 'hard') {
        warnBox.className = 'ax-warn ax-danger';
      } else if (level === 'soft') {
        warnBox.className = 'ax-warn ax-danger';
      } else {
        warnBox.className = 'ax-warn';
      }
      warnBox.textContent = '';
      warnBox.appendChild(AX.icon(level ? 'warn' : 'check'));
      const warnText = document.createElement('span');
      if (level === 'hard') {
        warnText.textContent = 'Команда похожа на необратимо опасную (удаление / форматирование / sudo / pipe в shell). Автопилот её не выполнит — только вручную. Запускайте, только если на 100% понимаете, что она делает.';
      } else if (level === 'soft') {
        warnText.textContent = 'В команде есть динамическое выполнение кода (eval / exec / Invoke-Expression). Часто это легитимный код (тесты, генераторы), но проверьте: команда выполняется с вашими правами.';
      } else {
        warnText.textContent = 'Команда выполнится на вашем компьютере с вашими правами. Проверьте её перед запуском.';
      }
      // Пояснение от вызывающего кода (сейчас — про опасный MCP-инструмент).
      if (note) warnText.textContent = note + ' ' + warnText.textContent;
      warnBox.appendChild(warnText);
      const confirmBtn = backdrop.$('.ax-btn-confirm');
      if (!dangerous) confirmBtn.classList.add('safe');
      backdrop.$('pre').textContent = command;
      const sel = backdrop.$('.ax-modal-select');
      AX.fillRunnerSelect(sel, runner);
      const onKey = (e) => {
        if (e.key === 'Escape') { cleanup(); resolve({ ok: false }); }
      };
      const cleanup = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
      // Слушатель вешаем ВНУТРИ тени, а не на хосте: события из shadow с
      // mode:'closed' до хоста не доходят (проверено в Chrome), поэтому клик по
      // «Выполнить»/«Отмена» просто не срабатывал — модалка не реагировала.
      // Внутри тени e.target — настоящая кнопка, поэтому closest работает.
      backdrop.innerContent.addEventListener('click', (e) => {
        // Подтверждение — это действие пользователя: синтетический клик из
        // page-JS не должен запускать команду.
        if (!AX.assumeTrustedEvents && e.isTrusted === false) {
          AX.toast('Подтверждение сгенерировано скриптом — игнорирую');
          return;
        }
        // Клик мимо окна (по фону) — отмена.
        if (!e.target || !e.target.closest || !e.target.closest('.ax-modal')) {
          cleanup(); resolve({ ok: false });
          return;
        }
        if (e.target.closest('.ax-btn-cancel')) { cleanup(); resolve({ ok: false }); }
        if (e.target.closest('.ax-btn-confirm')) { cleanup(); resolve({ ok: true, runner: sel.value }); }
      });
      document.addEventListener('keydown', onKey);
      document.body.appendChild(backdrop);
      try { backdrop.$('.ax-btn-confirm').focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    });
  };

  AX.fillRunnerSelect = function (sel, current) {
    sel.innerHTML = '';
    for (const [val, label] of D.RUNNER_OPTIONS) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (val === current) o.selected = true;
      sel.appendChild(o);
    }
  };

  // ---------- окно результата (для контекстного меню) ----------
  AX.showResultModal = function (formatted, okExit) {
    const backdrop = AX.createShadowModal();
    backdrop.innerContent.innerHTML =
      '<div class="ax-modal">' +
        '<h3 class="ax-modal-title"></h3>' +
        '<div class="ax-modal-desc"></div>' +
        '<pre></pre>' +
        '<div class="ax-modal-row">' +
          '<button class="ax-btn ax-btn-copy">Копировать</button>' +
          '<button class="ax-btn ax-btn-insert">Вставить в чат</button>' +
          '<button class="ax-btn ax-btn-cancel">Закрыть</button>' +
        '</div>' +
      '</div>';
    AX.setBtnLabel(backdrop.$('.ax-btn-copy'), 'copy', 'Копировать');
    AX.setBtnLabel(backdrop.$('.ax-btn-insert'), 'chat', 'Вставить в чат');
    AX.setBtnLabel(backdrop.$('.ax-btn-cancel'), null, 'Закрыть');

    const title = backdrop.$('.ax-modal-title');
    title.textContent = '';
    title.appendChild(AX.icon(okExit ? 'check' : 'warn'));
    title.appendChild(document.createTextNode(okExit ? 'Команда выполнена' : 'Команда завершилась с ошибкой'));
    title.classList.add(okExit ? 'ax-ok' : 'ax-err');

    backdrop.$('.ax-modal-desc').textContent = 'Вывод команды, выполненной через контекстное меню.';
    backdrop.$('pre').textContent = formatted;
    const onKey = (e) => { if (e.key === 'Escape') cleanup(); };
    const cleanup = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    const sure = (e) => !(e && e.isTrusted === false);
    backdrop.$('.ax-btn-copy').onclick = async (e) => {
      if (!sure(e)) return;
      const ok = await AX.copyToClipboard(formatted);
      AX.toast(ok ? 'Вывод скопирован' : 'Не удалось скопировать');
    };
    backdrop.$('.ax-btn-insert').onclick = (e) => {
      if (!sure(e)) return;
      try { AX.insertIntoChat('\n```text\n' + formatted + '\n```\n'); } catch (e2) { /* ignore */ }
      AX.silentCopy(formatted);
      cleanup();
    };
    backdrop.$('.ax-btn-cancel').onclick = (e) => { if (sure(e)) cleanup(); };
    // Клик по фону закрывает. Слушатель — внутри тени: до хоста закрытого shadow
    // события не доходят, поэтому раньше это правило молча не срабатывало.
    backdrop.innerContent.addEventListener('click', (e) => {
      if (!e.target || !e.target.closest || !e.target.closest('.ax-modal')) cleanup();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
    try { backdrop.$('.ax-btn-insert').focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  };

  // ---------- запуск произвольного текста (контекстное меню, палитра) ----------
  let arbitraryRunning = false;
  let arbitraryStartedAt = 0;
  /**
   * @param {string} text команда
   * @param {string} [defaultRunner] среда по умолчанию
   * @param {{skipConfirm?: boolean}} [opts] skipConfirm — запустить без диалога
   *        (использует палитра команд по Ctrl+Enter). Опасные команды всё равно
   *        требуют подтверждения — предохранитель не обходится.
   */
  // ---------- MCP [экспериментально] ----------
  // Блок execute-mcp: содержимое — JSON с server/tool/arguments. Ответ
  // приводится к тому же виду, что у /run, чтобы дальше шёл обычный путь
  // (панель, чат, журнал, автопилот). Ошибка разбора никуда не уходит на
  // сервер — её сразу видно пользователю.
  //
  // Объявлено на уровне модуля, а не внутри runArbitrary: вызывают их две
  // независимые функции (runArbitrary и doRun блока).

  function sendMcpBlock(cmd, cb) {
    const parsed = AX.parseMcpBlock(cmd);
    if (!parsed.ok) { cb({ ok: false, error: parsed.error }); return; }
    AX.safeSend(
      { type: 'AX_MCP_CALL', payload: { server: parsed.server, tool: parsed.tool, args: parsed.args, timeout: parsed.timeout } },
      (resp) => {
        if (!resp) { cb({ ok: false, error: 'нет ответа от расширения' }); return; }
        if (!resp.ok) { cb({ ok: false, error: resp.error || 'ошибка MCP' }); return; }
        cb({ ok: true, result: AX.mcpResultToRun(resp.result) });
      }
    );
  }

  function sendRun(cmd, runRunner, cb, runId) {
    if (runRunner === 'mcp') { sendMcpBlock(cmd, cb); return; }
    AX.safeSend(
      { type: 'AX_RUN', payload: { command: cmd, runner: runRunner, timeout: AX.settings.timeout, cwd: AX.settings.defaultCwd || undefined, runId } },
      cb
    );
  }

  function sendAbort(runId, cb) {
    if (!runId) return;
    AX.safeSend({ type: 'AX_ABORT', runId }, cb || (() => {}));
  }
  AX.sendAbort = sendAbort;

  AX.runArbitrary = async function (text, defaultRunner, opts) {
    opts = opts || {};
    const command = (text || '').trim();
    if (!command) { AX.toast('Ничего не выделено'); return; }
    // Флаг ставим ДО модалки: иначе два быстрых вызова контекстного меню
    // показывали два диалога подтверждения, а зависший ответ навсегда
    // блокировал дальнейшие запуски (не было таймаута сброса).
    if (arbitraryRunning && Date.now() - arbitraryStartedAt < 120000) {
      AX.toast('Уже выполняется — дождись результата');
      return;
    }
    arbitraryRunning = true;
    arbitraryStartedAt = Date.now();
    const release = () => { arbitraryRunning = false; };
    let runRunner = defaultRunner || 'shell';
    if (runRunner === 'shell') {
      const sniffed = D.sniffRunner(command);
      if (sniffed) runRunner = sniffed;
    }
    const needConfirm = D.isHardDangerous(command) || (!opts.skipConfirm && AX.settings.requireConfirm);
    if (needConfirm) {
      const res = await AX.confirmModal({ lang: 'selection', runner: runRunner, command });
      if (!res || !res.ok) { release(); return; }
      runRunner = res.runner || runRunner;
    }
    AX.toast('Выполняется локально…');
    const mySeq = ++AX.axSeq;
    sendRun(command, runRunner, (resp) => {
        release();
        if (!resp || !resp.ok) {
          AX.toast(((resp && resp.error) || 'нет ответа') + ' — запущен ли server.py?');
          return;
        }
        const r = resp.result || {};
        if (r.blocked) {
          AX.toast('Whitelist: ' + (r.error || 'команда не разрешена'));
          return;
        }
        AX.markExecuted(command, r.runner || runRunner);
        // Журнал для палитры команд: текст, среда и код возврата (без вывода —
        // чтобы не раздувать storage и не тащить в историю секреты из вывода).
        try { AX.logCommand(command, r.runner || runRunner, r.exit_code, r.blocked ? 'blocked' : 'done'); } catch (e) { /* ignore */ }
        try { AX.recordRun(r.runner || runRunner, r.exit_code === 0, r.blocked ? 'blocked' : 'done', { palette: opts && opts.palette }); } catch (e) { /* ignore */ }
        const formatted = AX.formatRunResult(command, runRunner, r, mySeq, 'full');
        AX.showResultModal(formatted, r.exit_code === 0);
    });
  };

  // ---------- очередь автозапусков ----------
  function updateQueueStatuses() {
    AX.autoQueue.forEach((h, i) => { try { h.showQueued(i); } catch (e) { /* ignore */ } });
  }

  function dequeueAuto(handle) {
    const ix = AX.autoQueue.indexOf(handle);
    if (ix >= 0) AX.autoQueue.splice(ix, 1);
    if (AX.autoActive && AX.currentAuto === handle) { AX.autoActive = false; AX.currentAuto = null; }
    updateQueueStatuses();
    AX.pumpAutoQueue();
  }
  AX.dequeueAuto = dequeueAuto;

  AX.cancelAllAuto = function (msg) {
    const text = msg || 'Автовыполнение выключено в настройках — нажмите «Выполнить» вручную.';
    const queue = [...AX.autoQueue];
    AX.autoQueue.length = 0;
    if (AX.currentAuto) {
      try { if (AX.currentAuto.cancel) AX.currentAuto.cancel(text); } catch (e) { /* ignore */ }
      AX.currentAuto = null;
    }
    AX.autoActive = false;
    for (const h of queue) {
      try { if (h.cancel) h.cancel(text); } catch (e) { /* ignore */ }
    }
    updateQueueStatuses();
  };

  function enqueueAuto(handle) {
    if (!AX.autoQueue.includes(handle)) AX.autoQueue.push(handle);
    updateQueueStatuses();
    AX.pumpAutoQueue();
  }
  AX.enqueueAuto = enqueueAuto;

  AX.pumpAutoQueue = function () {
    if (AX.autoActive) return;
    let h = null;
    while (AX.autoQueue.length) {
      const cand = AX.autoQueue[0];
      const dead = cand.el && !cand.el.isConnected;
      if (dead || cand.claimed) { AX.autoQueue.shift(); updateQueueStatuses(); continue; }
      h = cand;
      break;
    }
    if (!h) return;
    AX.autoActive = true;
    AX.currentAuto = h;
    h.claimed = true;
    try {
      h.runNow(() => {
        const ix = AX.autoQueue.indexOf(h);
        if (ix >= 0) AX.autoQueue.splice(ix, 1);
        if (AX.currentAuto === h) { AX.autoActive = false; AX.currentAuto = null; }
        updateQueueStatuses();
        AX.pumpAutoQueue();
      });
    } catch (e) {
      const ix = AX.autoQueue.indexOf(h);
      if (ix >= 0) AX.autoQueue.splice(ix, 1);
      AX.autoActive = false;
      AX.currentAuto = null;
      updateQueueStatuses();
      AX.pumpAutoQueue();
    }
  };

  // ---------- изоляция UI: shadow DOM ----------
  // Панель — обычный div в DOM страницы, поэтому скрипт сайта чата мог её
  // читать и СИНТЕТИЧЕСКИ КЛИКАТЬ по кнопкам (подтверждение было только
  // визуальным). Закрытый shadow root делает содержимое недоступным для
  // page-JS (`host.shadowRoot === null`), а isTrusted-проверки закрывают
  // клики, сгенерированные из кода.
  const SHADOW_HOSTS = [];
  AX.__shadowHosts = SHADOW_HOSTS;

  // Все поверхности используют общий SVG-каталог, но панель не должна
  // пропадать целиком, если браузер не предоставил общий content-script global
  // (такое различие бывает между изолированными мирами Firefox/Chromium).
  const PANEL_ICON_FALLBACKS = {
    bolt: 'M13 2 3 14h9l-1 8 10-12h-9l1-8Z',
    play: 'M6 3.5 19.5 12 6 20.5V3.5Z',
    copy: 'M9 9h10v10H9zM5 15V5h10',
    chat: 'M21 12a8 8 0 0 1-8 8H7l-4 3v-4.5A8 8 0 0 1 11 4h2a8 8 0 0 1 8 8Z',
    stop: 'M7 7h10v10H7z',
    image: 'M3 5h18v14H3zM3 15l5-5 6 6 3-3 4 4M8 9h.01',
    check: 'M20 6 9 17l-5-5',
    warn: 'M12 9.5v4m0 3.5h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    chevron: 'M9.5 6l6 6-6 6',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    terminal: 'm4 17 6-6-6-6M12 19h8',
    sparkles: 'm12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z',
  };
  let iconCatalogWarningShown = false;
  AX.icon = function (name, extraClass) {
    let catalog = null;
    try {
      catalog = (typeof globalThis !== 'undefined' && globalThis.AXIcons) || window.AXIcons;
    } catch (e) { /* use the local fallback */ }
    if (catalog && typeof catalog.create === 'function') return catalog.create(name, extraClass);

    if (!iconCatalogWarningShown) {
      iconCatalogWarningShown = true;
      console.warn('[AX] SVG-каталог недоступен в content script; использую запасные иконки');
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'ax-ico' + (extraClass ? ' ' + extraClass : ''));
    const pathData = PANEL_ICON_FALLBACKS[name];
    if (pathData) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', pathData);
      svg.appendChild(path);
    }
    return svg;
  };

  // Собирает содержимое кнопки: иконка + подпись (подпись остаётся в textContent,
  // чтобы существующий код, меняющий btn.textContent, продолжал работать).
  AX.setBtnLabel = function (btn, iconName, label) {
    btn.textContent = '';
    if (iconName) btn.appendChild(AX.icon(iconName));
    const span = document.createElement('span');
    span.className = 'ax-btn-label';
    span.textContent = label || '';
    btn.appendChild(span);
    return span;
  };

  AX.btnLabel = function (btn) {
    const span = btn && btn.querySelector('.ax-btn-label');
    return span ? span.textContent : (btn ? btn.textContent : '');
  };

  // Полный CSS расширения внутри shadow root. Через @import (файлы объявлены в
  // web_accessible_resources), чтобы не дублировать стили в JS; в средах без
  // chrome.runtime.getURL (юнит-тесты в jsdom) просто пропускаем.
  AX.shadowCssImport = function () {
    try {
      const rt = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime
        : (typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime : null);
      if (!rt || !rt.getURL) return '';
      return '@import url("' + rt.getURL('ax-ui.css') + '");\n' +
             '@import url("' + rt.getURL('content.css') + '");\n';
    } catch (e) { return ''; }
  };

  // Базовое оформление хоста внутри shadow root с гарантированным сбросом box-sizing
  // и системным шрифтом (не вызываем getComputedStyle на неотсоединённом узле, чтобы не
  // подхватывать serif/Times New Roman и нулевые границы).
  function panelShadowCss(host) {
    return ':host { display: block; box-sizing: border-box; width: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.45; text-align: left; }\n' +
           ':host *, :host *::before, :host *::after { box-sizing: border-box; }\n';
  }

  // Создаёт host + закрытый shadow root и проксирует DOM-запросы, чтобы
  // существующий код панели продолжал работать с `panel.$(...)`.
  /* Токены темы объявлены в ax-ui.css на :root, но :root — это документ, а мы
     внутри shadow root: переменные оттуда не наследуются. Поэтому каждый
     закрытый shadow-хост обязан получить их явно. Забыть про это — значит
     получить модалку с прозрачным фоном (background: var(--ax-surface) → none).
     Ставим токены сразу при создании хоста, а не по месту использования. */
  AX.createShadowPanel = function () {
    const host = document.createElement('div');
    host.className = 'ax-exec-panel';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = AX.shadowCssImport() + panelShadowCss(host);
    const content = document.createElement('div');
    content.className = 'ax-shadow-content';
    shadow.appendChild(style);
    shadow.appendChild(content);
    // Очищаем отключённые элементы, чтобы не удерживать память в долгих чатах
    for (let i = SHADOW_HOSTS.length - 1; i >= 0; i--) {
      if (!SHADOW_HOSTS[i].isConnected) SHADOW_HOSTS.splice(i, 1);
    }
    SHADOW_HOSTS.push(host);
    if (SHADOW_HOSTS.length > 50) SHADOW_HOSTS.shift();
    host.$ = (sel) => content.querySelector(sel);
    host.$$ = (sel) => content.querySelectorAll(sel);
    host.innerContent = content;
    AX.applyPanelAppearance(host);
    return host;
  };

  // Модалка подтверждения: тот же закрытый shadow root. Иначе page-JS мог
  // напрямую «нажать» кнопку «Выполнить» в диалоге подтверждения.
  AX.createShadowModal = function () {
    const backdrop = document.createElement('div');
    backdrop.className = 'ax-modal-backdrop';
    const shadow = backdrop.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = AX.shadowCssImport();
    const content = document.createElement('div');
    content.className = 'ax-shadow-content';
    shadow.appendChild(style);
    shadow.appendChild(content);
    backdrop.$ = (sel) => content.querySelector(sel);
    backdrop.$$ = (sel) => content.querySelectorAll(sel);
    backdrop.innerContent = content;
    // Токены темы — сразу на хосте (см. комментарий у createShadowPanel).
    AX.applyPanelAppearance(backdrop);
    return backdrop;
  };

  // ---------- панель под блоком ----------
  /* Применяет (или снимает) свёрнутое состояние к блоку вывода.
   * outBox — .ax-exec-output, hint — .ax-noisy-hint. Возвращает true, если
   * вывод признан шумным и свёрнут. */
  AX.collapseNoisyOutput = function (outBox, hint, text) {
    if (!outBox || !hint) return false;
    hint.textContent = '';
    hint.className = 'ax-noisy-hint';
    outBox.classList.remove('ax-noisy');
    outBox.onclick = null;
    if (AX.settings.noisyCollapse === false) return false;

    let info = { noisy: false, total: 0 };
    try { info = AX.isNoisyOutput(text); } catch (e) { /* ignore */ }
    if (!info.noisy) return false;

    const show = (collapsed) => {
      outBox.classList.toggle('ax-noisy', collapsed);
      hint.classList.add('on');
      hint.textContent = '';
      hint.appendChild(AX.icon(collapsed ? 'chevron' : 'check'));
      const label = document.createElement('span');
      label.textContent = collapsed
        ? 'Вывод большой (' + info.total + ' строк) — показать полностью'
        : 'Свернуть вывод (' + info.total + ' строк)';
      hint.appendChild(label);
    };

    let collapsed = true;
    show(true);
    const toggle = () => { collapsed = !collapsed; show(collapsed); };
    hint.onclick = (e) => {
      if (!AX.assumeTrustedEvents && e && e.isTrusted === false) return;
      toggle();
    };
    // Клик по самому блоку тоже раскрывает — привычнее, чем искать кнопку.
    outBox.onclick = () => { if (collapsed) toggle(); };
    return true;
  };

  AX.buildPanel = function (pre, info, command, flags) {
    flags = flags || {};
    const createdCmd = (command || '').trim();
    const panel = AX.createShadowPanel();
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) panel.classList.add('ax-dark');
    // Повторяем применение темы: настройки могли прийти уже после создания
    // хоста (createShadowPanel вызывает applyPanelAppearance сам).
    AX.applyPanelAppearance(panel);

    panel.innerContent.innerHTML =
      '<div class="ax-exec-header">' +
        '<span class="ax-exec-badge"></span>' +
        '<span class="ax-runner-wrap">' +
          '<span class="ax-runner-label">среда</span>' +
          '<select class="ax-runner-select" title="Среда выполнения (можно переключить)"></select>' +
        '</span>' +
        '<button class="ax-btn ax-btn-run"></button>' +
        '<button class="ax-btn ax-btn-copy ax-btn-icon" title="Скопировать команду"></button>' +
      '</div>' +
      '<div class="ax-exec-cmd-preview" role="button" tabindex="0" title="Показать команду полностью">' +
        '<span class="ax-preview-text"></span>' +
        '<span class="ax-preview-hint"></span>' +
      '</div>' +
      '<div class="ax-exec-status"></div>' +
      '<div class="ax-exec-explain"></div>' +
      '<div class="ax-exec-output" style="display:none"></div>' +
      '<div class="ax-noisy-hint"></div>' +
      '<div class="ax-exec-after" style="display:none">' +
        '<button class="ax-btn ax-btn-insert"></button>' +
        '<button class="ax-btn ax-btn-fix" style="display:none" title="Спросить ИИ, как исправить ошибку"></button>' +
        '<button class="ax-btn ax-btn-copy ax-btn-copy-out ax-btn-icon" title="Скопировать вывод"></button>' +
      '</div>';

    // Иконки и подписи кнопок собираем программно (без эмодзи — одинаковый вид
    // на Windows/macOS/Linux и аккуратнее смотрится).
    const badge = panel.$('.ax-exec-badge');
    badge.textContent = '';
    badge.appendChild(AX.icon('bolt'));
    const badgeText = document.createElement('span');
    badgeText.textContent = 'EXECUTE';
    badge.appendChild(badgeText);

    AX.setBtnLabel(panel.$('.ax-btn-run'), 'play', 'Выполнить');
    AX.setBtnLabel(panel.$('.ax-btn-copy'), 'copy', '');
    AX.setBtnLabel(panel.$('.ax-btn-insert'), 'chat', 'В чат');
    AX.setBtnLabel(panel.$('.ax-btn-fix'), 'sparkles', 'Как исправить');
    AX.setBtnLabel(panel.$('.ax-btn-copy-out'), 'copy', '');

    // Структура предпросмотра команды: иконка-состояние, текст и подсказка.
    const previewBox = panel.$('.ax-exec-cmd-preview');
    previewBox.insertBefore(AX.icon('chevron', 'ax-preview-ico'), previewBox.firstChild);

    if (flags.weak) {
      panel.classList.add('ax-weak');
      badgeText.textContent = 'EXECUTE?';
      const note = document.createElement('span');
      note.className = 'ax-chip ax-chip-warn';
      note.textContent = AX.settings.autoWeak
        ? 'нестрогая находка — автозапуск разрешён'
        : 'нестрогая находка — только вручную';
      panel.$('.ax-exec-header').insertBefore(note, panel.$('.ax-runner-wrap'));
    }
    const runnerSelect = panel.$('.ax-runner-select');
    AX.fillRunnerSelect(runnerSelect, AX.memGet(command) || info.runner);
    let currentCommand = command;
    runnerSelect.onchange = () => AX.memSet(currentCommand, runnerSelect.value);
    function panelRunner() {
      try { return (runnerSelect && runnerSelect.value) || info.runner; }
      catch (e) { return info.runner; }
    }
    function maybeResniff(cmd) {
      try {
        if (runnerSelect.value === 'shell' && info.runner === 'shell' && !AX.memGet(cmd)) {
          const sn = D.sniffRunner(cmd);
          if (sn) runnerSelect.value = sn;
        }
      } catch (e) { /* ignore */ }
      return panelRunner();
    }
    let previewExpanded = false;
    let previewCmd = command;
    renderPreview();
    previewBox.onclick = () => { previewExpanded = !previewExpanded; renderPreview(); };
    previewBox.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); previewExpanded = !previewExpanded; renderPreview(); }
    };

    const btnRun = panel.$('.ax-btn-run');
    const btnCopy = panel.$('.ax-btn-copy');
    const btnInsert = panel.$('.ax-btn-insert');
    const btnFix = panel.$('.ax-btn-fix');
    const btnCopyOut = panel.$('.ax-btn-copy-out');
    const status = panel.$('.ax-exec-status');
    const outBox = panel.$('.ax-exec-output');
    const after = panel.$('.ax-exec-after');
    let lastFormatted = '';
    let lastChatFormatted = '';
    let lastRunResult = null;
    let lastRunCmd = '';
    let lastRunRunner = '';
    let currentRunId = null;
    let running = false;

    function renderPreview() {
      const box = panel.$('.ax-exec-cmd-preview');
      const text = box.querySelector('.ax-preview-text');
      const hint = box.querySelector('.ax-preview-hint');
      if (!text) return;
      const live = (pre && pre.isConnected ? D.getCodeText(pre) : '') || previewCmd || '';
      previewCmd = live;
      const cmd = live;
      const lines = cmd.split('\n');
      const multi = lines.length > 1;
      // Сколько строк показывать в развёрнутом виде: настройка previewLines,
      // 0 = показать всё. Свернуть обратно можно кликом.
      const limit = Math.max(0, Math.min(500, +AX.settings.previewLines || 0));
      if (previewExpanded) {
        let shown = cmd;
        let hidden = 0;
        if (limit > 0 && lines.length > limit) {
          shown = lines.slice(0, limit).join('\n');
          hidden = lines.length - limit;
        }
        text.textContent = shown || '(пустая команда)';
        if (hint) hint.textContent = hidden ? 'свернуть · ещё ' + hidden + ' стр.' : 'свернуть';
        box.classList.add('expanded');
        box.title = 'Свернуть';
      } else {
        text.textContent = lines[0] || '(пустая команда)';
        if (hint) hint.textContent = multi ? 'ещё ' + (lines.length - 1) + ' стр.' : '';
        box.classList.remove('expanded');
        box.title = 'Показать команду полностью' + (limit > 0 && lines.length > limit ? ' (первые ' + limit + ' стр.)' : '');
      }
    }

    btnCopy.onclick = async () => {
      const ok = await AX.copyToClipboard(D.getCodeText(pre) || command);
      AX.toast(ok ? 'Команда скопирована' : 'Не удалось скопировать');
    };

    function refreshPreview(cmd) { previewCmd = cmd; renderPreview(); }

    /* Сворачивание «простыни»: длинные однотипные листинги (npm install дерево
     * файлов) занимают экраны, а нужен обычно только хвост. Оставляем верх
     * блока с градиентом и кнопку «показать все N строк». Логика вынесена в
     * AX.collapseNoisyOutput, чтобы ею пользовались и полигон, и тесты. */
    function applyNoisyCollapse(text) {
      AX.collapseNoisyOutput(panel.$('.ax-exec-output'), panel.$('.ax-noisy-hint'), text);
    }

    /* Понятное объяснение ошибки под статусом: «что случилось + что сделать».
     * Исходный вывод не заменяем — он остаётся в блоке результата. */
    function showExplain(result, okExit) {
      const box = panel.$('.ax-exec-explain');
      if (!box) return;
      box.textContent = '';
      box.className = 'ax-exec-explain';
      if (okExit) return;
      let info = null;
      try { info = D.describeFailure(result); } catch (e) { info = null; }
      if (!info) return;
      box.appendChild(AX.icon('warn'));
      const text = document.createElement('span');
      const title = document.createElement('b');
      title.textContent = info.title;
      text.appendChild(title);
      if (info.hint) {
        text.appendChild(document.createTextNode(' — ' + info.hint));
      }
      box.appendChild(text);
      box.classList.add('on');
      box.setAttribute('data-reason', info.id);
    }

    async function doRun(cmdOverride, isAuto, onDone) {
      const done = () => { try { onDone && onDone(); } catch (e) { /* ignore */ } };
      if (running) {
        if (mcpRunning) {
          AX.toast('MCP-вызов нельзя прервать — дождись ответа инструмента');
        } else if (currentRunId) {
          sendAbort(currentRunId);
          AX.toast('Прерываю процесс…');
        } else {
          AX.toast('Уже выполняется — дождись результата');
        }
        done();
        return;
      }
      running = true;
      currentRunId = 'ax-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      // MCP идёт другим маршрутом (AX_MCP_CALL), run_id на сервер не уходит —
      // значит, /abort для него бессмысленен. Флаг нужен, чтобы не обещать
      // пользователю прерывание, которого не будет.
      let mcpRunning = false;
      let runFinished = false;
      let runStatusSent = false;
      let runStatusTimer = null;
      let staleTimer = null;
      const fin = () => {
        running = false;
        mcpRunning = false;
        currentRunId = null;
        if (runStatusTimer) { clearTimeout(runStatusTimer); runStatusTimer = null; }
        if (staleTimer) { clearTimeout(staleTimer); staleTimer = null; }
        btnRun.classList.remove('ax-btn-abort');
        btnRun.disabled = false;
        AX.setBtnLabel(btnRun, 'play', 'Выполнить');
        btnRun.title = '';
        done();
      };
      if (!isAuto) { AX.loopBlocked = false; AX.lastAutoCommands = []; }
      const cmd = ((cmdOverride != null ? cmdOverride : D.getCodeText(pre)) || '').trim();
      if (!cmd) { AX.toast('Пустая команда'); fin(); return; }
      lastChatFormatted = '';
      lastFormatted = '';
      refreshPreview(cmd);
      let runRunner = maybeResniff(cmd);
      const mySeq = ++AX.axSeq;
      // MCP всегда требует подтверждения, даже при автопилоте: инструмент
      // может исполнять произвольный код (execute_blender_code, run_code),
      // и whitelist такие вызовы не покрывает. Раньше MCP-блоки уходили на
      // выполнение молча — модель могла сама выполнить код в Blender/Godot.
      const mcpHard = runRunner === 'mcp' && D.mcpBlockDanger(cmd) === 'hard';
      if (mcpHard || (!isAuto && AX.settings.requireConfirm)) {
        const beforeModal = panelRunner();
        const res = await AX.confirmModal({
          lang: info.lang, runner: runRunner, command: cmd,
          danger: mcpHard ? 'hard' : null,
          note: mcpHard ? 'MCP-инструмент исполняет код или меняет проект — подтверди, что это нужно' : null,
        });
        if (!res || !res.ok) {
          stopAutoTimer();
          autoHandle.finish();
          status.className = 'ax-exec-status';
          status.textContent = 'Действие отменено пользователем — нажмите «Выполнить» для запуска.';
          fin();
          return;
        }
        runRunner = res.runner || runRunner;
        if (runRunner !== beforeModal) { try { AX.memSet(cmd, runRunner); } catch (e) { /* ignore */ } }
        try { runnerSelect.value = runRunner; } catch (e) { /* ignore */ }
      }
      stopAutoTimer();
      mcpRunning = runRunner === 'mcp';
      btnRun.disabled = false;
      if (mcpRunning) {
        // Прерывать MCP нечем (у /abort нет run_id инструмента), поэтому кнопка
        // не должна выглядеть как «Прервать»: она лишь сообщит об этом.
        btnRun.classList.remove('ax-btn-abort');
        AX.setBtnLabel(btnRun, 'play', 'MCP…');
        btnRun.title = 'MCP-вызов нельзя прервать — дождись ответа инструмента';
      } else {
        btnRun.classList.add('ax-btn-abort');
        AX.setBtnLabel(btnRun, 'stop', 'Прервать');
        btnRun.title = 'Остановить выполнение процесса';
      }
      status.className = 'ax-exec-status ax-running';
      status.textContent = isAuto ? 'Автопилот: выполняется…' : 'Выполняется локально…';
      outBox.style.display = 'none';
      after.style.display = 'none';
      if (btnFix) btnFix.style.display = 'none';

      if (AX.settings.autoInsert) {
        runStatusTimer = setTimeout(() => {
          if (runFinished || runStatusSent) return;
          runStatusSent = true;
          AX.noteToChat('\n[LOCAL EXEC] seq=' + mySeq + ' status=running runner=' + runRunner + '\n$ ' + AX.echoCommand(cmd, AX.settings.echoMode) + '\n');
        }, 1200);
      }
      staleTimer = setTimeout(() => {
        if (!runFinished && !runStatusSent) {
          runStatusSent = true;
          AX.noteToChat('\n[LOCAL EXEC] seq=' + mySeq + ' status=running runner=' + runRunner + ' (длительное выполнение…)\n');
        }
      }, 30000);

      sendRun(cmd, runRunner, async (resp) => {
          runFinished = true;
          if (runStatusTimer) { clearTimeout(runStatusTimer); runStatusTimer = null; }
          if (staleTimer) { clearTimeout(staleTimer); staleTimer = null; }
          // Панель считается завершённой при ЛЮБОМ исходе (успех, ошибка,
          // блокировка whitelist). Раньше finish() вызывался только в ветке
          // успеха, поэтому после ошибки флаг done оставался false и панель
          // снова попадала под applyPendingAuto()/retry() — уже упавшая
          // команда запускалась повторно.
          autoHandle.finish();
          btnRun.classList.remove('ax-btn-abort');
          btnRun.disabled = false;
          AX.setBtnLabel(btnRun, 'play', 'Выполнить');
          btnRun.title = '';
          if (!resp) {
            AX.noteToChat('\n[LOCAL EXEC RESULT] seq=' + mySeq + ' status=error runner=' + runRunner + ' exit=1 executed=no\n$ ' + AX.echoCommand(cmd, AX.settings.echoMode) + '\nнет ответа от расширения\n');
            status.className = 'ax-exec-status ax-err'; status.textContent = 'Нет ответа от расширения.'; fin(); return;
          }
          if (!resp.ok) {
            AX.noteToChat('\n[LOCAL EXEC RESULT] seq=' + mySeq + ' status=error runner=' + runRunner + ' exit=1 executed=no\n$ ' + AX.echoCommand(cmd, AX.settings.echoMode) + '\n' + resp.error + '\n');
            const looksConn = /fetch|abort|network|ожидания|ECONN|Failed/i.test(resp.error || '');
            status.className = 'ax-exec-status ax-err';
            status.textContent = 'Ошибка: ' + resp.error + (looksConn ? ' — запущен ли server.py?' : '');
            AX.toast(resp.error);
            fin();
            return;
          }
          const r = resp.result || {};
          lastRunResult = r;
          lastRunCmd = cmd;
          lastRunRunner = runRunner;
          if (r.blocked) {
            AX.noteToChat('\n[LOCAL EXEC RESULT] seq=' + mySeq + ' status=blocked runner=' + runRunner + ' exit=1 executed=no reason=whitelist\n$ ' + AX.echoCommand(cmd, AX.settings.echoMode) + '\n' + (r.error || '') + '\n');
            status.className = 'ax-exec-status ax-err';
            status.textContent = 'Whitelist: ' + (r.error || 'команда не разрешена');
            AX.toast(r.error || 'Заблокировано whitelist');
            fin();
            return;
          }
          AX.markExecuted(cmd, r.runner || runRunner);
          try { AX.logCommand(cmd, r.runner || runRunner, r.exit_code, r.blocked ? 'blocked' : 'done'); } catch (e) { /* ignore */ }
          try { AX.recordRun(r.runner || runRunner, r.view ? true : r.exit_code === 0, r.blocked ? 'blocked' : 'done', { auto: isAuto }); } catch (e) { /* ignore */ }
          lastFormatted = AX.formatRunResult(cmd, runRunner, r, mySeq, 'full');
          lastChatFormatted = AX.formatRunResult(cmd, runRunner, r, mySeq, AX.settings.echoMode);
          if (r.venv) {
            let venvBadge = panel.$('.ax-venv-badge');
            if (!venvBadge) {
              venvBadge = document.createElement('span');
              venvBadge.className = 'ax-venv-badge';
              const runnerWrap = panel.$('.ax-runner-wrap');
              if (runnerWrap) runnerWrap.appendChild(venvBadge);
            }
            const parts = r.venv.replace(/\\/g, '/').split('/');
            const shortName = (parts.length >= 2 ? parts[parts.length - 2] : 'venv');
            venvBadge.textContent = '';
            venvBadge.appendChild(AX.icon('terminal'));
            const venvLabel = document.createElement('span');
            venvLabel.textContent = shortName;
            venvBadge.appendChild(venvLabel);
            venvBadge.title = 'Virtualenv: ' + r.venv;
          }
          if (r.view) {
            try { AX.renderView(panel, r.view); } catch (e) { /* ignore */ }
            if (r.view.data_url) {
              try {
                const viewTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error('view insert timeout')), 15000));
                await Promise.race([AX.insertImageIntoChat(r.view), viewTimeout]);
              } catch (e) { console.warn('[AX] view insert:', e); }
            }
          }
          const okExit = r.view ? true : (r.exit_code === 0);
          status.className = 'ax-exec-status ' + (okExit ? 'ax-ok' : 'ax-err');
          if (r.aborted) {
            status.textContent = 'Команда прервана пользователем (exit=130) #' + mySeq;
          } else if (r.view) {
            status.textContent = 'view: ' + r.view.path + ' (' + r.view.mime + ', ' + Math.round(r.view.size / 1024) + ' KB) #' + mySeq;
          } else {
            status.textContent = (okExit ? 'exit=0' : 'exit=' + r.exit_code) + ' #' + mySeq + ' • stdout: ' + (r.stdout || '').length + ' симв. • stderr: ' + (r.stderr || '').length + ' симв.';
          }
          outBox.textContent = lastFormatted;
          outBox.style.display = 'block';
          after.style.display = 'flex';
          if (btnFix) {
            btnFix.style.display = (!okExit && !r.aborted) ? 'inline-flex' : 'none';
          }
          // Человеческое объяснение провала: сырой stderr понятен не всем, а
          // ИИ в чате видит только текст — поэтому подсказка идёт и на панель.
          showExplain(r, okExit);
          applyNoisyCollapse(lastFormatted);
          AX.playBeep(okExit);
          AX.notifyDone(okExit, cmd);
          if (AX.settings.collapseAfterRun) panel.classList.add('ax-collapsed');
          if (AX.settings.autoInsert && lastChatFormatted) {
            try {
              const input = AX.insertIntoChat('\n```text\n' + lastChatFormatted + '\n```\n');
              if (!input) {
                AX.toast('Поле чата не найдено — результат в буфере обмена');
              } else if (input.__axInsertDuplicate) {
                // Такой результат уже висит в поле (панель-дубль после
                // перерисовки чата). Отправлять его второй раз нельзя: ИИ
                // получил бы два одинаковых сообщения.
              } else if (AX.settings.autoSend) {
                // Если в очереди есть ещё НЕ выполненные блоки (несколько блоков
                // в одном сообщении), не отправляем чат сейчас — даём им
                // выполниться и вставить результат. Один результат = одно
                // сообщение, порядок = порядок выполнения.
                //
                // Регрессия: раньше проверялась просто длина очереди, а сама
                // завершённая панель из очереди не удалялась. В сообщении с
                // тремя блоками первый и второй так и не отправляли результат,
                // а очередь после завершения становилась пустой — итог: блоков
                // больше одного, а автоотправка молчит.
                if (AX.dequeueAuto) AX.dequeueAuto(autoHandle);
                const pending = (AX.autoQueue || []).filter((h) => h !== autoHandle && !h.done);
                if (pending.length > 0) {
                  // ждём выполнения оставшихся блоков в очереди
                } else {
                  AX.autoSendToChat(input, fin);
                  return;
                }
              }
            } catch (e) { console.warn('[AX] insert:', e); }
          }
          // Если результат не ушёл в чат, служебный маркер «status=running»
          // остался бы висеть в поле ввода навсегда. Убираем его — иначе он
          // уедет в чат в следующем же сообщении.
          if (!AX.settings.autoInsert || !lastChatFormatted) {
            try {
              const box = AX.findChatInput();
              if (box && AX.stripExecMarkers) AX.stripExecMarkers(box);
            } catch (e) { /* ignore */ }
          }
          fin();
        },
        currentRunId
      );
    }

    // Страховка от синтетических кликов из page-JS: выполняем/включаем
    // автопилот только по настоящему действию пользователя. Кнопки внутри
    // закрытого shadow root и так недоступны странице, это второй барьер.
    // AX.assumeTrustedEvents — ТОЛЬКО для юнит-тестов: jsdom не умеет
    // выставлять isTrusted=true, и без флага нельзя проверить сам путь запуска.
    function trustedClick(e) {
      if (AX.assumeTrustedEvents) return true;
      if (e && e.isTrusted === false) {
        AX.toast('Клик сгенерирован скриптом — игнорирую');
        return false;
      }
      return true;
    }

    panel.$('.ax-btn-run').onclick = (e) => {
      if (!trustedClick(e)) return;
      if (running && currentRunId) {
        // MCP-вызов прервать нельзя: сервер держит один запрос до своего
        // таймаута, у него нет run_id в /abort. Раньше кнопка бодро писала
        // «Останавливаю процесс…» и ничего не делала — врали пользователю.
        if (mcpRunning) {
          AX.toast('MCP-вызов нельзя прервать — дождись ответа инструмента');
          return;
        }
        AX.toast('Останавливаю процесс…');
        sendAbort(currentRunId);
        return;
      }
      stopAutoTimer();
      dequeueAuto(autoHandle);
      doRun(null, false);
    };

    // ---------- автозапуск этой панели ----------
    let autoTimer = null;
    let settleCancelFn = null;
    let autoCancelled = false;
    let phase2 = false;
    let forceAutoOnce = false;

    function stopAutoTimer(msg) {
      autoCancelled = true;
      if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
      if (settleCancelFn) { settleCancelFn(); settleCancelFn = null; }
      const cb = panel.$('.ax-btn-cancel-auto');
      if (cb) cb.remove();
      if (msg) { status.className = 'ax-exec-status'; status.textContent = msg; }
    }

    function startAuto() {
      if (autoHandle.started || autoHandle.done || autoCancelled) return;
      if (flags.weak && !AX.settings.autoWeak) {
        status.className = 'ax-exec-status';
        status.textContent = MSG_WEAK_AUTO_OFF;
        return;
      }
      if (!AX.settings.autoExecute) return;
      if (AX.loopBlocked) {
        status.className = 'ax-exec-status';
        status.textContent = MSG_LOOP_OFF;
        return;
      }
      // started выставляем ТОЛЬКО после успешной проверки всех условий.
      // Раньше флаг ставился до проверок, и панель, заблокированная на момент
      // скана (loop-guard или выключенный автозапуск), навсегда теряла
      // возможность стартовать позже — applyPendingAuto() видел started=true
      // и пропускал её.
      autoHandle.started = true;
      ensureCancelBtn();
      enqueueAuto(autoHandle);
    }

    function ensureCancelBtn() {
      if (panel.$('.ax-btn-cancel-auto')) return;
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'ax-btn ax-btn-copy ax-btn-cancel-auto';
      AX.setBtnLabel(cancelBtn, 'stop', 'Отмена авто');
      cancelBtn.onclick = () => { stopAutoTimer('Автозапуск отменён — нажмите «Выполнить» вручную.'); dequeueAuto(autoHandle); };
      panel.$('.ax-exec-header').appendChild(cancelBtn);
    }

    function showQueued(i) {
      if (phase2 || autoHandle.done || autoCancelled) return;
      status.className = 'ax-exec-status ax-running';
      status.textContent = i === 0 ? 'Автопилот: подготовка…' : 'Автопилот: в очереди (#' + (i + 1) + ')…';
    }

    function runAutoNow(onDone) {
      const finQ = () => { try { onDone && onDone(); } catch (e) { /* ignore */ } };
      const bypassChecks = forceAutoOnce;
      forceAutoOnce = false;
      if (autoCancelled || autoHandle.done) { finQ(); return; }
      if (!AX.settings.autoExecute) {
        stopAutoTimer('Автовыполнение выключено в настройках — нажмите «Выполнить» вручную.');
        finQ(); return;
      }
      if (flags.weak && !AX.settings.autoWeak) {
        stopAutoTimer(MSG_WEAK_AUTO_OFF);
        autoHandle.finish();
        finQ(); return;
      }
      if (AX.loopBlocked) {
        stopAutoTimer(MSG_LOOP_OFF);
        finQ(); return;
      }
      phase2 = true;
      const runLim = +AX.settings.maxAutoRuns || 0;
      if (runLim > 0 && AX.autoRunCount >= runLim) {
        stopAutoTimer(' Лимит автозапусков (' + runLim + ') на вкладку исчерпан — дальше вручную.');
        autoHandle.finish();
        finQ(); return;
      }
      status.className = 'ax-exec-status ax-running';
      status.textContent = 'Автопилот: жду конца генерации…';
      settleCancelFn = AX.waitForSettle(pre, (settled) => {
        settleCancelFn = null;
        try {
          if (autoCancelled) { finQ(); return; }
          const cmd = (settled || '').trim();
          refreshPreview(cmd);
          if (!cmd) {
            stopAutoTimer('Пустая команда — пропуск.');
            autoHandle.finish();
            finQ(); return;
          }
          maybeResniff(cmd);
          if (D.isHardDangerous(cmd)) {
            stopAutoTimer('Опасная команда: только вручную кнопкой «Выполнить».');
            autoHandle.finish();
            finQ(); return;
          }
          const dup = AX.dupAge(cmd, panelRunner());
          if (dup > 0) {
            stopAutoTimer('Дубль: такая команда уже выполнялась ' + dup + 'с назад — пропуск (нажми «Выполнить» для повтора).');
            autoHandle.finish();
            finQ(); return;
          }
          if (!bypassChecks) {
            if (AX.sessionExecuted && AX.sessionExecuted.has(AX.autoRunKey(cmd, panelRunner()))) {
              stopAutoTimer('Уже выполнялась в этой сессии — для повторного запуска нажмите «Выполнить».');
              autoHandle.finish();
              finQ(); return;
            }
            const hist = AX.historyAge(cmd, panelRunner());
            if (hist > 0) {
              stopAutoTimer('Уже выполнялась раньше (' + AX.fmtAge(hist) + ' назад) — пропуск (нажми «Выполнить» для повтора).');
              autoHandle.finish();
              finQ(); return;
            }
            if (!flags.forced && Date.now() - AX.AX_BOOT < AX.BOOT_GRACE_MS && createdCmd && cmd === createdCmd) {
              stopAutoTimer('Блок уже был на странице при загрузке — автозапуск пропущен (нажми «Выполнить»).');
              autoHandle.finish();
              finQ(); return;
            }
          }
          refreshPreview(cmd);
          const loopCheck = (AX.isLoopDetected ? AX.isLoopDetected(AX.lastAutoCommands, cmd) : { loop: false });
          AX.lastAutoCommands.push(cmd);
          if (AX.lastAutoCommands.length > 10) AX.lastAutoCommands.shift();
          if (loopCheck.loop) {
            AX.loopBlocked = true;
            stopAutoTimer(' Зацикливание ИИ (' + loopCheck.reason + ') — автопилот остановлен, дальше вручную.');
            autoHandle.finish();
            AX.toast('Зацикливание ИИ — ' + loopCheck.reason);
            finQ(); return;
          }
          const d = +AX.settings.autoDelay;
          const left0 = (Number.isFinite(d) ? Math.max(0, Math.min(30, d)) : 3);
          const fireAt = Date.now() + left0 * 1000;
          const tick = () => {
            const rem = Math.max(0, Math.ceil((fireAt - Date.now()) / 1000));
            status.textContent = 'Автозапуск через ' + rem + 'с… (Отмена авто — остановить)';
          };
          const fire = () => {
            AX.autoRunCount++;
            AX.markAutoRun(cmd, panelRunner());
            const cb = panel.$('.ax-btn-cancel-auto');
            if (cb) cb.remove();
            doRun(cmd, true, finQ);
          };
          if (left0 <= 0) { fire(); return; }
          tick();
          autoTimer = setInterval(() => {
            if (autoCancelled) { if (autoTimer) clearInterval(autoTimer); autoTimer = null; finQ(); return; }
            if (Date.now() >= fireAt) { if (autoTimer) clearInterval(autoTimer); autoTimer = null; fire(); }
            else tick();
          }, 1000);
        } catch (e) { console.warn('[AX] auto:', e); stopAutoTimer('Ошибка автозапуска — нажми «Выполнить» вручную.'); finQ(); }
      });
    }

    panel.$('.ax-btn-insert').onclick = () => {
      const forChat = lastChatFormatted || lastFormatted;
      try { AX.insertIntoChat('\n```text\n' + forChat + '\n```\n'); } catch (e) { /* ignore */ }
      AX.silentCopy(forChat);
    };
    if (btnFix) {
      btnFix.onclick = () => {
        if (!lastRunResult) return;
        const fixPrompt = AX.formatFixPrompt(lastRunCmd || command, lastRunRunner || panelRunner(), lastRunResult);
        try { AX.insertIntoChat(fixPrompt); } catch (e) { /* ignore */ }
        AX.silentCopy(fixPrompt);
        AX.toast('Запрос на исправление вставлен в чат');
      };
    }
    panel.$('.ax-btn-copy-out').onclick = async () => {
      const ok = await AX.copyToClipboard(lastFormatted);
      AX.toast(ok ? 'Вывод скопирован' : 'Не удалось скопировать');
    };

    const autoHandle = {
      el: panel, started: false, done: false, claimed: false,
      finish() { this.done = true; },
      cancel(msg) {
        stopAutoTimer(msg);
        this.finish();
      },
      start() { startAuto(); },
      showQueued(i) { showQueued(i); },
      runNow(cb) { runAutoNow(cb); },
      /* Возобновление автопилота. */
      retry() {
        if (this.done) {
          const wasQueued = AX.autoQueue.indexOf(this) !== -1 || AX.currentAuto === this;
          if (wasQueued) AX.dequeueAuto(this);
          this.done = false;
        } else {
          const ix = AX.autoQueue.indexOf(this);
          if (ix >= 0) AX.autoQueue.splice(ix, 1);
        }
        this.claimed = false;
        this.started = false;
        autoCancelled = false;
        // Фазовая защёлка runAutoNow() гасит показ статуса «в очереди»
        // (showQueued выходит, если phase2=true). Без сброса панель, однажды
        // дошедшая до фазы выполнения, больше не показывала, что стоит в
        // очереди за другой активной панелью.
        phase2 = false;
        this.start();
      },
    };
    AX.livePanels.push(autoHandle);
    panel._axStart = () => { try { autoHandle.start(); } catch (e) { console.warn('[AX] autostart:', e); } };

    // Быстрое включение автопилота с панели
    (function addQuickAuto() {
      const needExec = !AX.settings.autoExecute || (flags.weak && !AX.settings.autoWeak);
      if (!needExec || autoHandle.done) return;
      const q = document.createElement('button');
      q.className = 'ax-btn ax-btn-copy ax-btn-quickauto';
      AX.setBtnLabel(q, 'robot', 'Включить авто');
      q.title = 'Включить полный автопилот (выполнение + вставка + отправка) и сохранить в настройках';
      q.onclick = async (e) => {
        // Включение автопилота = разрешение на неавтоматические запуски,
        // поэтому только настоящее действие пользователя.
        if (!trustedClick(e)) return;
        try {
          if (!AX.ctxAlive()) { AX.handleDeadContext(); return; }
          const patch = { autoExecute: true, autoInsert: true, autoSend: true };
          if (flags.weak) patch.autoWeak = true;
          const b = typeof browser !== 'undefined' ? browser : chrome;
          await (b.storage.sync.set ? b.storage.sync.set(patch) : new Promise((res) => chrome.storage.sync.set(patch, res)));
          Object.assign(AX.settings, patch);
          const note = Array.prototype.slice.call(panel.$$('.ax-exec-header div'))
            .filter((el) => el.tagName === 'DIV')[0];
          if (note && flags.weak) note.textContent = 'находка нестрогая (EXECUTE?) — автозапуск разрешён';
          AX.toast('Автопилот включён полностью (выполнение + вставка + отправка)');
          q.remove();
          AX.loopBlocked = false;
          AX.lastAutoCommands = [];
          forceAutoOnce = true;
          autoHandle.retry();
        } catch (e) { AX.toast('Не удалось сохранить настройку'); }
      };
      panel.$('.ax-exec-header').appendChild(q);
    })();

    return panel;
  };

  console.log('[AX] panel loaded');
})();
