/* TerminalBridge — ax-state.js
 * Локальное состояние вкладки: история запусков, статистика, закреплённые
 * команды и подписка на изменения storage. Загружается после ax-core.js.
 */
(function () {
  'use strict';

  const AX = window.AX;
  const D = window.AXDetector;
  if (!AX || !D || AX.__stateLoaded) return;
  AX.__stateLoaded = true;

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
})();
