/* Тесты реестра адаптеров сайтов (ax-sites.js) и хэша блока (blockHash).
 * Запуск: npm test  (или: node sites.test.js)
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const sites = require(path.join(__dirname, '..', 'extension', 'ax-sites.js'));
const detector = require(path.join(__dirname, '..', 'extension', 'ax-detector.js'));
const { JSDOM } = require('jsdom');

let passed = 0, failed = 0;
const fails = [];

function check(name, actual, expected) {
  try {
    assert.strictEqual(actual, expected);
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    fails.push(name);
    console.log('  ✗ ' + name + ' — получено ' + JSON.stringify(actual) + ', ожидалось ' + JSON.stringify(expected));
  }
}
function checkTrue(name, actual) { check(name, !!actual, true); }

console.log('\nax-sites: adapterForHost');
check('deepseek exact', sites.adapterForHost('chat.deepseek.com').id, 'deepseek');
check('deepseek subdomain', sites.adapterForHost('free.chat.deepseek.com').id, 'deepseek');
check('chatgpt www normalized', sites.adapterForHost('www.chatgpt.com').id, 'chatgpt');
check('chatgpt legacy host', sites.adapterForHost('chat.openai.com').id, 'chatgpt');
check('claude', sites.adapterForHost('claude.ai').id, 'claude');
check('arena subdomain', sites.adapterForHost('www.arena.ai').id, 'arena');
check('gigachat', sites.adapterForHost('giga.chat').id, 'gigachat');
check('unknown -> generic', sites.adapterForHost('example.com').id, 'generic');
check('empty -> generic', sites.adapterForHost('').id, 'generic');
check('uppercase host', sites.adapterForHost('CHAT.DEEPSEEK.COM').id, 'deepseek');
checkTrue('chatgpt selectors start with stop-button testid (known exact)',
  sites.stopSelectorsFor('chatgpt.com')[0] === 'button[data-testid="stop-button"]');
checkTrue('generic selectors appended to site selectors',
  sites.stopSelectorsFor('chatgpt.com').includes('button[data-testid*="stop" i]'));
checkTrue('deepseek selectors include Chinese stop label candidates',
  sites.stopSelectorsFor('chat.deepseek.com').some((s) => s.includes('停止')));

console.log('\nax-sites: findStopButton (jsdom)');
function docWith(html) {
  return new JSDOM('<!DOCTYPE html><body>' + html + '</body>', { url: 'https://chatgpt.com/' }).window.document;
}
{
  const doc = docWith('<button data-testid="stop-button">Stop</button>');
  const btn = sites.findStopButton(doc, 'chatgpt.com', null);
  checkTrue('chatgpt stop-button found', btn && btn.textContent === 'Stop');
}
{
  const doc = docWith('<button aria-label="停止生成">■</button>');
  const btn = sites.findStopButton(doc, 'chat.deepseek.com', null);
  checkTrue('deepseek stop (aria-label) found', !!btn);
}
{
  const doc = docWith('<button data-testid="stop-button" data-vis="0">A</button><button data-testid="stop-button" data-vis="1">B</button>');
  const btn = sites.findStopButton(doc, 'chatgpt.com', (el) => el.dataset.vis === '1');
  check('visibility filter skips hidden', btn && btn.textContent, 'B');
}
{
  const doc = docWith('<p>ничего</p>');
  check('no stop button -> null', sites.findStopButton(doc, 'chatgpt.com', null), null);
}

console.log('\nax-detector: blockHash');
check('stable on trailing newline', detector.blockHash('git status\n', 'shell'), detector.blockHash('git status', 'shell'));
check('stable on NBSP normalization',
  detector.blockHash('git\u00a0status', 'shell'), detector.blockHash('git status', 'shell'));
checkTrue('internal spaces matter', detector.blockHash('echo "a  b"', 'shell') !== detector.blockHash('echo "a b"', 'shell'));
checkTrue('runner matters', detector.blockHash('x', 'shell') !== detector.blockHash('x', 'python'));
checkTrue('format is 8 hex', /^[0-9a-f]{8}$/.test(detector.blockHash('ls -la', 'shell')));

console.log('\nax-sites: extractMessages (зеркало в приложение)');
function msgsFrom(html, host) {
  const dom = new JSDOM('<!DOCTYPE html><body><main>' + html + '</main></body>', { url: 'https://' + host + '/' });
  return sites.extractMessages(dom.window.document, host);
}
{
  const msgs = msgsFrom(
    '<div data-message-author-role="user">Привет</div>' +
    '<div data-message-author-role="assistant"><div class="markdown">Ответ ИИ</div></div>',
    'chatgpt.com');
  check('chatgpt: 2 сообщения по role-атрибуту', msgs.length, 2);
  check('chatgpt: роли user/assistant', msgs.map((m) => m.role).join(','), 'user,assistant');
  check('chatgpt: тексты', msgs.map((m) => m.text).join('|'), 'Привет|Ответ ИИ');
}
{
  const a = msgsFrom('<main><div class="ds-markdown">Готово, вот результат</div></main>', 'chat.deepseek.com');
  check('deepseek: markdown = assistant', a.length === 1 && a[0].role, 'assistant');
  // Стриминг: тот же префикс текста — тот же mirror_id, текст длиннее
  const b = msgsFrom('<main><div class="ds-markdown">Готово, вот результат полностью</div></main>', 'chat.deepseek.com');
  check('deepseek: mirror_id стабилен при стриминге', b[0] && b[0].mirror_id, a[0] && a[0].mirror_id);
}
{
  const msgs = msgsFrom(
    '<div class="ax-panel-host"><div class="markdown">кнопка расширения</div></div>' +
    '<div class="markdown">настоящий ответ</div>',
    'chatgpt.com');
  check('свой UI расширения не зеркалится', msgs.length, 1);
  check('остался настоящий ответ', msgs[0] && msgs[0].text, 'настоящий ответ');
}
{
  // Arena: новые ходы находятся первыми в ol.flex-col-reverse; .prose есть
  // и у user, и у assistant, а роль задаётся justify-end на контейнере хода.
  const msgs = msgsFrom(
    '<ol class="flex flex-col-reverse">' +
      '<div class="mx-auto max-w-[800px]"><div class="prose">Ответ ИИ<pre><code>ver &amp; cd</code></pre>' +
        '<button aria-label="Copy response">Copy</button>' +
        '<div class="ax-exec-panel">EXECUTE Выполнить</div></div></div>' +
      '<div class="mx-auto max-w-[800px] justify-end"><div class="prose">мой вопрос</div></div>' +
    '</ol>',
    'arena.ai');
  check('Arena: зеркалятся user и assistant из .prose', msgs.map((m) => m.role).join(','), 'user,assistant');
  check('Arena: выдача развёрнута в хронологический порядок', msgs.map((m) => m.text).join('|'), 'мой вопрос|Ответ ИИver & cd');
  check('Arena: панель расширения не попадает в зеркало', msgs[1] && msgs[1].text.includes('EXECUTE'), false);
  check('Arena: кнопки внутри prose не попадают в зеркало', msgs[1] && msgs[1].text.includes('Copy'), false);
  check('Arena: adapter знает reverse-порядок', sites.adapterForHost('arena.ai').messageOrder, 'reverse');
  // При добавлении нового хода первым в DOM старые порядковые mirror_id не меняются.
  const next = msgsFrom(
    '<ol class="flex flex-col-reverse">' +
      '<div class="mx-auto"><div class="prose">Новый ответ</div></div>' +
      '<div class="mx-auto max-w-[800px]"><div class="prose">Ответ ИИ<pre><code>ver &amp; cd</code></pre></div></div>' +
      '<div class="mx-auto max-w-[800px] justify-end"><div class="prose">мой вопрос</div></div>' +
    '</ol>',
    'arena.ai');
  check('Arena: старый user mirror_id стабилен при prepend', next[0] && next[0].mirror_id, msgs[0] && msgs[0].mirror_id);
  check('Arena: старый assistant mirror_id стабилен при prepend', next[1] && next[1].mirror_id, msgs[1] && msgs[1].mirror_id);
}
{
  const msgs = msgsFrom(
    '<ol class="flex x-flex-col-reverse">' +
      '<div role="region" aria-roledescription="carousel">' +
        '<div aria-roledescription="slide"><div class="prose">Ответ из сравнения</div></div>' +
      '</div>' +
    '</ol>',
    'arena.ai');
  check('Arena: carousel без mx-auto тоже зеркалится', msgs.length, 1);
  check('Arena: carousel считается ответом ассистента', msgs[0] && msgs[0].role, 'assistant');
}
{
  const msgs = msgsFrom('<div class="markdown">да</div><div class="markdown">да</div>', 'gemini.google.com');
  check('одинаковые начала: разные mirror_id', msgs.length === 2 && msgs[0].mirror_id !== msgs[1].mirror_id, true);
}

console.log('\nax-sites: исходящие (наш чат -> поле ввода веб-чата)');
function docFrom(html, host) {
  const dom = new JSDOM('<!DOCTYPE html><body>' + html + '</body>', { url: 'https://' + host + '/' });
  return dom.window.document;
}
check('deepseek: adapter carries composer selectors',
  sites.adapterForHost('chat.deepseek.com').composerSelectors.length > 0, true);
{
  const doc = docFrom('<textarea placeholder="给 DeepSeek 发送消息"></textarea>', 'chat.deepseek.com');
  const el = sites.findComposer(doc, 'chat.deepseek.com', null);
  checkTrue('deepseek: composer = textarea по placeholder', el && el.tagName === 'TEXTAREA');
  checkTrue('deepseek: вставка текста работает', sites.insertTextIntoComposer(doc, el, 'Привет из приложения'));
  check('deepseek: значение в поле', el.value, 'Привет из приложения');
}
{
  const doc = docFrom('<div id="prompt-textarea" contenteditable="true" role="textbox"></div>' +
    '<button data-testid="send-button">↑</button>', 'chatgpt.com');
  const el = sites.findComposer(doc, 'chatgpt.com', null);
  checkTrue('chatgpt: composer = #prompt-textarea', el && el.id === 'prompt-textarea');
  const btn = sites.findSendButton(doc, 'chatgpt.com', null);
  checkTrue('chatgpt: send = send-button', btn && btn.getAttribute('data-testid') === 'send-button');
}
{
  // generic: последнее по документу видимое поле; свой UI исключается
  const doc = docFrom('<div class="ax-panel-host"><textarea>своё</textarea></div>' +
    '<textarea placeholder="Message…"></textarea><textarea></textarea>', 'example.com');
  const el = sites.findComposer(doc, 'example.com', null);
  checkTrue('generic: берётся последнее поле, не панель расширения',
    el && el === doc.querySelectorAll('textarea')[2]);
}
{
  const doc = docFrom('<textarea></textarea>', 'chat.deepseek.com');
  const el = sites.findComposer(doc, 'chat.deepseek.com', (n) => n.tagName !== 'TEXTAREA');
  check('visibility filter: скрытое поле не выбирается', el, null);
}

console.log('\nинтеграция: ax-core спрашивает адаптер');
const coreJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ax-core.js'), 'utf8');
checkTrue('ax-core isGenerationActive uses AXSites.findStopButton', /AXSites[\s\S]{0,200}findStopButton/.test(coreJs));
const contentJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
checkTrue('content.js marks panels with blockHash fingerprint (data-ax-hash)',
  /blockHash/.test(contentJs) && /dataset\.axHash/.test(contentJs));
checkTrue('content.js mirrors an already-open page without waiting 2 seconds',
  /setTimeout\(\(\) => \{ try \{ mirrorScan\(\);/.test(contentJs));
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
const scriptList = manifest.content_scripts[0].js;
checkTrue('manifest loads ax-sites.js before ax-core.js',
  scriptList.indexOf('ax-sites.js') > scriptList.indexOf('ax-detector.js') &&
  scriptList.indexOf('ax-sites.js') < scriptList.indexOf('ax-core.js'));

console.log('\nИТОГО: ' + passed + ' ok, ' + failed + ' fail');
if (failed) {
  console.log('Провалены: ' + fails.join('; '));
  process.exit(1);
}
