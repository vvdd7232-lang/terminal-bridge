/* Тесты автовставки и автоотправки (autopilot: вывод -> поле чата -> Send).
 *
 * Почему отдельный файл: раньше эти два пути проверялись только косвенно, и
 * в них жили три реальные ошибки:
 *  1) служебный маркер «[LOCAL EXEC] seq=N status=running» убирался из поля
 *     только у textarea/input, а в contenteditable (ChatGPT, Claude, DeepSeek,
 *     Gemini) оставался навсегда и уезжал в чат вместе с результатом;
 *  2) autoSendToChat считал успехом сам клик по Send, даже если сообщение
 *     никуда не ушло, и не защищался от повторного вызова — два вызова давали
 *     два клика и два сообщения;
 *  3) вставка в contenteditable шла в ТЕКУЩЕЕ выделение документа: если каретка
 *     стояла вне поля (пользователь только что кликнул в настройках), текст
 *     уходил не туда, а вызов рапортовал об успехе.
 *
 * Запуск:  cd tests && npm run test:insert
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const EXT_DIR = path.join(__dirname, '..', 'extension');
const AX_FILES = ['ax-detector.js', 'ax-core.js', 'ax-chat.js', 'ax-state.js', 'ax-view.js', 'ax-icons.js', 'ax-panel.js', 'content.js'];
const AX_SOURCES = AX_FILES.map((f) => ({ name: f, code: fs.readFileSync(path.join(EXT_DIR, f), 'utf8') }));

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else {
    failed++;
    failures.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
    console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const createdEnvs = [];

function makeDom(html, opts) {
  opts = opts || {};
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>', {
    url: opts.url || 'https://chatgpt.com/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const window = dom.window;

  // jsdom не считает геометрию — детектор поля ввода отбрасывает «невидимое».
  window.Element.prototype.getBoundingClientRect = function () {
    const raw = this.getAttribute && this.getAttribute('data-rect');
    if (!raw) return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 };
    const [x, y, w, h] = raw.split(',').map(Number);
    return { x, y, width: w, height: h, top: y, left: x, bottom: y + h, right: x + w };
  };
  if (!('isContentEditable' in window.HTMLElement.prototype)) {
    Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', {
      configurable: true,
      get() {
        let node = this;
        while (node && node.nodeType === 1) {
          const v = node.getAttribute && node.getAttribute('contenteditable');
          if (v === 'true' || v === 'plaintext-only') return true;
          if (v === 'false') return false;
          node = node.parentElement;
        }
        return false;
      },
    });
  }
  window.InputEvent = class InputEvent extends window.Event {
    constructor(type, init) { super(type, init); init = init || {}; this.inputType = init.inputType || ''; this.data = init.data; }
  };
  // По умолчанию execCommand «не поддержан» — как в части редакторов.
  if (opts.execCommand !== undefined) window.document.execCommand = opts.execCommand;

  window.chrome = {
    runtime: {
      id: 'test', getURL: (p) => 'chrome-extension://test/' + p,
      sendMessage: (msg, cb) => { const r = { ok: true, settings: {}, result: null }; if (cb) { cb(r); return; } return Promise.resolve(r); },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() },
      sync: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() },
      onChanged: { addListener: () => {} },
    },
  };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  for (const mod of AX_SOURCES) window.eval(mod.code);
  if (typeof window.__axDiag !== 'function') {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
  }
  const env = { dom, window, AX: window.AX };
  createdEnvs.push(env);
  return env;
}

const COMPOSER_HTML =
  '<div data-rect="0,0,900,300">сообщения</div>' +
  '<form class="composer">' +
  '  <div id="ed" contenteditable="true" data-rect="100,600,800,60" class="ProseMirror"><p></p></div>' +
  '  <button data-testid="send-button" id="snd" data-rect="860,600,40,40">send</button>' +
  '</form>';

const TEXTAREA_HTML =
  '<div data-rect="0,0,900,300">сообщения</div>' +
  '<form>' +
  '  <textarea id="ta" data-rect="100,600,800,40"></textarea>' +
  '  <button data-testid="send-button" id="snd" data-rect="860,600,40,40">send</button>' +
  '</form>';

function settings(env, patch) {
  env.AX.settings = Object.assign({}, env.AX.DEFAULTS, { requireConfirm: false }, patch || {});
}

(async function main() {

console.log('\n[1] Маркер «status=running» заменяется результатом (contenteditable)');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: false });
  const el = env.window.document.getElementById('ed');
  env.AX.insertIntoChat('\n[LOCAL EXEC] seq=1 status=running runner=shell\n$ ls -la\n');
  check('маркер вставлен', /status=running/.test(el.textContent), el.textContent);
  const result = '\n```text\n[LOCAL EXEC RESULT] seq=1 status=done runner=shell exit=0\n$ ls -la\n--- stdout ---\nfile1\n```\n';
  const ret = env.AX.insertIntoChat(result);
  check('вставка вернула поле', !!ret, ret);
  check('маркер убран из поля', !/status=running/.test(el.textContent), el.textContent);
  check('результат остался', /LOCAL EXEC RESULT/.test(el.textContent), el.textContent);
  check('вывод на месте', /file1/.test(el.textContent), el.textContent);
}

console.log('\n[2] То же для textarea (регрессия не сломала прежний путь)');
{
  const env = makeDom(TEXTAREA_HTML, { url: 'https://chat.deepseek.com/' });
  settings(env, { autoInsert: true, autoSend: false });
  const ta = env.window.document.getElementById('ta');
  env.AX.insertIntoChat('\n[LOCAL EXEC] seq=2 status=running runner=shell\n$ ls\n');
  env.AX.insertIntoChat('\n```text\n[LOCAL EXEC RESULT] seq=2 status=done runner=shell exit=0\n$ ls\n--- stdout ---\nx\n```\n');
  check('маркер убран из textarea', !/status=running/.test(ta.value), ta.value);
  check('результат в textarea', /LOCAL EXEC RESULT/.test(ta.value), ta.value);
}

console.log('\n[2b] результат MCP проходит через форматирование и автовставку');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: false });
  const mcpRun = env.AX.mcpResultToRun({
    server: 'fake', tool: 'read', result: { content: [{ type: 'text', text: 'MCP-ответ: готово' }] },
  });
  const formatted = env.AX.formatRunResult('execute-mcp', 'mcp', mcpRun, 42, 'short');
  const input = env.AX.insertIntoChat('\n```text\n' + formatted + '\n```\n');
  const composer = env.window.document.getElementById('ed');
  check('MCP оформлен как runner=mcp', /runner=mcp/.test(formatted), formatted);
  check('MCP-ответ попал в поле чата', !!input && /MCP-ответ: готово/.test(composer.textContent), composer.textContent);
}

console.log('\n[3] stripExecMarkers работает и без предварительной вставки результата');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true });
  const el = env.window.document.getElementById('ed');
  env.AX.noteToChat('\n[LOCAL EXEC] seq=7 status=running runner=shell\n$ dir\n');
  check('маркер появился', /status=running/.test(el.textContent), el.textContent);
  const removed = env.AX.stripExecMarkers(el);
  check('stripExecMarkers вернул true', removed === true, removed);
  check('маркера больше нет', !/status=running/.test(el.textContent), el.textContent);
}

console.log('\n[4] Вставка в contenteditable при каретке вне поля');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true });
  const el = env.window.document.getElementById('ed');
  const outside = env.window.document.createElement('div');
  outside.textContent = 'внешний текст';
  env.window.document.body.appendChild(outside);
  // Ставим каретку ВНЕ поля ввода — как после клика в попап настроек.
  const range = env.window.document.createRange();
  range.selectNodeContents(outside);
  range.collapse(false);
  const sel = env.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const ret = env.AX.insertIntoChat('привет из расширения');
  check('вставка сообщила успех', !!ret, ret);
  check('текст попал в поле чата', /привет из расширения/.test(el.textContent), el.textContent);
}

console.log('\n[5] Автоотправка: дубль результата НЕ отправляется дважды');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: false });
  const el = env.window.document.getElementById('ed');
  env.AX.insertIntoChat('\n```text\n[LOCAL EXEC RESULT] seq=3 status=done runner=shell exit=0\n$ ls\n--- stdout ---\na\n```\n');
  const ret = env.AX.insertIntoChat('\n```text\n[LOCAL EXEC RESULT] seq=3 status=done runner=shell exit=0\n$ ls\n--- stdout ---\na\n```\n');
  check('вторая вставка того же текста — дубль', !!(ret && ret.__axInsertDuplicate), ret && ret.__axInsertDuplicate);
  check('в поле один результат', (el.textContent.match(/LOCAL EXEC RESULT/g) || []).length === 1, el.textContent);
}

console.log('\n[6] autoSendToChat: повторный вызов не даёт второго клика');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: true });
  const el = env.window.document.getElementById('ed');
  const snd = env.window.document.getElementById('snd');
  let clicks = 0;
  // Настоящий чат очищает поле после отправки — именно это и означает успех.
  snd.addEventListener('click', () => { clicks++; el.innerHTML = '<p><br></p>'; });
  env.AX.insertIntoChat('\n```text\n[LOCAL EXEC RESULT] seq=4 status=done runner=shell exit=0\n$ x\n```\n');
  let first = 0, second = 0;
  env.AX.autoSendToChat(el, () => { first++; });
  env.AX.autoSendToChat(el, () => { second++; });
  await sleep(1500);
  check('клик по Send ровно один', clicks === 1, clicks);
  check('первый onSent отработал', first === 1, first);
  check('второй вызов сразу завершился (не ждёт)', second === 1, second);
}

console.log('\n[6b] autoSendToChat: без очистки поля успех НЕ объявляется');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: true });
  const el = env.window.document.getElementById('ed');
  const snd = env.window.document.getElementById('snd');
  let clicks = 0;
  snd.addEventListener('click', () => { clicks++; });   // клик есть, сообщение не ушло
  el.innerHTML = '<p>текст результата</p>';
  let onSent = 0;
  env.AX.autoSendToChat(el, () => { onSent++; });
  await sleep(1800);
  check('клик был', clicks >= 1, clicks);
  check('успех не объявлен — текст не ушёл', onSent === 0, onSent);
}

console.log('\n[7] autoSendToChat: «сайт съел клик» не считается успехом');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: true });
  const el = env.window.document.getElementById('ed');
  const snd = env.window.document.getElementById('snd');
  snd.addEventListener('click', () => { /* клик есть, сообщение не ушло */ });
  el.innerHTML = '<p>результат</p>';
  let onSent = 0;
  const t0 = Date.now();
  env.AX.autoSendToChat(el, () => { onSent++; });
  await sleep(700);
  check('onSent ещё не вызван — поле не очистилось', onSent === 0, onSent);
  // Текст в поле не тронут: значит, отправки не было.
  check('текст остался в поле', /результат/.test(el.textContent), el.textContent);
  check('успех не объявлен преждевременно', (Date.now() - t0) >= 600 && onSent === 0, onSent);
}

console.log('\n[8] autoSendToChat: успех определяется по очистке поля');
{
  const env = makeDom(COMPOSER_HTML);
  settings(env, { autoInsert: true, autoSend: true });
  const el = env.window.document.getElementById('ed');
  const snd = env.window.document.getElementById('snd');
  snd.addEventListener('click', () => {
    // Настоящий мессенджер очищает поле после отправки.
    el.innerHTML = '<p><br></p>';
  });
  el.innerHTML = '<p>результат выполнен</p>';
  let onSent = 0;
  env.AX.autoSendToChat(el, () => { onSent++; });
  await sleep(900);
  check('onSent вызван после реальной отправки', onSent === 1, onSent);
  check('поле очищено — сообщение ушло', !/результат выполнен/.test(el.textContent), el.textContent);
}

console.log('\n[9] autoSendToChat: Enter как запасной путь, если кнопки нет');
{
  const html =
    '<div data-rect="0,0,900,300">m</div>' +
    '<form><div id="ed" contenteditable="true" data-rect="100,600,800,60"></div></form>';
  const env = makeDom(html);
  settings(env, { autoInsert: true, autoSend: true });
  const el = env.window.document.getElementById('ed');
  let enters = 0;
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { enters++; el.innerHTML = '<p><br></p>'; }
  });
  el.innerHTML = '<p>готово</p>';
  let onSent = 0;
  env.AX.autoSendToChat(el, () => { onSent++; });
  await sleep(5200);
  check('Enter отправлен, когда кнопки нет', enters === 1, enters);
  check('успех объявлен по факту очистки поля', onSent === 1, onSent);
}

console.log('\n[10] Настройки: автоотправка без автовставки не «воскрешает» галочку');
{
  const optionsSrc = fs.readFileSync(path.join(EXT_DIR, 'options.js'), 'utf8');
  const popupSrc = fs.readFileSync(path.join(EXT_DIR, 'popup.js'), 'utf8');
  check('options.js: несогласованная пара разрешается в false',
    /if \(autoSend && !autoInsert\) \{ autoSend = false;/.test(optionsSrc),
    'ожидалась честная нормализация вместо тихого включения');
  check('popup.js: то же правило', /if \(autoSend && !autoInsert\) \{ autoSend = false;/.test(popupSrc));
  check('options.js больше не включает autoInsert молча',
    !/if \(autoSend && !autoInsert\) \{ autoInsert = true;/.test(optionsSrc));
  check('popup.js больше не включает autoInsert молча',
    !/if \(autoSend && !autoInsert\) \{ autoInsert = true;/.test(popupSrc));
}

console.log('\n[11] Панель не отправляет дубль результата');
{
  const panelSrc = fs.readFileSync(path.join(EXT_DIR, 'ax-panel.js'), 'utf8');
  check('панель проверяет __axInsertDuplicate', /__axInsertDuplicate/.test(panelSrc));
  check('при дубле автоотправка не вызывается',
    /__axInsertDuplicate\) \{/.test(panelSrc));
  check('маркер убирается, если результат не вставляли', /stripExecMarkers/.test(panelSrc));
}

console.log('\n' + '='.repeat(54));
console.log('Итог: ' + passed + ' ok, ' + failed + ' fail');
if (failed) {
  console.log('\nПровалы:');
  for (const f of failures) console.log('  - ' + f);
}
for (const env of createdEnvs) { try { env.window.close(); } catch (e) { /* ignore */ } }
process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Тесты упали с ошибкой:', e); process.exit(1); });
