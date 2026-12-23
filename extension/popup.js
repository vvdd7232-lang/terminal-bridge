const axApi = typeof browser !== 'undefined' ? browser : chrome;

async function axStorageGet(area, keys) {
  if (typeof browser !== 'undefined' && browser.storage && browser.storage[area]) {
    return await browser.storage[area].get(keys);
  }
  return new Promise((resolve) => {
    chrome.storage[area].get(keys, (res) => resolve(res || {}));
  });
}

async function axStorageSet(area, items) {
  if (typeof browser !== 'undefined' && browser.storage && browser.storage[area]) {
    return await browser.storage[area].set(items);
  }
  return new Promise((resolve) => {
    chrome.storage[area].set(items, () => resolve());
  });
}

async function axStorageRemove(area, keys) {
  if (typeof browser !== 'undefined' && browser.storage && browser.storage[area]) {
    return await browser.storage[area].remove(keys);
  }
  return new Promise((resolve) => {
    chrome.storage[area].remove(keys, () => resolve());
  });
}

// Popup: быстрые настройки + проверка сервера + копирование промпта.
// Токен доступа больше не вводится руками: расширение получает его из ссылки
// server.py (#ax-setup) и хранит в storage.local; ни поле, ни чтение тут не нужны.
// Остальные параметры — на странице настроек (options.html).
const $ = (id) => document.getElementById(id);
let loaded = false; // save блокируется, пока настройки не прочитаны

function clamp(v, lo, hi, fb) {
  v = parseInt(v, 10);
  if (!Number.isFinite(v)) return fb;
  return Math.max(lo, Math.min(hi, v));
}

async function load() {
  let d;
  try {
    d = await axStorageGet('sync', [
      'serverUrl', 'timeout', 'requireConfirm', 'autoExecute', 'autoInsert', 'autoSend', 'autoDelay',
      'uiTheme', 'uiStyle', 'uiPalette', 'uiRadius', 'uiBtnStyle', 'uiDensity',
    ]);
  } catch {
    $('status').className = 'status err';
    $('status').textContent = 'Не удалось прочитать настройки (расширение обновляется? закрой попап и открой заново)';
    return;
  }
  if (d.serverUrl) $('serverUrl').value = d.serverUrl;
  if (d.timeout != null) $('timeout').value = d.timeout;
  $('requireConfirm').checked = d.requireConfirm !== false;
  $('autoExecute').checked = d.autoExecute === true;
  $('autoInsert').checked = d.autoInsert === true;
  $('autoSend').checked = d.autoSend === true;
  if (d.autoDelay != null) $('autoDelay').value = d.autoDelay;
  
  // Оформление в popup использует те же глобальные токены и значения, что
  // страница настроек и панели сайта. Раньше popup применял только стиль,
  // поэтому тема, палитра и геометрия выглядели как отдельный интерфейс.
  applyPopupAppearance(d);
  initStyleSwitcher(d.uiStyle || 'linear');

  loaded = true;
  updateWarn();
  try { $('ver').textContent = 'v' + axApi.runtime.getManifest().version; } catch {}
  ping();
}

function applyPopupAppearance(settings) {
  const root = document.documentElement;
  const values = {
    'data-ax-style': [settings.uiStyle, ['linear', 'warp', 'glass'], 'linear'],
    'data-ax-palette': [settings.uiPalette, ['indigo', 'ocean', 'emerald', 'sunset', 'amethyst'], 'indigo'],
    'data-ax-radius': [settings.uiRadius, ['none', 'sharp', 'soft', 'round', 'pill'], 'soft'],
    'data-ax-btn': [settings.uiBtnStyle, ['soft', 'solid', 'outline', 'flat', 'tile'], 'soft'],
    'data-ax-density': [settings.uiDensity, ['compact', 'normal', 'spacious'], 'normal'],
  };
  Object.entries(values).forEach(([attr, [value, allowed, fallback]]) => {
    const selected = allowed.includes(value) ? value : fallback;
    if (selected === fallback) root.removeAttribute(attr);
    else root.setAttribute(attr, selected);
  });

  // `auto` намеренно снимает явную тему, чтобы сработал prefers-color-scheme.
  const theme = ['light', 'dark'].includes(settings.uiTheme) ? settings.uiTheme : 'auto';
  if (theme === 'auto') root.removeAttribute('data-ax-theme');
  else root.setAttribute('data-ax-theme', theme);
}

function initStyleSwitcher(currentStyle) {
  const seg = $('uiStyleSeg');
  if (!seg) return;
  const setStyle = (style) => {
    document.documentElement.setAttribute('data-ax-style', style);
    const btns = seg.querySelectorAll('.style-btn');
    btns.forEach((b) => b.classList.toggle('active', b.getAttribute('data-v') === style));
  };
  setStyle(['linear', 'warp', 'glass'].includes(currentStyle) ? currentStyle : 'linear');

  seg.onclick = async (e) => {
    const btn = e.target.closest('.style-btn');
    if (!btn) return;
    const style = btn.getAttribute('data-v');
    if (!style) return;
    setStyle(style);
    try {
      await axStorageSet('sync', { uiStyle: style });
    } catch (e) { /* ignore */ }
  };
}

async function ping() {
  const box = $('status');
  box.className = 'status';
  box.textContent = 'Проверка сервера…';
  const serverUrl = $('serverUrl').value.trim();
  const pr = axApi.runtime.sendMessage({ type: 'AX_PING', serverUrl });
  const fmtPing = (info) => {
    const v = info && info.version ? 'v' + info.version : '';
    const p = info && info.port ? '(порт ' + info.port + ')' : '';
    return 'Сервер ' + (v ? v + ' ' : '') + 'на связи' + p;
  };
  if (pr && pr.then) {
    pr.then((resp) => {
      if (resp && resp.ok) {
        const info = resp.info || {};
        if (resp.discoveredUrl && $('serverUrl').value !== resp.discoveredUrl) {
          $('serverUrl').value = resp.discoveredUrl;
        }
        if (info.auth_required && info.auth_ok === false) {
          box.className = 'status err';
          box.textContent = 'Сервер на связи, но токен не принят. Обнови server.py или открой ссылку из его консоли.';
        } else {
          box.className = 'status ok';
          box.textContent = fmtPing(info) + (resp.autoDiscovered ? ' [найден]' : '');
        }
      } else {
        box.className = 'status err';
        box.textContent = 'Сервер недоступен (' + ((resp && resp.error) || 'нет ответа') + '). Запустите: python server.py';
      }
    }).catch((err) => {
      box.className = 'status err';
      box.textContent = 'Сервер недоступен (' + ((err && err.message) || 'нет ответа') + '). Запустите: python server.py';
    });
  } else {
    chrome.runtime.sendMessage({ type: 'AX_PING', serverUrl }, (resp) => {
      const err = chrome.runtime.lastError;
      if (!err && resp && resp.ok) {
        const info = resp.info || {};
        if (resp.discoveredUrl && $('serverUrl').value !== resp.discoveredUrl) {
          $('serverUrl').value = resp.discoveredUrl;
        }
        if (info.auth_required && info.auth_ok === false) {
          box.className = 'status err';
          box.textContent = 'Сервер на связи, но токен не принят. Обнови server.py или открой ссылку из его консоли.';
        } else {
          box.className = 'status ok';
          box.textContent = fmtPing(info) + (resp.autoDiscovered ? ' [найден]' : '');
        }
      } else {
        box.className = 'status err';
        const msg = (err && err.message) || (resp && resp.error) || 'нет ответа';
        box.textContent = 'Сервер недоступен (' + msg + '). Запустите: python server.py';
      }
    });
  }
}

function updateWarn() {
  // #autoWarn в новой вёрстке — flex-плашка: показываем через flex, чтобы
  // иконка и текст остались выровнены по верху.
  const el = $('autoWarn');
  if (!el) return;
  el.style.display = $('autoExecute').checked ? 'flex' : 'none';
}

$('save').onclick = async () => {
  if (!loaded) { $('status').className = 'status err'; $('status').textContent = 'Настройки ещё не загружены — подожди секунду'; return; }
  let autoInsert = $('autoInsert').checked;
  let autoSend = $('autoSend').checked;
  // См. комментарий в options.js: молча включать автовставку нельзя, иначе
  // снятая галочка «воскресает» после сохранения.
  if (autoSend && !autoInsert) { autoSend = false; $('autoSend').checked = false; }
  await axStorageSet('sync', {
    serverUrl: $('serverUrl').value.trim() || 'http://127.0.0.1:8765',
    timeout: clamp($('timeout').value, 2, 600, 30),
    requireConfirm: $('requireConfirm').checked,
    autoExecute: $('autoExecute').checked,
    autoInsert,
    autoSend,
    autoDelay: clamp($('autoDelay').value, 0, 30, 3),
  });
  // Токен не трогаем: его кладёт в storage.local ссылка из server.py (#ax-setup).
  try { await axStorageRemove('sync', ['authToken']); } catch (e) { /* старые версии */ }
  updateWarn();
  ping();
};

$('ping').onclick = ping;

$('copyPrompt').onclick = async () => {
  const autoEl = $('autoExecute');
  const promptText = (typeof AX_buildPrompt === 'function')
    ? AX_buildPrompt(!!(autoEl && autoEl.checked))
    : AX_PROMPT;
  try {
    let ok = false;
    try {
      await navigator.clipboard.writeText(promptText);
      ok = true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = promptText;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    }
    if (ok) {
      $('copyPrompt').textContent = 'Промпт скопирован!';
      setTimeout(() => ($('copyPrompt').textContent = 'Скопировать промпт для ИИ'), 2000);
    } else {
      alert('Не удалось скопировать. Полный промпт лежит в файле SYSTEM_PROMPT.md');
    }
  } catch {
    alert('Не удалось скопировать. Полный промпт лежит в файле SYSTEM_PROMPT.md');
  }
};

$('autoExecute').onchange = updateWarn;
$('autoSend').onchange = () => { if ($('autoSend').checked) $('autoInsert').checked = true; };
$('autoInsert').onchange = () => { if (!$('autoInsert').checked) $('autoSend').checked = false; };
$('openOptions').onclick = () => { axApi.runtime.openOptionsPage(); };

// Приложение-компаньон (server.py → /app): режимы автопилота, лента, терминал.
$('openApp').onclick = () => {
  const base = ($('serverUrl').value.trim() || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const url = base + '/app';
  if (axApi.tabs && axApi.tabs.create) axApi.tabs.create({ url });
  else window.open(url, '_blank');
};

load();

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
    $('save').click();
  }
});
