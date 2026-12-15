// TerminalBridge options: MCP status, tools, and report UI.
// --- MCP (экспериментально) --------------------------------------------------
// Всё общение с сервером идёт через background: только он знает authToken.
// Здесь — чистый UI: показать статус, нарисовать серверы и инструменты.

function updateMcpBox() {
  const box = $('mcpBox');
  const on = $('mcpEnabled').checked;
  if (box) box.hidden = !on;
  return on;
}

// Отправляет сообщение в background. В options это обычный runtime.sendMessage,
// но через Promise-обёртку: Firefox и Chrome возвращают по-разному.
function mcpSend(msg) {
  return new Promise((resolve) => {
    try {
      const p = axApi.runtime.sendMessage(msg);
      if (p && typeof p.then === 'function') { p.then(resolve, () => resolve(null)); return; }
      axApi.runtime.sendMessage(msg, (resp) => {
        const err = axApi.runtime.lastError;
        resolve(err ? null : resp);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

function mcpSetChip(text, kind) {
  const chip = $('mcpChip');
  if (!chip) return;
  chip.textContent = text;
  chip.className = 'ax-chip' + (kind ? ' ax-chip-' + kind : '');
}

function renderMcpServers(servers) {
  const box = $('mcpServers');
  if (!box) return;
  box.textContent = '';
  if (!servers || !servers.length) {
    box.textContent = 'Серверы не настроены.';
    return;
  }
  servers.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'ax-mcp-row';
    const name = document.createElement('span');
    name.className = 'ax-mcp-name';
    name.textContent = s.name;
    const cmd = document.createElement('span');
    cmd.className = 'ax-mcp-cmd';
    // HTTP-серверу команды не нужны: раньше он рисовался пустой строкой и
    // выглядел «сломанным». Показываем транспорт и адрес.
    cmd.textContent = (s.transport === 'http')
      ? 'http: ' + (s.url || '—')
      : (s.transport === 'stdio' ? 'stdio: ' + [s.command].concat(s.args || []).join(' ') : [s.command].concat(s.args || []).join(' '));
    row.appendChild(name);
    row.appendChild(cmd);
    const state = document.createElement('span');
    state.className = 'ax-chip ax-chip-' + (s.error ? 'danger' : s.running ? 'ok' : s.enabled ? 'warn' : '');
    state.textContent = s.error ? 'ошибка' : s.running ? 'запущен' : s.enabled ? 'не запущен' : 'выключен';
    row.appendChild(state);
    if (s.error) {
      const err = document.createElement('span');
      err.className = 'ax-mcp-err';
      err.textContent = s.error;
      row.appendChild(err);
    }
    box.appendChild(row);
  });
}

function renderMcpTools(tools) {
  const box = $('mcpTools');
  const count = $('mcpToolsCount');
  if (!box) return;
  box.textContent = '';
  if (!tools || !tools.length) {
    if (count) count.textContent = '0';
    box.textContent = 'Инструментов нет: проверьте, что серверы включены в конфиге и запускаются.';
    return;
  }
  if (count) count.textContent = String(tools.length);
  tools.forEach((t) => {
    const row = document.createElement('div');
    row.className = 'ax-mcp-row';
    const name = document.createElement('span');
    name.className = 'ax-mcp-name';
    name.textContent = t.name;
    const srv = document.createElement('span');
    srv.className = 'ax-mcp-cmd';
    srv.textContent = t.server;
    row.appendChild(name);
    row.appendChild(srv);
    if (t.description) {
      const desc = document.createElement('span');
      desc.textContent = String(t.description).slice(0, 160);
      row.appendChild(desc);
    }
    box.appendChild(row);
  });
}

async function mcpLoadStatus() {
  const resp = await mcpSend({ type: 'AX_MCP_STATUS' });
  const st = (resp && resp.ok && resp.status) || null;
  if (!st) {
    mcpSetChip('нет связи с background', 'danger');
    return;
  }
  if (!st.reachable) {
    mcpSetChip('сервер недоступен', 'danger');
    const hint = $('mcpHint');
    if (hint) hint.textContent = 'Локальный сервер не отвечает. Запустите server.py и обновите адрес в настройках подключения.';
    return;
  }
  if (!st.enabled) {
    mcpSetChip('MCP выключен на сервере', 'warn');
    const hint = $('mcpHint');
    if (hint) hint.textContent = 'Сервер запущен без флага --mcp. Перезапустите его с этим флагом, чтобы включить MCP.';
    renderMcpServers([]);
    renderMcpTools([]);
    return;
  }
  mcpSetChip('включён', 'ok');
  const hint = $('mcpHint');
  if (hint) {
    const warns = Array.isArray(st.configWarnings) ? st.configWarnings : [];
    if (st.configError) {
      hint.textContent = 'Ошибка конфига: ' + st.configError;
    } else if (warns.length) {
      // Одна плохая запись больше не выключает весь MCP — но пользователь
      // должен видеть, почему сервера нет в списке.
      hint.textContent = 'Пропущены записи конфига: ' + warns.join('; ');
    } else {
      hint.textContent = 'MCP-серверы подняты локальным сервером (stdio или HTTP).';
    }
  }
  const cfg = $('mcpConfig');
  if (cfg) cfg.textContent = st.config || '—';
  renderMcpServers(st.servers);
}

async function mcpLoadTools() {
  if (!updateMcpBox()) return;
  mcpSetChip('проверяю…', 'warn');
  await mcpLoadStatus();
  const resp = await mcpSend({ type: 'AX_MCP_TOOLS' });
  if (!resp || !resp.ok) {
    const err = (resp && resp.error) || 'сервер не ответил';
    mcpSetChip('ошибка', 'danger');
    renderMcpTools([]);
    statusMsg('MCP: ' + err, 'err');
    return;
  }
  renderMcpTools(resp.result.tools || []);
  renderMcpServers(resp.result.servers || []);
  statusMsg('MCP: найдено инструментов — ' + (resp.result.count || 0), 'ok');
}

async function mcpReloadConfig() {
  if (!updateMcpBox()) return;
  statusMsg('MCP: перечитываю конфиг…');
  const resp = await mcpSend({ type: 'AX_MCP_RELOAD' });
  if (!resp || !resp.ok) {
    statusMsg('MCP: ' + ((resp && resp.error) || 'не удалось перечитать конфиг'), 'err');
    return;
  }
  await mcpLoadTools();
}

// Отчёт по инструментам для ИИ: точные имена, описания, аргументы и готовые
// блоки execute-mcp. Без него модель выдумывает «blender.create_cube» вместо
// настоящего имени инструмента — и вызов падает.
//
// Здесь НЕТ проверки updateMcpBox(): отчёт — справочная информация для модели,
// а не вызов инструмента, поэтому он нужен и при выключенном MCP. Раньше такая
// проверка была, и при mcpEnabled=false кнопка молча ничего не делала.
async function mcpReport(save) {
  const note = $('mcpReportNote');
  if (note) note.textContent = save ? 'Формирую отчёт и сохраняю…' : 'Формирую отчёт…';
  const resp = await mcpSend({ type: 'AX_MCP_REPORT', payload: { save: !!save } });
  if (!resp || !resp.ok) {
    const err = (resp && resp.error) || 'сервер не ответил';
    if (note) note.textContent = 'Не получилось: ' + err;
    statusMsg('MCP: ' + err, 'err');
    return;
  }
  const res = resp.result || {};
  const text = res.text || '';
  if (save && res.saved_to) {
    if (note) note.textContent = 'Готово: ' + res.saved_to +
      ' · вставь этот файл в чат или приложи как контекст';
    statusMsg('MCP: список инструментов сохранён на рабочий стол', 'ok');
  } else {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      if (note) note.textContent = 'Скопировано (' + (res.count || 0) +
        ' инструментов). Вставь в чат первым сообщением.';
      statusMsg('MCP: список инструментов скопирован в буфер', 'ok');
    } catch (e) {
      if (note) note.textContent = 'Скопировать не вышло: ' + (e && e.message ? e.message : e);
    }
  }
}
