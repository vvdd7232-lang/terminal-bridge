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

  function site(id, label, hosts, stopSelectors) {
    return {
      id: id,
      label: label,
      hosts: hosts,
      stopSelectors: (stopSelectors || []).concat(GENERIC_STOP_SELECTORS),
    };
  }

  const SITES = [
    site('deepseek', 'DeepSeek', ['chat.deepseek.com'], [
      'button[aria-label*="停止生成"]',
      'button[aria-label*="停止"]',
    ]),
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

  return {
    SITES,
    GENERIC_STOP_SELECTORS,
    normalizeHost,
    adapterForHost,
    stopSelectorsFor,
    findStopButton,
  };
});
