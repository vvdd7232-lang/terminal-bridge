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
        dot.textContent = '⚡ exec: обнови страницу (F5)';
        dot.title = 'Расширение было обновлено/перезагружено — нажми F5';
        dot.onclick = () => location.reload();
        dot.ondblclick = null;
      }
    } catch (e) { /* ignore */ }
    try { AX.toast('⚡ Расширение обновлено — обнови вкладку (F5)', 3000, true); } catch (e) { /* ignore */ }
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

  // --- геометрия ---
  AX.isVisibleEl = function (el) {
    try {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  };

  // --- shadow DOM ---
  const SHADOW_NODE_BUDGET = 20000;
  AX.collectShadowRoots = function () {
    const roots = [];
    let seen = 0;
    const walk = (root) => {
      let all = null;
      try { all = root.querySelectorAll('*'); } catch (e) { return; }
      for (const el of all) {
        if (++seen > SHADOW_NODE_BUDGET) return;
        if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
      }
    };
    try { walk(document); } catch (e) { /* ignore */ }
    return roots;
  };

  AX.deepQueryAll = function (selector, shadowRoots) {
    const out = [];
    try { for (const el of document.querySelectorAll(selector)) out.push(el); } catch (e) { return out; }
    if (shadowRoots) {
      for (const root of shadowRoots) {
        try { for (const el of root.querySelectorAll(selector)) out.push(el); } catch (e) { /* ignore */ }
      }
    }
    return out;
  };

  // --- детектор поля ввода чата ---
  // В селекторах учтён contenteditable="plaintext-only": его ставят редакторы
  // на contenteditable без форматирования (ProseMirror, TipTap, новые сборки
  // ChatGPT). Раньше в списке был только ="true", поэтому поле ввода на таком
  // сайте вообще не находилось. isChatInputCandidate этот случай уже считал.
  AX.CHAT_INPUT_TIERS = [
    { site: 'DeepSeek',        sel: 'textarea[name="search"]' },
    { site: 'ChatGPT',         sel: 'textarea#prompt-textarea' },
    { site: 'ChatGPT',         sel: 'div#prompt-textarea[contenteditable="true"], div#prompt-textarea[contenteditable="plaintext-only"]' },
    { site: 'Claude',          sel: 'div.ProseMirror[contenteditable="true"], div.ProseMirror[contenteditable="plaintext-only"]' },
    { site: 'Gemini',          sel: 'rich-textarea textarea, rich-textarea [contenteditable="true"], rich-textarea [contenteditable="plaintext-only"], div.ql-editor[contenteditable="true"]' },
    { site: 'Copilot',         sel: 'textarea[data-testid="user-input"], #user-input-textbox' },
    { site: 'Alice',          sel: 'textarea.AliceInput-Textarea, textarea[class*="AliceInput" i], [class*="AliceInput" i] textarea' },
    { site: 'Grok',            sel: 'textarea[placeholder*="Grok" i], textarea[aria-label*="Grok" i], div[contenteditable="true"][aria-label*="Grok" i]' },
    { site: 'Perplexity',      sel: 'textarea[data-testid*="search" i], textarea[placeholder*="Ask anything" i], textarea[placeholder*="Ask" i]' },
    { site: 'GigaChat',        sel: 'textarea[data-testid*="chat-input" i], div[data-testid*="chat-input" i], textarea[placeholder*="Спроси" i], textarea[placeholder*="Напиши" i]' },
    { site: 'Qwen',            sel: 'textarea[placeholder*="Qwen" i], textarea[data-testid*="chat-input" i]' },
    { site: 'Mistral',         sel: 'textarea[placeholder*="Mistral" i], div[contenteditable="true"][data-placeholder*="Ask" i]' },
    { site: 'AI Studio',       sel: 'ms-textarea textarea, textarea[aria-label*="Prompt" i], textarea[placeholder*="Type something" i]' },
    { site: 'Arena',           sel: 'textarea[data-testid*="textbox" i], textarea[placeholder*="Send a message" i], div.gradio-container textarea' },
    { site: 'contenteditable', sel: 'div[contenteditable="true"][role="textbox"], div[contenteditable="plaintext-only"][role="textbox"]' },
    { site: 'textarea',        sel: 'textarea[placeholder]' },
    { site: 'contenteditable', sel: 'div[contenteditable="true"], div[contenteditable="plaintext-only"]' },
    { site: 'textarea',        sel: 'textarea' },
  ];
  const AX_OWN_SEL = '.ax-exec-panel, .ax-modal, .ax-toast, .ax-view-wrap';

  AX.isOurNode = function (el) {
    try {
      if (el.closest && el.closest(AX_OWN_SEL)) return true;
      const root = el.getRootNode && el.getRootNode();
      if (root && root !== document && root.querySelector && root.querySelector(AX_OWN_SEL)) return true;
      return false;
    } catch (e) { return false; }
  };

  AX.isChatInputCandidate = function (el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
    const isEditableHost = !!ceAttr && ceAttr !== 'false';
    if (tag !== 'TEXTAREA' && tag !== 'INPUT' && !isEditableHost) return false;
    if (tag === 'INPUT' && !/^(text|search|)$/i.test(el.type || 'text')) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (AX.isOurNode(el)) return false;
    const nm = (el.getAttribute('name') || '').toLowerCase();
    if (nm === 'user query' || nm === 'user_query') return false;
    if (!AX.isVisibleEl(el)) return false;
    let r = null;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    if (!r || r.width < 60 || r.height < 12) return false;
    return true;
  };

  AX.pickLowestInput = function (list) {
    if (!list || !list.length) return null;
    let best = null, bestBottom = -Infinity, bestArea = 0;
    for (const el of list) {
      let r = null;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      if (!r) continue;
      const area = r.width * r.height;
      if (r.bottom > bestBottom || (Math.abs(r.bottom - bestBottom) <= 60 && area > bestArea)) {
        best = el; bestBottom = Math.max(bestBottom, r.bottom); bestArea = Math.max(bestArea, area);
      }
    }
    return best;
  };

  AX.findChatInputDetailed = function () {
    const seen = new Set();
    const active = document.activeElement;
    const shadowRoots = AX.collectShadowRoots();
    for (const tier of AX.CHAT_INPUT_TIERS) {
      const found = [];
      for (const el of AX.deepQueryAll(tier.sel, shadowRoots)) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (AX.isChatInputCandidate(el)) found.push(el);
      }
      if (!found.length) continue;
      let focused = null;
      for (const el of found) {
        if (el === active) { focused = el; break; }
        try { if (el.contains && el.contains(active)) { focused = el; break; } } catch (e) { /* ignore */ }
      }
      return { el: focused || AX.pickLowestInput(found), site: tier.site, tier: tier, candidates: found };
    }
    return { el: null, site: null, tier: null, candidates: [] };
  };

  AX.findChatInput = function () { return AX.findChatInputDetailed().el; };

  /* ---------- служебный маркер «команда ещё выполняется» ----------
   * Автовставка сначала кладёт в поле «[LOCAL EXEC] seq=N status=running», а
   * после выполнения заменяет его результатом. Замена происходит только в
   * textarea/input — в contenteditable (ChatGPT, Claude, DeepSeek, Gemini…)
   * маркер оставался висеть и уезжал в чат вместе с результатом: модель видела
   * «status=running», хотя команда уже завершилась.
   *
   * Запоминаем текст маркера здесь (только память вкладки, без storage) — по
   * нему находим и убираем его в любом поле, откуда бы он ни пришёл.
   */
  const LIVE_MARKERS = [];          // [{ seq, text }]
  const LIVE_MARKER_MAX = 12;
  AX.__liveMarkers = LIVE_MARKERS;

  AX.rememberExecMarker = function (text) {
    const raw = String(text == null ? '' : text);
    const m = raw.match(/\[LOCAL EXEC\]\s+seq=(\d+)/);
    if (!m) return;
    const seq = m[1];
    for (let i = LIVE_MARKERS.length - 1; i >= 0; i--) {
      if (LIVE_MARKERS[i].seq === seq) LIVE_MARKERS.splice(i, 1);
    }
    LIVE_MARKERS.push({ seq: seq, text: raw.trim() });
    if (LIVE_MARKERS.length > LIVE_MARKER_MAX) LIVE_MARKERS.shift();
  };

  AX.isExecMarker = function (text) {
    return /\[LOCAL EXEC\]\s+seq=\d+/.test(String(text == null ? '' : text));
  };

  /* Убирает из поля служебный маркер: сначала по известному тексту, потом по
   * общему шаблону (страховка, если текст правился). Возвращает true, если
   * что-то реально удалили. */
  AX.stripExecMarkers = function (input) {
    if (!input) return false;
    let changed = false;
    const isField = input.tagName === 'TEXTAREA' || input.tagName === 'INPUT';
    const read = () => (isField ? input.value : (input.textContent || ''));
    const write = (val) => {
      if (isField) {
        AX.setTextareaReactSafe(input, null, val);
      } else {
        input.textContent = val;
        try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
      }
    };
    let cur = read();
    for (const marker of LIVE_MARKERS) {
      if (!marker.text) continue;
      const variants = [marker.text, marker.text + '\n', '\n' + marker.text];
      for (const v of variants) {
        if (v && cur.includes(v)) { cur = cur.split(v).join(''); changed = true; }
      }
    }
    // Общий шаблон: маркер + строка «$ команда», которую он за собой тащит.
    const generic = /\n?\[LOCAL EXEC\]\s+seq=\d+\s+status=[^\n]*\n?(?:\$[^\n]*\n?)?/g;
    if (!changed && generic.test(cur)) changed = true;
    const cleaned = cur.replace(generic, '');
    if (cleaned !== cur) { cur = cleaned; changed = true; }
    if (changed) write(cur);
    return changed;
  };

  AX.describeChatInput = function (found) {
    if (!found || !found.el) return { found: false, url: location.href };
    const el = found.el;
    let r = {};
    try { r = el.getBoundingClientRect(); } catch (e) { /* ignore */ }
    return {
      found: true, site: found.site, selector: found.tier ? found.tier.sel : null,
      tag: el.tagName, id: el.id || '', name: el.getAttribute('name') || '',
      placeholder: el.getAttribute('placeholder') || '',
      contenteditable: el.getAttribute('contenteditable'),
      isContentEditable: !!el.isContentEditable,
      className: el.className ? String(el.className).slice(0, 100) : '',
      bottom: Math.round(r.bottom || 0), width: Math.round(r.width || 0), height: Math.round(r.height || 0),
      candidates: (found.candidates || []).length,
    };
  };

  /**
   * Пишет в textarea/input так, чтобы React увидел изменение.
   * @param {Element} input — textarea или input
   * @param {string|null} text — что вставить в позицию курсора; null = записать
   *        absoluteValue целиком (нужно для удаления маркера)
   * @param {string} [absoluteValue] — новое значение поля целиком
   */
  AX.setTextareaReactSafe = function (input, text, absoluteValue) {
    const absolute = text == null && typeof absoluteValue === 'string';
    try {
      const isInput = input.tagName === 'INPUT';
      const proto = (isInput ? window.HTMLInputElement : window.HTMLTextAreaElement).prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      if (absolute) {
        const pos = input.selectionStart != null ? input.selectionStart : absoluteValue.length;
        setter.call(input, absoluteValue);
        try { input.selectionStart = input.selectionEnd = Math.min(pos, absoluteValue.length); } catch (e) { /* ignore */ }
      } else {
        const start = input.selectionStart != null ? input.selectionStart : input.value.length;
        const end = input.selectionEnd != null ? input.selectionEnd : input.value.length;
        setter.call(input, input.value.slice(0, start) + text + input.value.slice(end));
        try { input.selectionStart = input.selectionEnd = start + text.length; } catch (e) { /* ignore */ }
      }
    } catch (e) {
      if (absolute) input.value = absoluteValue;
      else input.value += text;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /**
   * @param {string} text — что вставить
   * @param {string|null|undefined} [toastText] — undefined: стандартный тост,
   *        null: молча, строка: свой текст
   */
  AX.insertIntoChat = function (text, toastText) {
    const input = AX.findChatInput();
    if (!input) { AX.silentCopy(text); if (toastText !== null) AX.toast('Поле ввода чата не найдено — результат скопирован в буфер'); return null; }
    try {
      input.focus();
      const cleanText = (text || '').trim();
      const currentVal = input.value || input.textContent || '';
      // Защита от двойной отдачи: если этот результат уже присутствует в поле чата — не вставляем повторно
      if (cleanText && currentVal.includes(cleanText)) {
        if (toastText !== null) AX.toast('Результат уже в поле ввода чата');
        // Помечаем: текст уже был в поле. Вызывающий код (автоотправка) не
        // должен отправлять его второй раз — иначе один результат уезжает в
        // чат дважды, и ИИ получает дубль.
        try { input.__axInsertDuplicate = true; } catch (e) { /* ignore */ }
        return input;
      }
      try { input.__axInsertDuplicate = false; } catch (e) { /* ignore */ }
      // Если в поле висит временный маркер выполнения [LOCAL EXEC] seq=N —
      // удаляем его перед вставкой результата. Раньше это работало только для
      // textarea/input, и в contenteditable маркер оставался в поле навсегда.
      const runMarkerMatch = cleanText.match(/\[LOCAL EXEC RESULT\]\s+seq=(\d+)/);
      if (runMarkerMatch && AX.stripExecMarkers) {
        AX.stripExecMarkers(input);
      }
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        AX.setTextareaReactSafe(input, text);
      } else {
        // contenteditable (ChatGPT, Claude, DeepSeek, Gemini, Алиса…).
        // Раньше здесь полагались на execCommand и вставку в ТЕКУЩЕЕ выделение
        // документа: если каретка стояла вне поля (пользователь только что
        // кликнул в popup настроек или в панель), текст вставлялся не в то
        // место или не вставлялся вовсе, а вызов всё равно возвращал «успех».
        // Теперь сначала создаём/переносим каретку внутрь поля в конец, а
        // результат проверяем по факту — появился ли текст в поле.
        const textBefore = input.textContent || '';
        const sel = window.getSelection();
        let caretInField = false;
        try {
          caretInField = !!(sel && sel.rangeCount && input.contains(sel.anchorNode));
        } catch (e) { caretInField = false; }
        if (sel && !caretInField) {
          const range = document.createRange();
          range.selectNodeContents(input);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        let ok = false;
        if (caretInField) {
          // Каретка уже в поле — штатная вставка сохраняет форматирование.
          try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
        }
        if (!ok) {
          // Запасной путь: добавляем текстовый узел в конец поля, не трогая
          // уже набранное пользователем.
          try {
            input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
          } catch (e) { /* ignore */ }
          const node = document.createTextNode(text);
          try {
            const range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(false);
            range.insertNode(node);
            range.collapse(false);
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          } catch (e) {
            input.appendChild(node);
          }
          input.dispatchEvent(new Event('input', { bubbles: true }));
          ok = true;
        }
        // Честная проверка: текст реально оказался в поле? Сравниваем состояние
        // до и после — просто «появилась подстрока» недостаточно, если такой
        // текст уже был в поле раньше.
        let landed = true;
        try {
          const after = input.textContent || '';
          const probe = String(text).trim();
          landed = after.length > textBefore.length
            || (probe ? after.includes(probe) : true);
        } catch (e) { landed = true; }
        if (!landed) {
          AX.silentCopy(text);
          if (toastText !== null) AX.toast('Не удалось вставить в поле чата — текст скопирован');
          return null;
        }
      }
      // Служебный маркер «status=running» запоминаем: его нужно будет убрать,
      // когда придёт результат (в contenteditable это раньше не работало).
      if (AX.isExecMarker && AX.isExecMarker((text || '').trim()) && AX.rememberExecMarker) {
        AX.rememberExecMarker((text || '').trim());
      }
    } catch (e) {
      AX.silentCopy(text);
      if (toastText !== null) AX.toast('Не удалось вставить в поле чата — текст скопирован');
      return null;
    }
    if (toastText === undefined) AX.toast('Результат вставлен в чат — нажмите Enter чтобы отправить ИИ');
    else if (toastText) AX.toast(toastText);
    return input;
  };

  AX.copyToClipboard = async function (text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* ignore */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '-9999px';
      (document.body || document.documentElement).appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) return true;
    } catch (e) { /* ignore */ }
    return false;
  };

  AX.silentCopy = function (text) {
    try { AX.copyToClipboard(text); } catch (e) { /* ignore */ }
  };

  AX.noteToChat = function (text) {
    // Вызывается из панели в том числе тогда, когда настройка выключена:
    // проверка живёт здесь, но маркер всё равно запоминаем — если автовставку
    // включат до конца команды, «status=running» нужно будет убрать из поля,
    // а не оставить там навсегда (см. AX.stripExecMarkers).
    if (AX.isExecMarker(text)) AX.rememberExecMarker(text);
    if (!AX.settings.autoInsert) return;
    try {
      const result = AX.insertIntoChat(text, null);
      if (!result) AX.toast('⚠️ Поле чата не найдено — текст в буфере обмена');
    } catch (e) { /* ignore */ }
  };

  // --- отправка сообщения в чат ---
  AX.findSendButton = function (input) {
    const scopes = [];
    try {
      if (input && input.closest) {
        const f = input.closest('form') ||
          input.closest('[class*="chat" i], [class*="composer" i], [class*="input" i], [class*="prompt" i], [role="presentation"]');
        if (f) scopes.push(f);
      }
    } catch (e) { /* ignore */ }
    scopes.push(document);
    try {
      if (typeof AX.collectShadowRoots === 'function') {
        const srs = AX.collectShadowRoots();
        if (srs && srs.length) scopes.push(...srs);
      }
    } catch (e) { /* ignore */ }
    const sels = [
      'button[data-testid*="send" i]',
      'button[data-testid*="fruitjuice-send-button" i]',
      'button[aria-label*="send" i]',
      'button[aria-label*="отправить" i]',
      'button[title*="send" i]',
      'button[title*="отправить" i]',
      'button[aria-label*="submit" i]',
      'button[title*="submit" i]',
      '[role="button"][data-testid*="send" i]',
      '[role="button"][aria-label*="send" i]',
      '[role="button"][aria-label*="отправить" i]',
      '[role="button"][aria-label*="submit" i]',
      'button.send-button',
      'button.AliceInput-Button',
      'button[class*="AliceInput" i]',
      'button[type="submit"]',
    ];
    for (const scope of scopes) {
      for (const sel of sels) {
        try {
          const b = scope.querySelector(sel);
          if (b && AX.isVisibleEl(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') return b;
        } catch (e) { /* ignore */ }
      }
    }
    return null;
  };

  /* Отправка результата в чат.
   *
   * Раньше здесь было две ошибки:
   *  1) клик по Send считался успехом без проверки — если сайт съел событие
   *     (или кнопка была декоративной), сообщение не уходило, а пользователь
   *     видел «🤖 Результат отправлен ИИ»;
   *  2) не было защиты от повторного вызова — два вызова подряд давали два
   *     клика, то есть два сообщения в чате.
   *
   * Теперь: один цикл отправки на поле (SEND_INFLIGHT), а успех определяется
   * по факту — текст результата должен покинуть поле ввода.
   */
  const SEND_INFLIGHT = new WeakMap();
  const SEND_VERIFY_MS = 1500;   // сколько ждём, пока поле очистится
  AX.__sendInflight = SEND_INFLIGHT;

  AX.autoSendToChat = function (input, onSent) {
    let sent = false;
    const done = () => { if (!sent) { sent = true; try { onSent && onSent(); } catch (e) { /* ignore */ } } };
    if (!input || !input.isConnected) { AX.toast('Поле ввода исчезло — отправь сам'); done(); return; }

    // Уже отправляем это же поле: второй клик дал бы второе сообщение.
    if (SEND_INFLIGHT.get(input)) {
      AX.toast('⏳ Отправка уже идёт — второй раз не жму');
      done();
      return;
    }
    SEND_INFLIGHT.set(input, true);
    const release = () => { SEND_INFLIGHT.delete(input); done(); };

    const readNow = () => String(input.value != null ? input.value : (input.textContent || ''));
    const before = readNow().trim();
    // Маркер выполнения в поле не считается текстом результата: он может
    // остаться, даже если сообщение ушло (его уберёт следующая вставка).
    const contentBefore = before.replace(/\[LOCAL EXEC\]\s+seq=\d+\s+status=[^\n]*\n?/g, '').trim();

    const leftField = () => {
      if (!input.isConnected) return true;      // поле заменено = сообщение ушло
      const now = readNow().replace(/\[LOCAL EXEC\]\s+seq=\d+\s+status=[^\n]*\n?/g, '').trim();
      if (!contentBefore) return !now;          // нечего было отправлять — судим по очистке
      return !now.includes(contentBefore.slice(0, 120));
    };

    const t0 = Date.now();
    let pressedEnter = false;
    const finish = (ok) => {
      if (SEND_INFLIGHT.get(input)) SEND_INFLIGHT.delete(input);
      if (ok) AX.toast('🤖 Результат отправлен ИИ');
      else if (pressedEnter) AX.toast('⚠️ Send не сработал, Enter отправлен — проверь чат');
      else AX.toast('⚠️ Не удалось отправить — нажми Send/Enter сам');
      done();
    };

    // Ждём, пока текст реально уйдёт из поля. Успех = поле очистилось.
    const verify = () => {
      if (leftField()) { finish(true); return; }
      if (Date.now() - t0 >= SEND_VERIFY_MS + 2500) { finish(false); return; }
      setTimeout(verify, 150);
    };

    const trySend = () => {
      try {
        if (!input.isConnected) { finish(true); return; }
        const btn = AX.findSendButton(input);
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          btn.click();
          verify();
          return;
        }
        if (btn) {
          // Кнопка есть, но «залипла» выключенной: React-состояние не увидело
          // вставку. Толкаем input/change и пробуем ещё раз, но не бесконечно.
          try {
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          } catch (e) { /* ignore */ }
          try { input.focus(); } catch (e) { /* ignore */ }
        }
        if (Date.now() - t0 < 4000) { setTimeout(trySend, 250); return; }
        // Кнопки нет/не ожила — Enter как запасной вариант, затем проверяем.
        if (!pressedEnter) {
          pressedEnter = true;
          try {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          } catch (e) { /* ignore */ }
          verify();
          return;
        }
        finish(false);
      } catch (e) {
        finish(false);
      }
    };
    setTimeout(trySend, 350);
  };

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
      const stopBtn = document.querySelector(
        'button[data-testid*="stop" i], button[aria-label*="stop" i], button[aria-label*="остановить" i], ' +
        '[role="button"][data-testid*="stop" i], [role="button"][aria-label*="stop" i], .result-streaming'
      );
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

  // --- история выполнения (переживает F5) ---
  const EXEC_HIST_KEY = 'axExecutedHistory';
  AX.execHistory = new Map();
  AX.autoRunKey = function (cmd, runner) { return runner + '\n' + (cmd || '').trim().slice(0, 4000); };
  AX.loadExecHistory = function (o) {
    AX.execHistory.clear();
    if (o) for (const [k, v] of Object.entries(o)) {
      if (v && typeof v.t === 'number') AX.execHistory.set(k, { t: v.t, s: typeof v.s === 'string' ? v.s : '' });
    }
  };
  AX.saveExecHistory = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      b.storage.local.set({ [EXEC_HIST_KEY]: Object.fromEntries(AX.execHistory) });
    } catch (e) { /* ignore */ }
  };
  AX.markExecuted = function (cmd, runner) {
    const key = AX.autoRunKey(cmd, runner);
    AX.execHistory.delete(key);
    AX.execHistory.set(key, { t: Date.now(), s: AX.AX_SESSION });
    while (AX.execHistory.size > 200) AX.execHistory.delete(AX.execHistory.keys().next().value);
    AX.saveExecHistory();
    if (AX.sessionExecuted) AX.sessionExecuted.add(key);
  };
  AX.historyAge = function (cmd, runner) {
    const e = AX.execHistory.get(AX.autoRunKey(cmd, runner));
    if (!e || e.s === AX.AX_SESSION) return 0;
    return Math.max(1, Math.round((Date.now() - e.t) / 1000));
  };
  AX.fmtAge = function (sec) {
    if (sec < 120) return sec + 'с';
    if (sec < 7200) return Math.round(sec / 60) + 'м';
    if (sec < 172800) return Math.round(sec / 3600) + 'ч';
    return Math.round(sec / 86400) + 'д';
  };
  AX.EXEC_HIST_KEY = EXEC_HIST_KEY;

  // --- журнал команд (для палитры) и закреплённые ---------------------------
  // Отдельно от execHistory: там ключи для дедупа («выполнялось ли уже»), а тут
  // упорядоченный список последних запусков с средой и кодом возврата — из него
  // собирается палитра команд (Ctrl+Shift+E).
  const CMD_LOG_KEY = 'axCommandLog';
  const PINNED_KEY = 'axPinnedCommands';
  const CMD_LOG_MAX = 30;
  AX.cmdLog = [];
  AX.pinned = [];

  function normalizeCmd(cmd) { return String(cmd == null ? '' : cmd).trim().replace(/\s+/g, ' '); }

  /* Маскирование секретов перед записью в журнал. Свой токен сервера знает
   * только расширение, поэтому подставляем его в список точных значений. */
  AX.redactSecrets = function (text) {
    try {
      const token = (AX.settings && AX.settings.authToken) || '';
      return D.redactSecrets(text, [token]);
    } catch (e) {
      return String(text == null ? '' : text);
    }
  };

  AX.logCommand = function (cmd, runner, exitCode, status) {
    const raw = String(cmd == null ? '' : cmd);
    if (!raw.trim()) return;
    const key = normalizeCmd(raw).slice(0, 400);
    // Один и тот же текст не дублируем — поднимаем существующую запись наверх
    // и обновляем её поля (свежий запуск важнее старого).
    for (let i = AX.cmdLog.length - 1; i >= 0; i--) {
      if (normalizeCmd(AX.cmdLog[i].cmd).slice(0, 400) === key) AX.cmdLog.splice(i, 1);
    }
    // В журнал попадает уже замаскированная команда: секрет не должен пережить
    // ни перезагрузку страницы, ни экспорт в .md. Отличать такие записи будем
    // по флагу secret — палитра покажет подсказку, что значение надо ввести
    // заново (см. ax-palette.js).
    const safe = AX.redactSecrets(raw);
    AX.cmdLog.unshift({
      cmd: safe.slice(0, 4000),
      secret: safe !== raw,
      runner: D.runnerValid(runner) || 'shell',
      t: Date.now(),
      exit: (typeof exitCode === 'number') ? exitCode : null,
      status: typeof status === 'string' ? status.slice(0, 24) : 'done',
    });
    while (AX.cmdLog.length > CMD_LOG_MAX) AX.cmdLog.pop();
    AX.saveCmdLog();
  };

  AX.saveCmdLog = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      b.storage.local.set({ [CMD_LOG_KEY]: AX.cmdLog.slice(0, CMD_LOG_MAX) });
    } catch (e) { /* ignore */ }
  };

  AX.loadCmdLog = function (list) {
    AX.cmdLog = Array.isArray(list) ? list.filter((e) => e && typeof e.cmd === 'string').slice(0, CMD_LOG_MAX) : [];
  };

  AX.clearCmdLog = function () {
    AX.cmdLog = [];
    AX.saveCmdLog();
  };

  AX.isPinned = function (cmd) {
    const key = normalizeCmd(cmd).slice(0, 400);
    return AX.pinned.some((p) => normalizeCmd(p.cmd).slice(0, 400) === key);
  };

  AX.togglePin = function (cmd, runner) {
    const text = String(cmd == null ? '' : cmd);
    if (!text.trim()) return false;
    const key = normalizeCmd(text).slice(0, 400);
    const ix = AX.pinned.findIndex((p) => normalizeCmd(p.cmd).slice(0, 400) === key);
    if (ix >= 0) {
      AX.pinned.splice(ix, 1);
      AX.savePinned();
      return false;
    }
    AX.pinned.unshift({
      cmd: AX.redactSecrets(text).slice(0, 4000),
      runner: D.runnerValid(runner) || 'shell',
      t: Date.now(),
    });
    while (AX.pinned.length > 20) AX.pinned.pop();
    AX.savePinned();
    return true;
  };

  AX.savePinned = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      // Синхронизируем между устройствами: это пользовательские сниппеты,
      // секретов в них быть не должно.
      b.storage.sync.set({ [PINNED_KEY]: AX.pinned.slice(0, 20) });
    } catch (e) { /* ignore */ }
  };

  AX.loadPinned = function (list) {
    AX.pinned = Array.isArray(list) ? list.filter((e) => e && typeof e.cmd === 'string').slice(0, 20) : [];
  };

  // --- статистика и достижения ----------------------------------------------
  // Счётчики держим в storage.local (axStats): это не секрет и не пользовательский
  // сниппет, синхронизировать их между устройствами смысла нет — считаем работу
  // на этой машине. Список достижений общий с настройками (ax-detector.js).
  const STATS_KEY = 'axStats';
  AX.STATS_KEY = STATS_KEY;
  function defaultStats() {
    return {
      runs: 0, ok: 0, err: 0, blocked: 0, view: 0, auto: 0, palette: 0, night: 0,
      runners: {}, days: {}, streak: 0, bestStreak: 0, unlocked: [], first: 0, last: 0,
    };
  }
  AX.stats = defaultStats();

  function dayKey(t) {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  // Храним активность только за последние 90 дней, иначе объект растёт вечно.
  function pruneDays(days) {
    const keys = Object.keys(days).sort();
    while (keys.length > 90) delete days[keys.shift()];
  }

  AX.loadStats = function (raw) {
    const base = defaultStats();
    const s = (raw && typeof raw === 'object') ? raw : {};
    AX.stats = {
      ...base, ...s,
      runners: (s.runners && typeof s.runners === 'object') ? s.runners : {},
      days: (s.days && typeof s.days === 'object') ? s.days : {},
      unlocked: Array.isArray(s.unlocked) ? s.unlocked : [],
    };
  };

  AX.saveStats = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      b.storage.local.set({ [STATS_KEY]: AX.stats });
    } catch (e) { /* ignore */ }
  };

  AX.resetStats = function () {
    AX.stats = defaultStats();
    AX.saveStats();
  };

  /* Записывает завершённый запуск. ok — команда/просмотр завершились успешно,
   * status — 'done' | 'blocked' (whitelist), ctx — { auto, palette }. Любая
   * ошибка статистики глотается: она не должна ломать сам запуск. */
  AX.recordRun = function (runner, ok, status, ctx) {
    try {
      const s = AX.stats;
      ctx = ctx || {};
      s.runs++;
      const blocked = status === 'blocked';
      if (blocked) s.blocked++;
      else if (ok) s.ok++;
      else s.err++;
      // Серия — только успешные. Заблокированная командой серию не рвёт: это не
      // провал выполнения, а защита.
      if (ok && !blocked) { s.streak++; if (s.streak > s.bestStreak) s.bestStreak = s.streak; }
      else if (!blocked) s.streak = 0;
      try { if (new Date().getHours() < 6) s.night++; } catch (e) { /* ignore */ }
      const r = D.runnerValid(runner) || (runner === 'mcp' ? 'mcp' : 'shell');
      if (r) s.runners[r] = (s.runners[r] || 0) + 1;
      const day = dayKey(Date.now());
      s.days[day] = (s.days[day] || 0) + 1;
      pruneDays(s.days);
      if (!s.first) s.first = Date.now();
      s.last = Date.now();
      if (ctx.auto) s.auto++;
      if (ctx.palette) s.palette++;
      AX.saveStats();
      AX.checkAchievements();
    } catch (e) { /* ignore */ }
  };

  AX.recordView = function () {
    try {
      AX.stats.view++;
      AX.saveStats();
      AX.checkAchievements();
    } catch (e) { /* ignore */ }
  };

  // Разблокировка достижений: проходим список из ax-detector, новые отмечаем и
  // показываем тостом. Идемпотентно — повторный вызов ничего не сделает.
  AX.checkAchievements = function () {
    try {
      const s = AX.stats;
      const ids = new Set((s.unlocked || []).map((u) => (u && u.id) || u));
      for (const a of (D.ACHIEVEMENTS || [])) {
        if (ids.has(a.id)) continue;
        let passed = false;
        try { passed = !!a.test(s); } catch (e) { passed = false; }
        if (!passed) continue;
        s.unlocked.push({ id: a.id, t: Date.now() });
        try { AX.toast((a.icon || '🏆') + ' Достижение: ' + a.title, 5000); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  };

  // Единый список для палитры: закреплённые сверху, затем история.
  AX.paletteItems = function () {
    const out = [];
    const seen = new Set();
    for (const p of AX.pinned) {
      const key = normalizeCmd(p.cmd).slice(0, 400);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cmd: p.cmd, runner: D.runnerValid(p.runner) || 'shell', t: p.t || 0, pinned: true, exit: null, status: '', secret: D.redactSecrets(p.cmd) !== p.cmd });
    }
    for (const e of AX.cmdLog) {
      const key = normalizeCmd(e.cmd).slice(0, 400);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cmd: e.cmd, runner: D.runnerValid(e.runner) || 'shell', t: e.t || 0, pinned: false, exit: e.exit, status: e.status || '', secret: !!e.secret });
    }
    return out;
  };

  AX.CMD_LOG_KEY = CMD_LOG_KEY;
  AX.PINNED_KEY = PINNED_KEY;

  // --- память выбора среды (начало текста -> runner) ---
  const RUNNER_MEM_KEY = 'axRunnerMemory';
  AX.runnerMemory = new Map();
  AX.memKey = function (code) { return (code || '').trim().replace(/\s+/g, ' ').slice(0, 200); };
  AX.memGet = function (code) { return D.runnerValid(AX.runnerMemory.get(AX.memKey(code))); };
  AX.memSet = function (code, runner) {
    runner = D.runnerValid(runner);
    if (!runner || !AX.memKey(code)) return;
    AX.runnerMemory.delete(AX.memKey(code));
    AX.runnerMemory.set(AX.memKey(code), runner);
    while (AX.runnerMemory.size > 100) AX.runnerMemory.delete(AX.runnerMemory.keys().next().value);
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      b.storage.local.set({ [RUNNER_MEM_KEY]: Object.fromEntries(AX.runnerMemory) });
    } catch (e) { /* ignore */ }
  };

  // --- загрузка состояния из storage ---
  AX.loadStorageState = function () {
    try {
      const b = typeof browser !== 'undefined' ? browser : chrome;
      const onHist = (d) => AX.loadExecHistory(d && d[EXEC_HIST_KEY]);
      const onMem = (d) => {
        const o = d && d[RUNNER_MEM_KEY];
        let pruned = false;
        if (o) for (const [k, v] of Object.entries(o)) {
          const r = D.runnerValid(v);
          if (!r) continue;
          if (r === 'shell') {
            try {
              if (D.sniffRunner(k) || D.sniffRunner(k.replace(/^(#|\/\/)\s*\S+\s+/, ''))) { pruned = true; continue; }
            } catch (e) { /* ignore */ }
          }
          AX.runnerMemory.set(k, r);
        }
        if (pruned) {
          try { b.storage.local.set({ [RUNNER_MEM_KEY]: Object.fromEntries(AX.runnerMemory) }); } catch (e) { /* ignore */ }
        }
      };
      const pr1 = b.storage.local.get([EXEC_HIST_KEY]);
      if (pr1 && pr1.then) pr1.then(onHist);
      else chrome.storage.local.get([EXEC_HIST_KEY], onHist);
      const pr2 = b.storage.local.get([RUNNER_MEM_KEY]);
      if (pr2 && pr2.then) pr2.then(onMem);
      else chrome.storage.local.get([RUNNER_MEM_KEY], onMem);
      // Журнал команд — локально, закреплённые — в sync (пользовательские сниппеты)
      const onLog = (d) => AX.loadCmdLog(d && d[CMD_LOG_KEY]);
      const pr3 = b.storage.local.get([CMD_LOG_KEY]);
      if (pr3 && pr3.then) pr3.then(onLog);
      else chrome.storage.local.get([CMD_LOG_KEY], onLog);
      const onPinned = (d) => AX.loadPinned(d && d[PINNED_KEY]);
      const pr4 = b.storage.sync.get([PINNED_KEY]);
      if (pr4 && pr4.then) pr4.then(onPinned);
      else chrome.storage.sync.get([PINNED_KEY], onPinned);
      // Статистика и достижения — локально.
      const onStats = (d) => AX.loadStats(d && d[STATS_KEY]);
      const pr5 = b.storage.local.get([STATS_KEY]);
      if (pr5 && pr5.then) pr5.then(onStats);
      else chrome.storage.local.get([STATS_KEY], onStats);
    } catch (e) { /* ignore */ }
  };

  // --- подписка на изменения настроек ---
  AX.initSettings = function (onAfterChange) {
    AX.safeSend({ type: 'AX_GET_SETTINGS' }, (resp) => {
      if (resp && resp.ok) {
        AX.settings = { ...AX.settings, ...resp.settings };
        try { onAfterChange && onAfterChange(null); } catch (e) { console.warn('[AX]', e); }
      }
    });
    try {
      (typeof browser !== 'undefined' ? browser : chrome).storage.onChanged.addListener((changes, area) => {
        if (area === 'local') {
          if (changes[EXEC_HIST_KEY]) AX.loadExecHistory(changes[EXEC_HIST_KEY].newValue);
          if (changes[CMD_LOG_KEY]) AX.loadCmdLog(changes[CMD_LOG_KEY].newValue);
          if (changes[STATS_KEY]) AX.loadStats(changes[STATS_KEY].newValue);
          return;
        }
        if (area !== 'sync') return;
        if (changes[PINNED_KEY]) AX.loadPinned(changes[PINNED_KEY].newValue);
        for (const [k, v] of Object.entries(changes)) AX.settings[k] = v.newValue;
        if (changes.autoExecute && changes.autoExecute.newValue === true) {
          AX.loopBlocked = false;
          AX.lastAutoCommands = [];
        }
        try { onAfterChange && onAfterChange(changes); } catch (e) { console.warn('[AX]', e); }
      });
    } catch (e) { /* ignore */ }
  };

  // --- дедуп автозапусков в пределах сессии ---
  const DEDUP_WINDOW_MS = 60000;
  AX.recentAutoRuns = new Map();
  AX.dupAge = function (cmd, runner) {
    const now = Date.now();
    for (const [k, t] of AX.recentAutoRuns) if (now - t > DEDUP_WINDOW_MS) AX.recentAutoRuns.delete(k);
    const t = AX.recentAutoRuns.get(AX.autoRunKey(cmd, runner));
    return t ? Math.max(1, Math.round((now - t) / 1000)) : 0;
  };
  AX.markAutoRun = function (cmd, runner) {
    AX.recentAutoRuns.delete(AX.autoRunKey(cmd, runner));
    AX.recentAutoRuns.set(AX.autoRunKey(cmd, runner), Date.now());
    while (AX.recentAutoRuns.size > 200) AX.recentAutoRuns.delete(AX.recentAutoRuns.keys().next().value);
  };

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
