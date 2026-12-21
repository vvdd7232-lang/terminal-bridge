/* TerminalBridge — powered by Marusya — content.js (main orchestrator)
 * Точка входа content-script'а. Здесь только: защита от двойной загрузки,
 * сканирование страницы, observer, диагностика, индикатор сервера.
 * Вся логика разложена по модулям:
 *   ax-detector.js — чистые функции детекции (тестируются в Node)
 *   ax-core.js     — namespace AX, утилиты, поле ввода и форматирование
 *   ax-chat.js     — поиск композера, вставка и автоотправка
 *   ax-state.js    — история запусков, статистика и storage
 *   ax-view.js     — вставка картинок (view) + превью
 *   ax-panel.js    — панель под блоком, подтверждение, автопилот
 * Файлы подключаются через manifest.json ДО content.js.
 */
(() => {
  'use strict';

  if (window.__axLoaded && window.__axAlive && window.__axAlive()) return;
  window.__axLoaded = true;
  window.__axAlive = () => AX.ctxAlive();

  const AX = window.AX;
  const D = window.AXDetector;
  if (!AX || !D) {
    console.error('[AX] модули не загружены. Проверь порядок скриптов в manifest.json');
    return;
  }

  // ---------- сканирование страницы ----------
  function scan(root, force) {
    root = root || document;
    force = !!force;
    const pres = [];
    if (root && root.tagName === 'PRE') pres.push(root);
    else if (root && root.querySelectorAll) {
      pres.push(...root.querySelectorAll('pre'));
      if (typeof AX.collectShadowRoots === 'function') {
        const srs = AX.collectShadowRoots();
        for (const sr of srs) {
          try { pres.push(...sr.querySelectorAll('pre')); } catch (e) { /* ignore */ }
        }
      }
    }
    for (let i = AX.livePanels.length - 1; i >= 0; i--) {
      if (AX.livePanels[i].el && !AX.livePanels[i].el.isConnected) AX.livePanels.splice(i, 1);
    }
    const now = Date.now();
    for (const pre of pres) {
      if (pre.dataset.axDone) continue;
      if (!force && pre.dataset.axChecked && now - (+pre.dataset.axChecked) < 3000) continue;
      pre.dataset.axChecked = String(now);
      let info = D.detectRunner(pre);
      let weak = false;
      if (!info && AX.settings.looseSearch !== false) {
        const fb = D.detectFallback(pre, AX.settings);
        if (fb) {
          info = { lang: 'execute', runner: fb.runner };
          weak = !fb.strong;
        }
      }
      if (!info) continue;
      const command = D.getCodeText(pre);
      if (!weak && info.runner === 'shell') {
        const sniffed = D.sniffRunner(command);
        if (sniffed) info = { lang: info.lang, runner: sniffed };
      }
      // Хэш содержимого — отпечаток панели (dataset.axHash ниже): пригодится
      // делегированию серверному движку и дедупу там. Панель при этом НЕ
      // подавляем: перерисованный <pre> обязан получить свою кнопку рядом,
      // а панели-сироты уже чистит блок ниже (см. panel-autopilot test[5]).
      const bHash = (typeof D.blockHash === 'function') ? D.blockHash(command, info.runner) : '';
      try {
        // Повторный рендер чата создаёт НОВЫЙ <pre> под тот же блок — старая
        // панель оставалась в DOM навсегда. Убираем любые осиротевшие панели перед вставкой.
        let sib = pre.nextElementSibling;
        while (sib && sib.classList && (sib.classList.contains('ax-exec-panel') || sib.classList.contains('ax-panel-host'))) {
          const next = sib.nextElementSibling;
          sib.remove();
          sib = next;
        }
        if (pre.parentElement) {
          const orphaned = pre.parentElement.querySelectorAll(':scope > .ax-exec-panel');
          for (const op of orphaned) {
            if (!op.previousElementSibling || op.previousElementSibling.tagName !== 'PRE') {
              op.remove();
            }
          }
        }
        const panel = AX.buildPanel(pre, info, command, { weak, forced: force });
        if (bHash && panel.dataset) {
          panel.dataset.axHash = bHash;
          panel.dataset.axRunner = info.runner;
        }
        pre.insertAdjacentElement('afterend', panel);
        pre.dataset.axDone = '1';
        if (AX.settings.autoExecute) panel._axStart();
        if (!AX.foundToastShown) {
          AX.foundToastShown = true;
          AX.toast(AX.settings.autoExecute ? 'execute-блок найден, автозапуск включён' : ' execute-блок найден — кнопка «Выполнить» под кодом');
        }
      } catch (e) {
        // Не скрываем интеграционные ошибки: без этого поломка рендерера
        // выглядела для пользователя как «расширение ничего не делает».
        console.error('[AX] Не удалось создать панель для execute-блока', {
          lang: info.lang, runner: info.runner, error: e,
        });
      }
    }
  }
  AX.scan = scan;

  // ---------- зеркало в приложение ----------
  // «Всё из веб-чата пишется в наш чат»: раз в 2 с извлекаем сообщения этой
  // вкладки (ax-sites.extractMessages) и шлём изменившиеся в серверный
  // движок — приложение рисует их пузырями в своей ленте по mirror_id.
  // Повторы и неизменённый стриминг дедупятся хэшем текста на стороне
  // content-script, точный повтор — ещё и на сервере.
  const mirrorSent = new Map();
  function mirrorScan() {
    const sitesApi = (typeof window !== 'undefined' && window.AXSites) || null;
    if (!sitesApi || typeof sitesApi.extractMessages !== 'function') return;
    let msgs = [];
    try { msgs = sitesApi.extractMessages(document, location.hostname); } catch (e) { return; }
    if (!msgs.length) return;
    let streamingNow = false;
    try { streamingNow = typeof AX.isGenerationActive === 'function' && !!AX.isGenerationActive(); } catch (e) { /* ignore */ }
    msgs.forEach((m, idx) => {
      const text = String((m && m.text) || '').trim();
      // Результат выполнения уже виден карточкой в приложении (execution_result)
      if (!text || text.indexOf('[LOCAL EXEC RESULT]') === 0) return;
      const h = (typeof D.blockHash === 'function')
        ? D.blockHash(text, m.role)
        : (text.length + '|' + text.slice(0, 120));
      if (mirrorSent.get(m.mirror_id) === h) return;
      mirrorSent.set(m.mirror_id, h);
      while (mirrorSent.size > 300) mirrorSent.delete(mirrorSent.keys().next().value);
      AX.safeSend({
        type: 'AX_APP_MIRROR',
        payload: {
          site: location.hostname,
          role: m.role,
          text: text,
          mirror_id: m.mirror_id,
          streaming: !!(streamingNow && idx === msgs.length - 1 && m.role === 'assistant'),
        },
      }, () => {});
    });
  }
  AX.mirrorScan = mirrorScan;

  // ---------- исходящие: наш чат -> эта вкладка ----------
  // Пользователь пишет в приложении — сообщение падает в серверную очередь,
  // эта вкладка (свой сайт) забирает его, вставляет в поле ввода сайта
  // (ax-sites: findComposer/insertTextIntoComposer) и жмёт отправку.
  // Вкладку руками трогать не нужно: ответ придёт зеркалом обратно.
  function sendTextToComposer(text) {
    const sitesApi = (typeof window !== 'undefined' && window.AXSites) || null;
    return new Promise((resolve) => {
      if (!sitesApi || typeof sitesApi.findComposer !== 'function') {
        return resolve({ ok: false, error: 'AXSites недоступен в этой вкладке' });
      }
      const host = location.hostname;
      const visible = (el) => {
        try { return !!(el.getClientRects && el.getClientRects().length); }
        catch (e) { return true; }
      };
      let composer = null;
      try { composer = sitesApi.findComposer(document, host, visible); } catch (e) { /* ignore */ }
      if (!composer) return resolve({ ok: false, error: 'не найдено поле ввода чата на вкладке' });
      let inserted = false;
      try { inserted = sitesApi.insertTextIntoComposer(document, composer, String(text || '')); }
      catch (e) { inserted = false; }
      if (!inserted) return resolve({ ok: false, error: 'не удалось вставить текст в поле ввода' });
      // React нужен такт на обновление состояния перед кликом/Enter
      setTimeout(() => {
        try {
          const btn = sitesApi.findSendButton(document, host, visible);
          if (btn) { btn.click(); return resolve({ ok: true, via: 'button' }); }
        } catch (e) { /* fallthrough: Enter */ }
        try {
          if (sitesApi.pressEnter(document, composer)) return resolve({ ok: true, via: 'enter' });
        } catch (e) { /* ignore */ }
        resolve({ ok: false, error: 'нет кнопки отправки, и Enter не сработал' });
      }, 350);
    });
  }
  AX.sendTextToComposer = sendTextToComposer;

  let outgoingBusy = false;
  function outgoingScan() {
    if (outgoingBusy) return;
    const sitesApi = (typeof window !== 'undefined' && window.AXSites) || null;
    if (!sitesApi || typeof sitesApi.findComposer !== 'function') return;
    outgoingBusy = true;
    const guard = setTimeout(() => { outgoingBusy = false; }, 25000);
    AX.safeSend({ type: 'AX_APP_OUTGOING', payload: { site: location.hostname } }, (resp) => {
      const msgs = (resp && resp.result && resp.result.messages) || [];
      if (!msgs.length) { clearTimeout(guard); outgoingBusy = false; return; }
      // Последовательно, по одному: веб-чат не любит пачки сообщений.
      let chain = Promise.resolve();
      msgs.forEach((m) => {
        chain = chain.then(() => sendTextToComposer(m.text)).then((res) => {
          AX.safeSend({
            type: 'AX_APP_OUTGOING_DONE',
            payload: { id: m.id, ok: !!(res && res.ok), error: (res && res.error) || '' },
          }, () => {});
          return new Promise((r) => setTimeout(r, 800));
        }).catch(() => {});
      });
      chain.then(() => { clearTimeout(guard); outgoingBusy = false; });
    });
  }
  AX.outgoingScan = outgoingScan;

  // ---------- диагностика ----------
  function debugBlocks(verbose) {
    const pres = [...document.querySelectorAll('pre')];
    const rows = pres.map((pre, i) => {
      const info = D.detectRunner(pre);
      const code = pre.querySelector('code');
      return {
        '#': i,
        verdict: info ? (info.lang + ' → ' + info.runner) : '—',
        codeClass: code ? String(code.className || '').slice(0, 70) : '(no <code>)',
        preClass: String(pre.className || '').slice(0, 70),
        dataLang: (code && (code.dataset.language || code.dataset.lang)) || pre.dataset.language || pre.dataset.lang || '',
        neighbor: pre.previousElementSibling ? String(pre.previousElementSibling.textContent || '').trim().slice(0, 50) : '',
      };
    });
    const found = rows.filter((r) => r.verdict !== '—').length;
    console.log('%c[AX debug]%c <pre>: ' + pres.length + ', execute: ' + found + ' — пришлите это, если кнопки нет',
      'font-weight:bold;color:#7c5cff', 'color:inherit');
    if (rows.length) console.table(rows);
    else console.log('[AX debug] на странице вообще нет <pre> — ответ ещё генерируется или это не страница чата');
    if (verbose) AX.toast('AX: блоков кода: ' + pres.length + ', execute: ' + found + ' (детали — консоль F12)');
    return { total: pres.length, execute: found };
  }
  window.AX_debug = () => debugBlocks(true);
  window.AX_rescan = () => { scan(document, true); AX.toast('AX: страница пересканирована'); };

  // ---------- индикатор сервера ----------
  function ensureDot() {
    if (document.getElementById('ax-server-dot')) return;
    const dot = document.createElement('div');
    dot.id = 'ax-server-dot';
dot.textContent = 'exec: …';
    dot.title = 'TerminalBridge — powered by Marusya: клик — проверить сервер, двойной клик — диагностика блоков';
    dot.onclick = () => { pingFails = 0; checkServer(); };
    dot.ondblclick = (e) => { e.preventDefault(); debugBlocks(true); };
    (document.body || document.documentElement).appendChild(dot);
  }

  let pingFails = 0;
  let oldSrvWarned = false;
  function checkServer() {
    if (document.hidden) return;
    if (!document.getElementById('ax-server-dot')) { try { ensureDot(); } catch (e) { /* ignore */ } }
    const dot = document.getElementById('ax-server-dot');
    if (dot && dot.className !== 'ax-online') dot.textContent = 'exec: …';
    AX.safeSend({ type: 'AX_PING' }, (resp) => {
      const d = document.getElementById('ax-server-dot');
      if (!d) return;
      if (resp && resp.ok) {
        pingFails = 0;
        d.className = 'ax-online';
        d.textContent = 'exec: online';
        d.title = 'Сервер на связи: ' + JSON.stringify(resp.info);
        if (resp.info && !resp.info.version && !oldSrvWarned) {
          oldSrvWarned = true;
          AX.toast('server.py старый (не сообщает версию) — обнови файл, иначе часть функций не будет работать');
        }
      } else {
        pingFails++;
        if (pingFails < 2) return;
        d.className = 'ax-offline';
        d.textContent = 'exec: offline';
        d.title = 'Сервер недоступен: ' + ((resp && resp.error) || 'нет ответа') + '. Кликните для повторной проверки или запустите server.py';
      }
    });
  }

  // ---------- observer ----------
  // Дешёвая проверка перед сканом: на каждый токен стрима приходит
  // characterData-мутация, и раньше мы каждый раз гоняли querySelectorAll('pre')
  // + полный detectRunner по всему поддереву. Если блок уже распознан и панель
  // построена (pre.dataset.axDone), пересканировать нечего.
  function needsScan(root) {
    if (!root) return false;
    if (root.tagName === 'PRE') return !root.dataset.axDone;
    if (root.shadowRoot && root.shadowRoot.querySelector && root.shadowRoot.querySelector('pre:not([data-ax-done])')) return true;
    if (!root.querySelectorAll) return false;
    const pres = root.querySelectorAll('pre');
    for (const pre of pres) if (!pre.dataset.axDone) return true;
    return false;
  }

  const observer = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'characterData') {
        const el = m.target.parentElement;
        if (!el) continue;
        const pre = el.closest('pre');
        if (pre) { if (!pre.dataset.axDone) scan(pre.parentElement || document); continue; }
        if (needsScan(el)) scan(el);
        continue;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.classList && node.classList.contains('ax-exec-panel')) continue;
        const root = node.tagName === 'PRE' ? (node.parentElement || document) : node;
        if (needsScan(root)) scan(root);
      }
    }
  });
  AX.observer = observer;

  // ---------- init ----------
  function applyPendingAuto() {
    if (!AX.settings.autoExecute) return;
    for (let i = AX.livePanels.length - 1; i >= 0; i--) {
      const h = AX.livePanels[i];
      if (h.el && !h.el.isConnected) { AX.livePanels.splice(i, 1); continue; }
      // Трогаем только «свежие» панели, которые ещё ни разу не стартовали.
      // Раньше retry() вызывался для ВСЕХ живых панелей, включая уже
      // выполненные: смена настройки могла перезапустить давно отработавшую
      // команду (дедуп по сессии historyAge возвращает 0, а окно dupAge — 60с).
      if (h.done || h.started || h.claimed) continue;
      try { h.retry(); } catch (e) { /* ignore */ }
    }
  }
  AX.applyPendingAuto = applyPendingAuto;

  // Настройки внешнего вида (палитра, кото-тема и т.п.) приходят из storage
  // асинхронно — панель могла построиться раньше. Перекрашиваем уже созданные
  // панели, когда настройки доехали или изменились на лету.
  const APPEARANCE_KEYS = ['uiTheme', 'uiPalette', 'uiRadius', 'uiBtnStyle', 'uiDensity', 'catMode', 'panelSize'];
  function applyAppearanceToPanels() {
    for (let i = AX.livePanels.length - 1; i >= 0; i--) {
      const h = AX.livePanels[i];
      if (h.el && !h.el.isConnected) { AX.livePanels.splice(i, 1); continue; }
      try { if (h.el) AX.applyPanelAppearance(h.el); } catch (e) { /* ignore */ }
    }
  }

  function init() {
    console.log('[AX] TerminalBridge — powered by Marusya загружен на ' + location.hostname);
    window.__axDiag = function () {
      const found = AX.findChatInputDetailed();
      return {
        input: AX.describeChatInput(found),
        shadowRoots: AX.collectShadowRoots().length,
        fileInputs: AX.deepQueryAll('input[type="file"]', AX.collectShadowRoots()).length,
        clipboardApi: !!(navigator.clipboard && navigator.clipboard.write),
        clipboardItem: !!window.ClipboardItem,
        execInsertImage: (function () { try { return !!document.queryCommandSupported('insertImage'); } catch (e) { return false; } })(),
      };
    };
    window.__axDiag.retryView = function () { return AX.getLastViewData() ? AX.insertImageIntoChat(AX.getLastViewData()) : Promise.resolve(false); };
    window.__axDiag.insertView = function (view) { return AX.insertImageIntoChat(view); };
    window.__axDiag.sampleView = function (dataUrl, mime) {
      return { data_url: dataUrl, mime: mime || 'image/png', size: 0, path: 'sample.png' };
    };

    AX.loadStorageState();
    AX.initSettings((changes) => {
      // изменения настроек — обновляем панели
      if (!changes) { applyAppearanceToPanels(); applyPendingAuto(); return; }
      if (APPEARANCE_KEYS.some((k) => k in changes)) applyAppearanceToPanels();
      if (changes.autoExecute && changes.autoExecute.newValue === false) {
        if (typeof AX.cancelAllAuto === 'function') AX.cancelAllAuto('Автопилот отключён в настройках');
      }
      if ((changes.autoExecute && changes.autoExecute.newValue === true) ||
          (changes.autoWeak && changes.autoWeak.newValue === true) ||
          (changes.maxAutoRuns && (changes.maxAutoRuns.newValue || 0) !== (changes.maxAutoRuns.oldValue || 0))) applyPendingAuto();
    });

    // контекстное меню: "Выполнить выделенное локально" + ручная отправка
    // текста из приложения во вкладку (AX_SEND_TEXT — запасной путь к поллингу)
    try {
      (typeof browser !== 'undefined' ? browser : chrome).runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg && msg.type === 'AX_RUN_SELECTION') AX.runArbitrary(msg.text, AX.settings.defaultRunner || 'shell');
        if (msg && msg.type === 'AX_SEND_TEXT') {
          sendTextToComposer(msg.text).then((res) => { try { sendResponse(res); } catch (e) { /* ignore */ } });
          return true; // async response
        }
        return undefined;
      });
    } catch (e) { /* ignore */ }

    scan(document);
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
    ensureDot();
    checkServer();
    AX.serverTimer = setInterval(checkServer, 30000);
    AX.scanTimer = setInterval(() => { try { scan(document); } catch (e) { /* ignore */ } }, 5000);
    // Не ждём первый двухсекундный тик: после открытия/перезагрузки вкладки
    // уже существующий ответ должен появиться в /app сразу. Интервал ниже
    // остаётся для streaming и DOM-перерисовок.
    setTimeout(() => { try { mirrorScan(); } catch (e) { /* ignore */ } }, 350);
    AX.mirrorTimer = setInterval(() => { try { mirrorScan(); } catch (e) { /* ignore */ } }, 2000);
    AX.outgoingTimer = setInterval(() => { try { outgoingScan(); } catch (e) { /* ignore */ } }, 3000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkServer(); });
    setTimeout(() => scan(document), 1500);
    setTimeout(() => scan(document), 4000);
    setTimeout(() => scan(document), 9000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
