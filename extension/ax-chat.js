/* TerminalBridge — ax-chat.js
 * Поиск композера, вставка текста, shadow-DOM helpers и автоотправка.
 * Загружается после ax-core.js, который создаёт общий namespace AX.
 */
(function () {
  'use strict';

  const AX = window.AX;
  const D = window.AXDetector;
  if (!AX || !D || AX.__chatLoaded) return;
  AX.__chatLoaded = true;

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
})();
