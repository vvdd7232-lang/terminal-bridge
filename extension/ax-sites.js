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

  function site(id, label, hosts, stopSelectors, messages) {
    messages = messages || {};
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
    }),
    site('chatgpt', 'ChatGPT', ['chatgpt.com', 'chat.openai.com'], [
      'button[data-testid="stop-button"]',
    ]),
    site('claude', 'Claude', ['claude.ai'], [
      'button[aria-label*="Stop response" i]',
    ]),
    site('arena', 'Arena', ['arena.ai', 'lmarena.ai'], []),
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
    const raw = (el.innerText != null ? el.innerText : el.textContent) || '';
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

  return {
    SITES,
    GENERIC_STOP_SELECTORS,
    normalizeHost,
    adapterForHost,
    stopSelectorsFor,
    findStopButton,
    extractMessages,
  };
});
