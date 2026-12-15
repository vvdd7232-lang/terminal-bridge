// TerminalBridge options: local execution journal, statistics, and exports.
// --- Журнал выполнений ------------------------------------------------------
// Отчёт для аудита и для себя: «что вообще запускалось на этой машине».
// Данные лежат локально (axCommandLog), вывод команд не сохраняем — только
// текст команды, среду, код возврата и время.
function journalLines(entries, secrets) {
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (t) => {
    const d = new Date(t || Date.now());
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  };
  // Повторное маскирование перед выгрузкой: записи могли остаться от версии
  // расширения, которая ещё не маскировала секреты при записи.
  const safe = (v) => {
    const text = String(v == null ? '' : v);
    if (!text) return text;
    try { return AXDetector.redactSecrets(text, secrets); } catch (e) { return text; }
  };
  const list = Array.isArray(entries) ? entries : [];
  const out = [];
  out.push('# Журнал выполнений — TerminalBridge — powered by Marusya');
  out.push('');
  out.push('Всего записей: **' + list.length + '** · выгружено: ' + fmtTime(Date.now()) +
    ' · версия расширения: ' + (() => { try { return axApi.runtime.getManifest().version; } catch (e) { return '?'; } })());
  out.push('');
  out.push('> Команды выполнялись локально на этом ПК. Вывод команд в журнал не пишется,');
  out.push('> секреты (токен доступа) в командах не сохраняются.');
  out.push('');
  if (!list.length) {
    out.push('_Записей пока нет._');
    return out.join('\n') + '\n';
  }
  out.push('| # | Когда | Среда | Код | Команда |');
  out.push('|---|-------|-------|-----|---------|');
  list.forEach((e, i) => {
    const cmd = safe(e.cmd).replace(/\|/g, '\\|').replace(/\n/g, ' ↵ ').slice(0, 200);
    const code = (typeof e.exit === 'number') ? String(e.exit) : (e.status || '');
    out.push('| ' + (i + 1) + ' | ' + fmtTime(e.t) + ' | `' + (e.runner || 'shell') + '` | ' + code + ' | `' + cmd + '` |');
  });
  out.push('');
  out.push('## Полные тексты команд');
  out.push('');
  list.forEach((e, i) => {
    out.push('### ' + (i + 1) + '. ' + fmtTime(e.t) + ' · `' + (e.runner || 'shell') + '`' +
      ((typeof e.exit === 'number') ? ' · exit=' + e.exit : ''));
    out.push('');
    const langs = { shell: 'execute', python: 'execute-python', node: 'execute-js', powershell: 'execute-pwsh' };
    out.push('```' + (langs[e.runner] || 'execute'));
    out.push(safe(e.cmd));
    out.push('```');
    out.push('');
  });
  return out.join('\n') + '\n';
}

async function exportJournal() {
  clearSticky();
  try {
    const raw = await axStorageGet('local', ['axCommandLog', 'authToken']);
    const entries = (raw && Array.isArray(raw.axCommandLog)) ? raw.axCommandLog : [];
    // Свой токен тоже маскируем: вдруг он встретится в тексте команды.
    const text = journalLines(entries, [raw && raw.authToken]);
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'terminal-bridge-journal.md';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    statusMsg(entries.length
      ? 'Журнал выгружен: ' + entries.length + ' записей (terminal-bridge-journal.md)'
      : 'Журнал пуст — сначала выполни что-нибудь', entries.length ? 'ok' : '');
  } catch (e) {
    statusMsg('Ошибка выгрузки журнала: ' + e, 'err');
  }
}

async function showJournalCount() {
  try {
    const raw = await axStorageGet('local', ['axCommandLog']);
    const n = (raw && Array.isArray(raw.axCommandLog)) ? raw.axCommandLog.length : 0;
    const el = $('journalCount');
    if (el) el.textContent = n ? n + ' записей' : 'пусто';
  } catch (e) { /* ignore */ }
}

async function clearJournal() {
  clearSticky();
  try {
    await axStorageRemove('local', ['axCommandLog']);
    statusMsg('Журнал выполнений очищен', 'ok');
    showJournalCount();
  } catch (e) {
    statusMsg('Не удалось очистить журнал: ' + e, 'err');
  }
}

// --- Статистика и достижения -------------------------------------------------
// Счётчики лежат в storage.local (axStats), считает их контент-скрипт при
// запусках. Здесь — только отрисовка виджета и сброс. Метки достижений общие
// с контентом (AXDetector.achievementState), поэтому страница не дублирует список.
async function renderStats() {
  let stats = {};
  try {
    const raw = await axStorageGet('local', ['axStats']);
    stats = (raw && raw.axStats) || {};
  } catch (e) { /* ignore */ }
  const set = (id, v) => { const el = $(id); if (el) el.textContent = String(v); };
  set('statRuns', stats.runs || 0);
  set('statOk', stats.ok || 0);
  set('statErr', stats.err || 0);
  set('statStreak', stats.bestStreak || 0);
  set('statViews', stats.view || 0);
  set('statDays', Object.keys(stats.days || {}).length);

  // Уровень и полоса опыта считаются из тех же счётчиков (см. AXDetector.levelFor).
  let lvl = { level: 1, into: 0, need: 100, pct: 0 };
  try { lvl = AXDetector.levelFor(stats); } catch (e) { /* ignore */ }
  const lvlNum = $('lvlNum');
  if (lvlNum) lvlNum.textContent = String(lvl.level);
  const lvlXp = $('lvlXp');
  if (lvlXp) lvlXp.textContent = lvl.into + ' / ' + lvl.need + ' XP';
  const lvlBar = $('lvlBar');
  if (lvlBar) lvlBar.style.width = lvl.pct + '%';

  const grid = $('achGrid');
  if (!grid) return;
  grid.textContent = '';
  let all = [];
  try { all = AXDetector.achievementState(stats); } catch (e) { all = []; }
  const opened = all.filter((a) => a.unlocked).length;
  const cnt = $('achCount');
  if (cnt) cnt.textContent = opened + ' из ' + all.length;
  all.forEach((a) => {
    const item = document.createElement('div');
    item.className = 'ax-ach-item' + (a.unlocked ? ' on' : '');
    const ico = document.createElement('span');
    ico.className = 'ax-ach-ico';
    ico.appendChild(AXIcons.create(a.unlocked ? a.icon : 'lock'));
    if (a.unlocked) ico.classList.add('is-unlocked');
    const txt = document.createElement('div');
    txt.className = 'ax-ach-txt';
    const b = document.createElement('b');
    b.textContent = a.title;
    const desc = document.createElement('i');
    desc.textContent = a.desc;
    txt.appendChild(b);
    txt.appendChild(desc);
    if (!a.unlocked && a.goal > 1) {
      const bar = document.createElement('div');
      bar.className = 'ax-ach-bar';
      const fill = document.createElement('i');
      fill.style.width = Math.min(100, Math.round(((a.have || 0) / a.goal) * 100)) + '%';
      bar.appendChild(fill);
      txt.appendChild(bar);
    }
    item.appendChild(ico);
    item.appendChild(txt);
    grid.appendChild(item);
  });
}

async function resetStats() {
  clearSticky();
  if (!confirm('Сбросить статистику и достижения?')) return;
  try {
    await axStorageRemove('local', ['axStats']);
    await renderStats();
    statusMsg('Статистика и достижения сброшены', 'ok');
  } catch (e) {
    statusMsg('Не удалось сбросить статистику: ' + e, 'err');
  }
}

// --- Экспорт журнала в PDF ---------------------------------------------------
// Печатаем отдельный HTML-документ через скрытый iframe: в системном диалоге
// печати пользователь выбирает «Сохранить как PDF». Так не нужны внешние
// PDF-библиотеки (их пришлось бы тащить в расширение и обновлять).
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function journalHtml(entries, secrets) {
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (t) => {
    const d = new Date(t || Date.now());
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  };
  const safe = (v) => {
    const text = String(v == null ? '' : v);
    try { return AXDetector.redactSecrets(text, secrets); } catch (e) { return text; }
  };
  const list = Array.isArray(entries) ? entries : [];
  let ver = '?';
  try { ver = axApi.runtime.getManifest().version; } catch (e) { /* ignore */ }
  const rows = list.map((e, i) => {
    const code = (typeof e.exit === 'number') ? String(e.exit) : (e.status || '');
    return '<tr><td>' + (i + 1) + '</td><td>' + escapeHtml(fmtTime(e.t)) + '</td><td><code>' +
      escapeHtml(e.runner || 'shell') + '</code></td><td>' + escapeHtml(code) + '</td></tr>' +
      '<tr class="cmd"><td colspan="4"><code>' + escapeHtml(safe(e.cmd)) + '</code></td></tr>';
  }).join('');
  return '<!doctype html><html lang="ru"><head><meta charset="utf-8">' +
    '<title>Журнал выполнений — TerminalBridge — powered by Marusya</title><style>' +
    'body{font:13px/1.5 -apple-system,"Segoe UI",Roboto,Arial,sans-serif;margin:24px;color:#181b26}' +
    'h1{font-size:19px;margin:0 0 4px}p.meta{color:#5b6172;margin:0 0 16px;font-size:12px}' +
    'table{width:100%;border-collapse:collapse;margin-bottom:18px}' +
    'th,td{border:1px solid #d5d9e6;padding:5px 7px;text-align:left;vertical-align:top}' +
    'th{background:#f1f3f9;font-size:12px}' +
    'code{font-family:ui-monospace,Consolas,monospace;font-size:11px;white-space:pre-wrap;word-break:break-all}' +
    'tr.cmd td{background:#fafbfe}' +
    'footer{margin-top:18px;color:#5b6172;font-size:11px}' +
    '@media print{body{margin:12mm}}' +
    '</style></head><body>' +
    '<h1>Журнал выполнений — TerminalBridge — powered by Marusya</h1>' +
    '<p class="meta">Записей: ' + list.length + ' · выгружено: ' + escapeHtml(fmtTime(Date.now())) +
    ' · версия расширения: ' + escapeHtml(ver) + '</p>' +
    (list.length
      ? '<table><thead><tr><th>#</th><th>Когда</th><th>Среда</th><th>Код</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<p>Записей пока нет.</p>') +
    '<footer>Команды выполнялись локально на этом ПК. Вывод команд в журнал не сохраняется, токен доступа замаскирован.</footer>' +
    '</body></html>';
}

async function exportJournalPdf() {
  clearSticky();
  try {
    const raw = await axStorageGet('local', ['axCommandLog', 'authToken']);
    const entries = (raw && Array.isArray(raw.axCommandLog)) ? raw.axCommandLog : [];
    if (!entries.length) { statusMsg('Журнал пуст — сначала выполни что-нибудь', ''); return; }
    const html = journalHtml(entries, [raw && raw.authToken]);
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
    document.body.appendChild(frame);
    const doc = frame.contentDocument || (frame.contentWindow && frame.contentWindow.document);
    if (!doc) throw new Error('нет доступа к фрейму печати');
    doc.open(); doc.write(html); doc.close();
    const win = frame.contentWindow;
    let fired = false;
    const run = () => {
      if (fired) return;
      fired = true;
      try { win.focus(); win.print(); } catch (e) { /* ignore */ }
      // Сам фрейм убираем позже: пока открыт диалог печати, документ должен жить.
      setTimeout(() => { try { frame.remove(); } catch (e) { /* ignore */ } }, 60000);
    };
    frame.onload = () => setTimeout(run, 60);
    if (doc.readyState === 'complete') setTimeout(run, 100);
    setTimeout(run, 600); // страховка, если onload уже проскочил
    statusMsg('Открыт диалог печати — выбери «Сохранить как PDF»', 'ok');
  } catch (e) {
    statusMsg('Не удалось подготовить PDF: ' + e, 'err');
  }
}
