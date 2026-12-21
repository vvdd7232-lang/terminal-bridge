/* TerminalBridge — powered by Marusya — ax-core.js
 * Ядро content-script: namespace AX, настройки, безопасная отправка сообщений,
 * работа с полем ввода чата, тосты, форматирование результата, память выбора
 * среды, история выполнения. Без автопилота и без панели (они в ax-panel.js).
 *
 * Все модули content-script'а разделяют один namespace: window.AX.
 */
(function () {
  'use strict';

  if (window.AX && window.AX.__coreLoaded) return; // защита от двойной загрузки

  const D = window.AXDetector;
  if (!D) {
    console.error('[AX] ax-detector.js не загружен — core не может стартовать');
    return;
  }

  const AX = window.AX = window.AX || {};
  AX.__coreLoaded = true;

  AX.DEFAULTS = {
    serverUrl: 'http://127.0.0.1:8765',
    timeout: 30,
    requireConfirm: true,
    maxOutputChars: 32000,
    autoExecute: false,
    autoInsert: false,
    autoSend: false,
    autoDelay: 3,
    looseSearch: true,
    autoWeak: false,
    maxAutoRuns: 0,
    defaultRunner: 'shell',
    showToasts: true,
    defaultCwd: '',
    authToken: '',
    uiTheme: 'auto',
    panelSize: 'normal',
    collapseAfterRun: false,
    soundOnComplete: false,
    browserNotify: false,
    echoMode: 'short',
    previewLines: 12,
    paletteEnabled: true,
    noisyCollapse: true,
    mcpEnabled: false,
    // Внешний вид: палитра, скругление, стиль кнопок, плотность, стиль
    uiPalette: 'indigo',
    uiRadius: 'soft',
    uiBtnStyle: 'soft',
    catMode: false,
    uiDensity: 'normal',
    uiStyle: 'linear',
  };
  AX.settings = { ...AX.DEFAULTS };

  // --- сквозное состояние (одно на вкладку) ---
  AX.axSeq = 0;
  AX.livePanels = [];
  AX.foundToastShown = false;
  AX.autoRunCount = 0;
  AX.lastAutoCommands = [];
  AX.loopBlocked = false;
  AX.sessionExecuted = new Set();
  AX.AX_SESSION = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  AX.AX_BOOT = Date.now();
  AX.BOOT_GRACE_MS = 15000;
  AX.autoQueue = [];
  AX.autoActive = false;
  AX.currentAuto = null;
  AX.observer = null;
  AX.serverTimer = null;
  AX.scanTimer = null;
  AX.deadNotified = false;

  // --- утилиты, зависящие от chrome.* ---
  AX.ctxAlive = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser.runtime : (window.chrome && chrome.runtime);
      return !!(b && b.id);
    } catch (e) { return false; }
  };

  AX.handleDeadContext = function () {
    try { if (AX.observer) AX.observer.disconnect(); } catch (e) { /* ignore */ }
    try { if (AX.serverTimer) { clearInterval(AX.serverTimer); AX.serverTimer = null; } } catch (e) { /* ignore */ }
    try { if (AX.scanTimer) { clearInterval(AX.scanTimer); AX.scanTimer = null; } } catch (e) { /* ignore */ }
    if (AX.deadNotified) return;
    AX.deadNotified = true;
    try {
      const dot = document.getElementById('ax-server-dot');
      if (dot) {
        dot.className = 'ax-offline';
        dot.textContent = 'exec: обнови страницу (F5)';
        dot.title = 'Расширение было обновлено/перезагружено — нажми F5';
        dot.onclick = () => location.reload();
        dot.ondblclick = null;
      }
    } catch (e) { /* ignore */ }
    try { AX.toast('Расширение обновлено — обнови вкладку (F5)', 3000, true); } catch (e) { /* ignore */ }
  };

  AX.safeSend = function (msg, cb) {
    if (!AX.ctxAlive()) {
      if (cb) { try { cb(null); } catch (e) { /* ignore */ } }
      AX.handleDeadContext();
      return;
    }
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      const pr = b.runtime.sendMessage(msg);
      if (pr && pr.then) {
        pr.then((resp) => {
          if (cb) { try { cb(resp); } catch (e) { console.warn('[AX]', e); } }
        }).catch(() => {
          if (cb) { try { cb(null); } catch (e) { /* ignore */ } }
        });
      } else {
        chrome.runtime.sendMessage(msg, (resp) => {
          try { if (chrome.runtime.lastError) { if (cb) cb(null); return; } } catch (e) { /* ignore */ }
          if (cb) { try { cb(resp); } catch (e) { console.warn('[AX]', e); } }
        });
      }
    } catch (e) {
      if (cb) { try { cb(null); } catch (e2) { /* ignore */ } }
      AX.handleDeadContext();
    }
  };

  // --- тост ---
  AX.toast = function (text, ms, force) {
    ms = ms || 2200;
    if (!force && AX.settings && AX.settings.showToasts === false) return;
    let el = document.querySelector('.ax-toast');
    if (!el) { el = document.createElement('div'); el.className = 'ax-toast'; document.body.appendChild(el); }
    el.textContent = text;
    el.classList.add('ax-show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('ax-show'), ms);
  };

  // Работа с композером и вставкой вынесена в ax-chat.js.

  // --- форматирование результата ---
  AX.echoCommand = function (cmd, mode) {
    const c = cmd || '';
    if (mode === 'none') return '(команда скрыта: ' + c.split('\n').length + ' стр., ' + c.length + ' симв.)';
    if (mode === 'full') return c;
    const lines = c.split('\n');
    if (lines.length <= 1 && c.length <= 240) return c;
    const first = (lines[0] || '').slice(0, 200);
    return first + '\n…(команда скрыта: ' + lines.length + ' стр., ' + c.length + ' симв.)';
  };

  AX.formatResult = function (o) {
    const max = +AX.settings.maxOutputChars || 0;
    const so = o.stdout || '', se = o.stderr || '';
    let out = max > 0 ? so.slice(0, max) : so;
    let err = max > 0 ? se.slice(0, Math.floor(max / 2)) : se;
    const clipIns = max > 0 && so.length > max;
    const exitVal = o.exit_code != null ? o.exit_code : '?';
    let txt = '[LOCAL EXEC RESULT] seq=' + (o.seq || 0) + ' status=done' +
      ' runner=' + (o.runner || 'shell') + ' exit=' + exitVal +
      ' executed=' + (o.executed === false ? 'no' : 'yes') +
      ' cwd="' + (o.cwd || '?') + '"' +
      ' stdout_bytes=' + (o.stdoutBytes != null ? o.stdoutBytes : so.length) +
      (clipIns ? ' (truncated for display: showing ' + out.length + ' chars)' : '') +
      ' stderr_bytes=' + (o.stderrBytes != null ? o.stderrBytes : se.length) +
      (o.durationMs != null ? ' dur=' + (o.durationMs < 1000 ? o.durationMs + 'ms' : (o.durationMs / 1000).toFixed(1) + 's') : '') +
      '\n$ ' + AX.echoCommand(o.command, o.echoMode) + '\n';
    if (out) txt += '--- stdout ---\n' + out + (max > 0 && so.length > max ? '\n…(обрезано вставкой: лимит ' + max + ' симв.)' : '') + '\n';
    const clipErr = max > 0 && se.length > Math.floor(max / 2);
    if (err) txt += '--- stderr ---\n' + err + (clipErr ? '\n…(обрезано вставкой: лимит ' + Math.floor(max / 2) + ' симв.)' : '') + '\n';
    if (!out && !err) txt += '(пустой вывод)\n';
    if (o.truncated) txt += o.timedOut
      ? '(команда убита по таймауту — вывод частичный, см. [TIMEOUT] в stderr)\n'
      : '(stdout/stderr обрезаны сервером: лимит ' + (o.limitBytes || '?') + ' байт)\n';
    return txt;
  };

  // --- Защита от зацикливания автопилота (Loop Guard) ---
  AX.normalizeForLoopCheck = function (cmd) {
    if (!cmd) return '';
    return String(cmd)
      .replace(/(?:^|\s)(?:#|\/\/)[^\n]*/g, '')  // вырезаем однострочные комментарии
      .replace(/\s+/g, ' ')                      // схлопываем пробелы
      .trim()
      .toLowerCase();
  };

  AX.isLoopDetected = function (history, nextCmd) {
    const normNext = AX.normalizeForLoopCheck(nextCmd);
    if (!normNext) return { loop: false };
    const list = (history || []).map(AX.normalizeForLoopCheck).filter(Boolean);
    list.push(normNext);
    const len = list.length;
    // Период 1: одна и та же команда 3 раза подряд (A -> A -> A)
    if (len >= 3 && list[len - 1] === list[len - 2] && list[len - 2] === list[len - 3]) {
      return { loop: true, period: 1, reason: 'одна команда 3 раза подряд' };
    }
    // Период 2: осцилляция между двумя командами (A -> B -> A -> B)
    if (len >= 4 && list[len - 1] === list[len - 3] && list[len - 2] === list[len - 4]) {
      return { loop: true, period: 2, reason: 'чередование двух команд (цикл A -> B -> A -> B)' };
    }
    // Период 3: цикл из трёх команд (A -> B -> C -> A -> B -> C)
    if (len >= 6 && list[len - 1] === list[len - 4] && list[len - 2] === list[len - 5] && list[len - 3] === list[len - 6]) {
      return { loop: true, period: 3, reason: 'чередование трёх команд (цикл A -> B -> C)' };
    }
    return { loop: false };
  };

  // --- Генерация промпта для ИИ «Как исправить ошибку» ---
  AX.formatFixPrompt = function (cmd, runner, result) {
    result = result || {};
    let explain = '';
    try {
      const D = window.AXDetector;
      const info = D && D.describeFailure && D.describeFailure(result);
      if (info && info.title) {
        explain = 'Суть проблемы: ' + info.title + (info.hint ? ' (' + info.hint + ')' : '') + '\n';
      }
    } catch (e) { /* ignore */ }

    const errText = (result.stderr || result.stdout || result.error || '').trim();
    const tail = errText.length > 2000 ? '…\n' + errText.slice(-2000) : errText;
    let txt = '\nКоманда `$ ' + (cmd || '').trim() + '` (' + (runner || 'shell') + ') завершилась с ошибкой';
    if (result.exit_code != null) txt += ' (код ' + result.exit_code + ')';
    txt += ':\n';
    if (explain) txt += explain;
    if (tail) txt += '```text\n' + tail + '\n```\n';
    txt += 'Объясни причину и предложи исправленный вариант для ```execute.\n';
    return txt;
  };

  // ---------- MCP [экспериментально] ----------
  // Блок execute-mcp содержит JSON: {"server": "...", "tool": "...",
  // "arguments": {...}}. Разбор вынесен сюда, а не в панель, чтобы его можно
  // было покрыть тестами и переиспользовать из палитры.

  AX.parseMcpBlock = function (cmd) {
    const raw = (cmd || '').trim();
    if (!raw) return { ok: false, error: 'пустой блок execute-mcp' };
    // Чаты любят оборачивать JSON в ``` — срезаем ограждение, если есть.
    let text = raw;
    const fence = text.match(/^```[a-z]*\s*\n([\s\S]*?)\n?```$/i);
    if (fence) text = fence[1].trim();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { ok: false, error: 'execute-mcp ждёт JSON вида {"server":"...","tool":"...","arguments":{}}' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: 'execute-mcp ждёт JSON-объект' };
    }
    const server = String(data.server || '').trim();
    const tool = String(data.tool || data.name || '').trim();
    if (!server || !tool) {
      return { ok: false, error: 'в execute-mcp нужны поля server и tool' };
    }
    let args = data.arguments;
    if (args == null) args = data.args;
    if (args == null) args = {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (e) { /* оставим строкой — сервер разберётся */ }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: 'arguments должен быть JSON-объектом' };
    }
    // Та же защита, что и на сервере: некоторые JS MCP-серверы небезопасно
    // обрабатывают эти ключи. Проверка здесь даёт понятную ошибку до отправки,
    // серверная проверка всё равно остаётся обязательной границей доверия.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        return { ok: false, error: 'arguments: недопустимый ключ ' + key };
      }
    }
    return { ok: true, server, tool, args, timeout: data.timeout };
  };

  // Ответ MCP -> тот же вид, что у /run, чтобы панель, автопилот и чат
  // работали одинаково для всех сред.
  AX.mcpResultToRun = function (data, durationMs) {
    const res = (data && data.result) || {};
    let text = '';
    try {
      const content = res.content;
      if (Array.isArray(content)) {
        text = content.map((c) => {
          if (!c) return '';
          if (typeof c === 'string') return c;
          if (c.type === 'text') return c.text || '';
          if (c.type === 'image') return '[изображение]';
          return JSON.stringify(c);
        }).join('\n');
      } else if (typeof res === 'string') {
        text = res;
      } else if (res && Object.keys(res).length) {
        text = JSON.stringify(res, null, 2);
      }
    } catch (e) { text = ''; }
    if (!text) text = '(инструмент вернул пустой результат)';
    const isErr = !!(res && res.isError);
    // Сервер обрезает слишком длинный ответ и ставит флаг truncated. Раньше он
    // терялся, и в чат уходил обрезанный текст без пометки — модель считала
    // его полным. Пробрасываем флаг: formatResult покажет «truncated».
    return {
      executed: true,
      runner: 'mcp',
      exit_code: isErr ? 1 : 0,
      stdout: text,
      stderr: isErr ? 'инструмент MCP вернул isError: true' : '',
      truncated: !!(data && data.truncated),
      duration_ms: durationMs || 0,
      mcp: true,
    };
  };

  AX.formatRunResult = function (cmd, runRunner, r, seq, echoMode) {
    r = r || {};
    if (r.view) {
      const v = r.view;
      const head = '[LOCAL EXEC RESULT] seq=' + (seq || 0) + ' status=done runner=view exit=0 executed=yes cwd="' + (r.cwd || '?') + '" view=' + v.path + '\n$ ' + AX.echoCommand(cmd, echoMode) + '\n';
      const body = '--- view ---\n\ud83d\uddbc\ufe0f ' + v.path + ' (' + v.mime + ', ' + v.size + ' B)\n';
      return head + body;
    }
    return AX.formatResult({
      command: cmd, runner: r.runner || runRunner, exit_code: r.exit_code,
      stdout: r.stdout || '', stderr: r.stderr || '', truncated: r.truncated, cwd: r.cwd,
      stdoutBytes: r.stdout_bytes, stderrBytes: r.stderr_bytes, limitBytes: r.limit_bytes,
      executed: r.executed, seq: seq, durationMs: r.duration_ms, timedOut: r.timed_out,
      echoMode: echoMode,
    });
  };

  // --- статус активной генерации ИИ ---
  AX.isGenerationActive = function () {
    try {
      // Сначала адаптер сайта (ax-sites.js): свои селекторы кнопки Stop
      // поверх generic. Без адаптера (старые тесты/неизвестный сайт) —
      // прежняя generic-логика, поведение не меняется.
      const sites = (typeof window !== 'undefined' && window.AXSites) || null;
      let stopBtn = null;
      if (sites && typeof sites.findStopButton === 'function') {
        stopBtn = sites.findStopButton(document, location.hostname, AX.isVisibleEl);
      } else {
        stopBtn = document.querySelector(
          'button[data-testid*="stop" i], button[aria-label*="stop" i], button[aria-label*="остановить" i], ' +
          '[role="button"][data-testid*="stop" i], [role="button"][aria-label*="stop" i], .result-streaming'
        );
      }
      if (stopBtn && AX.isVisibleEl(stopBtn)) return true;
    } catch (e) { /* ignore */ }
    return false;
  };

  // --- ожидание конца стриминга блока ---
  // Возвращает функцию отмены. cb('') если блок исчез из DOM.
  AX.waitForSettle = function (pre, cb) {
    let last = '';
    try { last = window.AXDetector.getCodeText(pre); } catch (e) { /* ignore */ }
    const t0 = Date.now();
    let lastChange = t0, goneSince = 0;
    const iv = setInterval(() => {
      const now = Date.now();
      if (pre && !pre.isConnected) {
        if (!goneSince) goneSince = now;
        if (now - goneSince >= 1500) { clearInterval(iv); cb(''); return; }
      } else goneSince = 0;
      let cur = '';
      try { cur = window.AXDetector.getCodeText(pre); } catch (e) { /* ignore */ }
      if (cur !== last) { last = cur; lastChange = now; }
      const genActive = (typeof AX.isGenerationActive === 'function') && AX.isGenerationActive();
      // Если генерация активна (горит кнопка Stop), ждём её окончания
      if (!genActive && (now - lastChange >= 2500 || now - t0 >= 120000)) {
        clearInterval(iv);
        cb(last);
      } else if (now - t0 >= 120000) {
        clearInterval(iv);
        cb(last);
      }
    }, 500);
    return () => clearInterval(iv);
  };

  // --- шумный вывод (листинги) ---------------------------------------------
  /**
   * Определяет, похож ли вывод на «простыню» — установку пакетов, листинг
   * дерева файлов, лог сборки. Такой вывод растягивает чат на экраны, при этом
   * почти всегда нужен только хвост. Сворачиваем его, оставляя раскрытие.
   * @returns {{noisy: boolean, lines: number, total: number}}
   */
  AX.isNoisyOutput = function (text) {
    const s = String(text == null ? '' : text);
    if (!s) return { noisy: false, lines: 0, total: 0 };
    const lines = s.split('\n');
    const total = lines.length;
    if (total < 40) return { noisy: false, lines: total, total };
    // Длинные «умные» строки (код, JSON, таблицы) полезны целиком — не трогаем.
    // А вот много коротких однотипных строк — это листинг.
    let short = 0;
    let chars = 0;
    for (const line of lines) {
      chars += line.length;
      if (line.length <= 110) short++;
    }
    const avg = chars / Math.max(1, total);
    const monotone = short / total >= 0.85 && avg <= 95;
    return { noisy: monotone, lines: total, total };
  };

  // История и состояние вынесены в ax-state.js.

  // --- индикатор звуком / notify ---
  let _beepCtx = null;
  AX.playBeep = function (ok) {
    try {
      if (!AX.settings.soundOnComplete) return;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!_beepCtx || _beepCtx.state === 'closed') _beepCtx = new AC();
      const ctx = _beepCtx;
      if (ctx.state === 'suspended') ctx.resume();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = ok ? 880 : 220;
      gain.gain.value = 0.06;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.12);
    } catch (e) { /* ignore */ }
  };

  AX.notifyDone = function (ok, cmd) {
    try {
      if (!AX.settings.browserNotify) return;
      if (typeof Notification === 'undefined') return;
      if (document.visibilityState === 'visible') return;
      if (Notification.permission !== 'granted') {
        try { Notification.requestPermission(); } catch (e) { /* ignore */ }
        return;
      }
      const title = ok ? '\u2705 Команда выполнена' : '\u26a0\ufe0f Команда с ошибкой';
      const body = (cmd || '').slice(0, 120);
      new Notification(title, { body, silent: true });
    } catch (e) { /* ignore */ }
  };

  // --- реакция на сеттлы ---
  /* Токены (цвета, отступы, радиусы, тени, шрифты) живут только в ax-ui.css
     и применяются к хостам через селектор :host — так внутри shadow root
     работают ВСЕ переменные, а не только цвета.
     Раньше здесь был дубликат цветов (PANEL_THEME_VARS): он со временем
     разошёлся с CSS, из-за чего отступы и тени в модалке и палитре были
     не заданы и карточки теряли padding/радиус/тень. Дубликат удалён —
     при расхождении теперь правьте только ax-ui.css. */
  // Кастомизация внешнего вида (палитра, скругление, стиль кнопок, плотность).
// Атрибуты вешаем на хост: CSS внутри тени читает их через :host([...]).
// Значения прогоняем по белому списку — атрибут попадает в разметку, и
// произвольная строка из настроек там не нужна.
const UI_PALETTES = ['indigo', 'ocean', 'emerald', 'sunset', 'amethyst'];
const UI_RADII = ['none', 'sharp', 'soft', 'round', 'pill'];
const UI_BTN_STYLES = ['soft', 'solid', 'outline', 'flat', 'tile'];
const UI_DENSITIES = ['compact', 'normal', 'spacious'];
const UI_STYLES = ['linear', 'warp', 'glass', 'default'];

function axUiAttr(el, name, value, allowed, fallback) {
  try {
    if (!el) return;
    if (allowed.indexOf(value) === -1) value = fallback;
    if (value && value !== fallback) el.setAttribute(name, value);
    else el.removeAttribute(name);
  } catch (e) { /* ignore */ }
}

// Применяет визуальные настройки к панели/модалке/палитре команд.
AX.applyUiTuning = function (el) {
  const s = AX.settings || {};
  axUiAttr(el, 'data-ax-palette', s.uiPalette, UI_PALETTES, 'indigo');
  axUiAttr(el, 'data-ax-radius', s.uiRadius, UI_RADII, 'soft');
  axUiAttr(el, 'data-ax-btn', s.uiBtnStyle, UI_BTN_STYLES, 'soft');
  axUiAttr(el, 'data-ax-density', s.uiDensity, UI_DENSITIES, 'normal');
  axUiAttr(el, 'data-ax-style', s.uiStyle, UI_STYLES, 'linear');
  try {
    if (s.catMode) el.setAttribute('data-ax-cat', 'on');
    else el.removeAttribute('data-ax-cat');
  } catch (e) { /* ignore */ }
};

AX.UI_PALETTES = UI_PALETTES;
AX.UI_RADII = UI_RADII;
AX.UI_BTN_STYLES = UI_BTN_STYLES;
AX.UI_DENSITIES = UI_DENSITIES;
AX.UI_STYLES = UI_STYLES;

AX.applyPanelAppearance = function (panel) {
    try {
      const size = AX.settings.panelSize || 'normal';
      panel.classList.remove('ax-size-compact', 'ax-size-large');
      if (size === 'compact') panel.classList.add('ax-size-compact');
      else if (size === 'large') panel.classList.add('ax-size-large');

      const theme = AX.settings.uiTheme || 'auto';
      panel.classList.remove('ax-theme-light', 'ax-theme-dark');
      let effective = theme;
      if (theme === 'auto') {
        let dark = false;
        try { dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch (e) { /* ignore */ }
        effective = dark ? 'dark' : 'light';
      }
      if (theme !== 'auto') panel.classList.add(theme === 'dark' ? 'ax-theme-dark' : 'ax-theme-light');
      panel.classList.toggle('ax-dark', effective === 'dark');
      // Атрибут на хосте выбирает блок :host([data-ax-theme="dark"]).
      panel.setAttribute('data-ax-theme', effective);
      // Палитра, скругление, стиль кнопок и плотность — тоже через хост.
      try { AX.applyUiTuning(panel); } catch (e) { /* ignore */ }
      // .ax-dark-scope — запасной путь для содержимого тени.
      const scope = panel.innerContent;
      if (scope) scope.classList.toggle('ax-dark-scope', effective === 'dark');
    } catch (e) { /* ignore */ }
  };

  console.log('[AX] core loaded');
})();
