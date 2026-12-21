/* TerminalBridge — powered by Marusya — ax-sites.js
 * Реестр адаптеров сайтов: какой чат открыт и чем его «трогать».
 *
 * Зачем: раньше вся специфика сайтов была размазана эвристиками по
 * ax-detector (поиск блока) и ax-core (кнопка Stop). Теперь адаптер — одна
 * запись на сайт: хосты, селекторы кнопки остановки генерации и стриминга.
 * Сломался сайт — правим его запись и её тесты, а не всё расширение.
 *
 * UMD как ax-detector: в браузере window.AXSites, в Node — module.exports.
 * Селекторы сайтов — кандидаты поверх generic-набора (ChatGPT stop-button
 * известен точно; остальные дополняют generic и не заменяют его).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AXSites = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const GENERIC_STOP_SELECTORS = [
    'button[data-testid*="stop" i]',
    'button[aria-label*="stop" i]',
    'button[aria-label*="остановить" i]',
    'button[aria-label*="стоп" i]',
    '[role="button"][data-testid*="stop" i]',
    '[role="button"][aria-label*="stop" i]',
    '.result-streaming',
  ];

  function site(id, label, hosts, stopSelectors, messages, io) {
    messages = messages || {};
    io = io || {};
    return {
      id: id,
      label: label,
      hosts: hosts,
      stopSelectors: (stopSelectors || []).concat(GENERIC_STOP_SELECTORS),
      // Селекторы сообщений для зеркала в приложение (фаза 2): кандидаты
      // поверх generic-разбора в extractMessages(). Точные селекторы под
      // каждый сайт уточняются по HTML-фикстурам (см. docs/PLAN-app.md).
      userSelectors: messages.user || [],
      assistantSelectors: messages.assistant || [],
      // Некоторые сайты (например Arena) держат новые реплики первыми в DOM
      // из-за flex-col-reverse. После разворота такой список становится
      // хронологическим, а порядковые mirror_id остаются стабильными.
      messageOrder: messages.order || 'document',
      // Поле ввода и кнопка отправки: сообщение из НАШЕГО чата уходит во
      // вкладку веб-чата без рук пользователя (findComposer/findSendButton).
      composerSelectors: io.composer || [],
      sendSelectors: io.send || [],
    };
  }

  const SITES = [
    site('deepseek', 'DeepSeek', ['chat.deepseek.com'], [
      'button[aria-label*="停止生成"]',
      'button[aria-label*="停止"]',
    ], {
      // Ассистент у DeepSeek — markdown-контейнеры; свои реплики пользователя
      // уверенного селектора пока нет (нужна фикстура) — их подхватит generic,
      // если появятся role-атрибуты, а пузыри пользователя в нашем чате
      // появятся из adapter.userSelectors после проверки на живом сайте.
      assistantSelectors: ['.ds-markdown', '[class*="ds-markdown"]'],
      userSelectors: [],
    }, {
      // Поле ввода DeepSeek — textarea (placeholder «给 DeepSeek 发送消息»);
      // кнопка отправки без стабильного селектора — подстрахует Enter.
      composer: [
        'textarea[placeholder*="DeepSeek"]',
        'textarea[placeholder*="发送消息"]',
        'textarea[data-testid*="composer" i]',
      ],
      send: [
        'button[aria-label*="发送" i]',
        'button[data-testid*="send" i]',
      ],
    }),
    site('chatgpt', 'ChatGPT', ['chatgpt.com', 'chat.openai.com'], [
      'button[data-testid="stop-button"]',
    ], undefined, {
      composer: ['#prompt-textarea'],
      send: ['button[data-testid="send-button"]'],
    }),
    site('claude', 'Claude', ['claude.ai'], [
      'button[aria-label*="Stop response" i]',
    ]),
    site('arena', 'Arena', ['arena.ai', 'lmarena.ai'], [], {
      // Arena (Next.js/Tailwind) складывает ходы в ol.flex-col-reverse:
      // каждый ход — div.mx-auto с телом div.prose. Ход пользователя
      // помечен justify-end, ответ модели — нет. В DOM новые ходы идут
      // первыми, поэтому extractMessages разворачивает их перед отправкой.
      user: [
        'ol.flex-col-reverse > div[class*="mx-auto"][class*="justify-end"] .prose',
        'ol[class*="flex-col-reverse"] > div[class*="mx-auto"][class*="justify-end"] .prose',
        'div[class*="mx-auto"][class*="justify-end"] .prose',
      ],
      assistant: [
        'ol.flex-col-reverse > div[class*="mx-auto"]:not([class*="justify-end"]) .prose',
        'ol[class*="flex-col-reverse"] > div[class*="mx-auto"]:not([class*="justify-end"]) .prose',
        'div[class*="mx-auto"]:not([class*="justify-end"]) .prose',
        // В режиме сравнения Arena ответ может быть в carousel-регионе,
        // чьи элементы не имеют mx-auto. Берём первый slide, как делает
        // сам интерфейс при продолжении с вариантом A.
        '[role="region"][aria-roledescription="carousel"] [aria-roledescription="slide"] .prose',
      ],
      order: 'reverse',
    }, {
      composer: ['textarea[name="message"]'],
      send: ['button[aria-label*="Send message" i]'],
    }),
    site('gigachat', 'GigaChat', ['giga.chat'], [
      'button[aria-label*="Остановить генерацию" i]',
    ]),
    site('yandex-alice', 'Yandex Alice', ['alice.yandex.ru'], []),
    site('gemini', 'Gemini', ['gemini.google.com', 'aistudio.google.com'], [
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Остановить" i]',
    ]),
    site('grok', 'Grok', ['grok.com'], []),
    site('perplexity', 'Perplexity', ['perplexity.ai'], [
      'button[aria-label*="Stop generating" i]',
    ]),
    site('qwen', 'Qwen', ['chat.qwen.ai'], []),
    site('mistral', 'Mistral', ['chat.mistral.ai'], []),
    site('copilot', 'Copilot', ['copilot.microsoft.com'], []),
  ];

  function normalizeHost(hostname) {
    return String(hostname || '').toLowerCase().trim().replace(/^www\./, '');
  }

  function genericAdapter() {
    return {
      id: 'generic',
      label: 'Generic',
      hosts: [],
      stopSelectors: GENERIC_STOP_SELECTORS.slice(),
      userSelectors: [],
      assistantSelectors: [],
      messageOrder: 'document',
      composerSelectors: [],
      sendSelectors: [],
    };
  }

  function adapterForHost(hostname) {
    const h = normalizeHost(hostname);
    if (!h) return genericAdapter();
    for (const s of SITES) {
      for (const host of s.hosts) {
        if (h === host || h.endsWith('.' + host)) {
          return {
            id: s.id,
            label: s.label,
            hosts: s.hosts.slice(),
            stopSelectors: s.stopSelectors.slice(),
            userSelectors: (s.userSelectors || []).slice(),
            assistantSelectors: (s.assistantSelectors || []).slice(),
            messageOrder: s.messageOrder || 'document',
            composerSelectors: (s.composerSelectors || []).slice(),
            sendSelectors: (s.sendSelectors || []).slice(),
          };
        }
      }
    }
    return genericAdapter();
  }

  function stopSelectorsFor(hostname) {
    return adapterForHost(hostname).stopSelectors;
  }

  /**
   * Ищет видимую кнопку остановки генерации на сайте hostname.
   * isVisibleFn необязателен (в тестах/Node вижимость не проверяем).
   */
  function findStopButton(doc, hostname, isVisibleFn) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const host = hostname || (doc.location && doc.location.hostname) || '';
    const selectors = stopSelectorsFor(host);
    for (const sel of selectors) {
      let found;
      try { found = doc.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of found) {
        if (!isVisibleFn) return el;
        let vis = false;
        try { vis = !!isVisibleFn(el); } catch (e) { vis = false; }
        if (vis) return el;
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * Зеркалирование сообщений веб-чата в приложение («всё из DeepSeek
   * пишется в наш чат»). extractMessages() — site-agnostic каркас:
   *   1) точные role-атрибуты ([data-message-author-role], ChatGPT и др.)
   *   2) адаптерные селекторы сайта (user/assistant)
   *   3) generic markdown-контейнеры = реплики ассистента
   * Вложенные дубли (markdown внутри role-контейнера) отсекаются.
   * mirror_id стабилен при стриминге: сайт + роль + порядковый номер
   * сообщения в DOM (рост текста номер не меняет, в отличие от хэша текста).
   * ------------------------------------------------------------------ */
  function messageText(el) {
    if (!el) return '';
    // Панель TerminalBridge может оказаться внутри .prose (Arena оборачивает
    // ответ целиком). Не отправляем обратно в приложение кнопки/метаданные
    // нашего UI вместе с текстом модели.
    let target = el;
    try {
      target = el.cloneNode(true);
      target.querySelectorAll([
        '.ax-exec-panel', '.ax-panel-host', '.ax-panel', '[data-ax-panel]',
        '#ax-server-dot', '[data-ax-ui]', '[data-ax-extension-ui]',
        // Arena frequently mounts copy/regenerate/feedback controls inside
        // the prose tree. They are UI, not part of the assistant transcript.
        'button', '[role="button"]', '[data-testid*="copy" i]',
        '[data-testid*="feedback" i]', '[data-testid*="regenerate" i]',
      ].join(',')).forEach((node) => node.remove());
    } catch (e) { /* в старых DOM оставляем исходный элемент */ }
    const raw = (target.innerText != null ? target.innerText : target.textContent) || '';
    return String(raw)
      .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function roleOfElement(el, adapter) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    const roleAttr = el.getAttribute('data-message-author-role') ||
      el.getAttribute('data-role') || el.getAttribute('data-author-role') || '';
    if (roleAttr) return /user|human/i.test(roleAttr) ? 'user' : 'assistant';
    if (typeof el.matches === 'function') {
      for (const sel of adapter.userSelectors || []) {
        try { if (el.matches(sel)) return 'user'; } catch (e) { /* ignore */ }
      }
      for (const sel of adapter.assistantSelectors || []) {
        try { if (el.matches(sel)) return 'assistant'; } catch (e) { /* ignore */ }
      }
    }
    return null;
  }

  function isOwnUi(el) {
    if (!el) return true;
    const tag = el.tagName || '';
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || tag === 'OPTION') return true;
    try {
      if (el.closest && el.closest('.ax-exec-panel, .ax-panel-host, #ax-server-dot, textarea')) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function extractMessages(doc, hostname) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const adapter = adapterForHost(hostname || (doc.location && doc.location.hostname) || '');
    const accepted = [];
    const acceptedSet = new Set();

    function insideAccepted(el) {
      let node = el.parentElement;
      while (node) {
        if (acceptedSet.has(node)) return true;
        node = node.parentElement;
      }
      return false;
    }
    function consider(el, forcedRole) {
      if (!el || acceptedSet.has(el) || isOwnUi(el)) return;
      if (insideAccepted(el)) return;
      const role = forcedRole || roleOfElement(el, adapter);
      if (!role) return;
      const text = messageText(el);
      if (!text) return;
      accepted.push({ el: el, role: role, text: text });
      acceptedSet.add(el);
    }
    function collect(selector, forcedRole) {
      let found;
      try { found = doc.querySelectorAll(selector); } catch (e) { return; }
      found.forEach((el) => consider(el, forcedRole));
    }

    // 1) точные роли — самый надёжный путь, где сайт их отдаёт
    collect('[data-message-author-role]', null);
    // 2) адаптерные селекторы сайта
    (adapter.userSelectors || []).forEach((sel) => collect(sel, 'user'));
    (adapter.assistantSelectors || []).forEach((sel) => collect(sel, 'assistant'));
    // 3) generic: markdown-контейнеры — реплики ассистента
    collect('main [class*="markdown"], [class*="ds-markdown"], [data-testid*="message" i] [class*="markdown"]', 'assistant');

    // Порядок документа (4 = DOCUMENT_POSITION_FOLLOWING)
    accepted.sort((a, b) => {
      try {
        const p = a.el.compareDocumentPosition(b.el);
        if (p & 4) return -1;
        if (p & 2) return 1;
      } catch (e) { /* ignore */ }
      return 0;
    });
    // Arena renders its turn list with flex-col-reverse and therefore keeps
    // the newest turn first in DOM order. Return the feed chronologically;
    // this also makes role counters stable when a new turn is prepended.
    if (adapter.messageOrder === 'reverse') accepted.reverse();

    const roleCounts = new Map();
    return accepted.map((m) => {
      const seen = roleCounts.get(m.role) || 0;
      roleCounts.set(m.role, seen + 1);
      return {
        mirror_id: adapter.id + ':' + m.role + ':' + seen,
        role: m.role,
        text: m.text,
      };
    });
  }

  /* ------------------------------------------------------------------ *
   * Исходящие: сообщение из приложения пишется в поле ввода веб-чата.
   * findComposer — адаптерные селекторы, затем generic (самое нижнее
   * видимое поле композера; свои панели расширения исключаются).
   * Вставка в React-контролируемые поля — через native setter + input,
   * у contenteditable — execCommand insertText. Отправка — кнопка сайта,
   * иначе Enter (DeepSeek принимает, ChatGPT — тоже).
   * ------------------------------------------------------------------ */
  const GENERIC_COMPOSER_SELECTORS = [
    'textarea[data-testid*="composer" i]',
    '[contenteditable="true"][data-testid*="composer" i]',
    '[contenteditable="true"][role="textbox"]',
    '#prompt-textarea',
    'textarea[placeholder*="Message" i]',
    'textarea[placeholder*="Ask" i]',
    'textarea[placeholder*="Сообщение" i]',
    'textarea[placeholder*="Напишите" i]',
    'textarea[placeholder*="发送消息"]',
    'div[contenteditable="true"]',
    'textarea',
  ];

  const GENERIC_SEND_SELECTORS = [
    'button[data-testid*="send" i]',
    'button[aria-label*="send message" i]',
    'button[aria-label*="send" i]',
    'button[aria-label*="отправить" i]',
    '[role="button"][data-testid*="send" i]',
  ];

  function isExtensionUi(el) {
    if (!el) return true;
    try {
      if (el.closest && el.closest('.ax-exec-panel, .ax-panel-host, .ax-panel, [data-ax-panel]')) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function isVisible(el, isVisibleFn) {
    if (!isVisibleFn) return true;
    try { return !!isVisibleFn(el); } catch (e) { return false; }
  }

  function findComposer(doc, hostname, isVisibleFn) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const host = hostname || (doc.location && doc.location.hostname) || '';
    const adapter = adapterForHost(host);
    const selectors = (adapter.composerSelectors || []).concat(GENERIC_COMPOSER_SELECTORS);
    let candidates = [];
    const seen = new Set();
    for (const sel of selectors) {
      let found;
      try { found = doc.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of found) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (isExtensionUi(el)) continue;
        if (el.disabled || el.readOnly) continue;
        if (!isVisible(el, isVisibleFn)) continue;
        candidates.push(el);
      }
      // Точный селектор адаптера нашёлся — generic уже не нужен.
      if (candidates.length && (adapter.composerSelectors || []).length &&
          selectors.indexOf(sel) < adapter.composerSelectors.length) {
        break;
      }
    }
    if (!candidates.length) return null;
    // Композер чата — у низа страницы: берём последнее по документу поле.
    let best = candidates[candidates.length - 1];
    for (const el of candidates) {
      try {
        const p = best.compareDocumentPosition(el);
        if (p & 4) best = el; // DOCUMENT_POSITION_FOLLOWING: el идёт после best
      } catch (e) { /* ignore */ }
    }
    return best;
  }

  function findSendButton(doc, hostname, isVisibleFn) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const host = hostname || (doc.location && doc.location.hostname) || '';
    const adapter = adapterForHost(host);
    const selectors = (adapter.sendSelectors || []).concat(GENERIC_SEND_SELECTORS);
    for (const sel of selectors) {
      let found;
      try { found = doc.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of found) {
        if (isExtensionUi(el)) continue;
        if (el.disabled) continue;
        if (!isVisible(el, isVisibleFn)) continue;
        return el;
      }
    }
    return null;
  }

  function composerValue(el) {
    if (!el) return '';
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') return String(el.value || '');
    return String(el.innerText != null ? el.innerText : el.textContent || '');
  }

  function insertTextIntoComposer(doc, el, text) {
    if (!doc || !el) return false;
    const view = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const value = String(text == null ? '' : text);
    try { el.focus(); } catch (e) { /* ignore */ }
    const tag = (el.tagName || '').toUpperCase();
    try {
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        // React-контролируемые поля: прямое el.value игнорируется,
        // нужен native setter + событие input.
        const proto = tag === 'TEXTAREA'
          ? (view && view.HTMLTextAreaElement && view.HTMLTextAreaElement.prototype)
          : (view && view.HTMLInputElement && view.HTMLInputElement.prototype);
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, value);
        else el.value = value;
        if (view) {
          try { el.dispatchEvent(new view.Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
          try { el.dispatchEvent(new view.Event('change', { bubbles: true })); } catch (e) { /* ignore */ }
        }
      } else {
        // contenteditable (ChatGPT/Claude): insertText — естественный путь редактора.
        let done = false;
        try { done = !!doc.execCommand('insertText', false, value); } catch (e) { done = false; }
        if (!done || composerValue(el).indexOf(value.slice(0, 20)) === -1) {
          el.textContent = value;
          if (view) {
            try { el.dispatchEvent(new view.Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
          }
        } else if (view) {
          try { el.dispatchEvent(new view.Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) {
      return false;
    }
    return composerValue(el).length > 0;
  }

  function pressEnter(doc, el) {
    if (!el) return false;
    const view = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    if (!view || typeof view.KeyboardEvent !== 'function') return false;
    const mk = (type) => {
      try {
        return new view.KeyboardEvent(type, {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          bubbles: true, cancelable: true,
        });
      } catch (e) { return null; }
    };
    let ok = false;
    for (const type of ['keydown', 'keypress', 'keyup']) {
      const ev = mk(type);
      if (ev) { try { ok = !!el.dispatchEvent(ev) || ok; } catch (e) { /* ignore */ } }
    }
    return ok;
  }

  return {
    SITES,
    GENERIC_STOP_SELECTORS,
    GENERIC_COMPOSER_SELECTORS,
    GENERIC_SEND_SELECTORS,
    normalizeHost,
    adapterForHost,
    stopSelectorsFor,
    findStopButton,
    extractMessages,
    findComposer,
    findSendButton,
    insertTextIntoComposer,
    pressEnter,
  };
});
