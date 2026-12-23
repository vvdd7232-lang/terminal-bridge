/* Тесты чат-интерфейса приложения (server/app.html) в jsdom:
 * зеркальные бабблы из веб-чата, карточки выполнений, ручной терминал, фильтр сессий.
 * Запуск: npm test (или: node app-chat.test.js)
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.html'), 'utf8');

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

const calls = [];
const sendBodies = [];
const sseInstances = [];
const HIST = [
  { id: 1, ts: 1700000000, kind: 'mirror_message', job_id: null, site: 'chat.deepseek.com', runner: '', code: 'Проверь статус', status: '', message: '',
    extra: { mirror_id: 'deepseek:user:aaa:0', role: 'user', text: 'Проверь статус', streaming: false } },
  { id: 2, ts: 1700000001, kind: 'mirror_message', job_id: null, site: 'chat.deepseek.com', runner: '', code: 'Частично…', status: '', message: '',
    extra: { mirror_id: 'deepseek:assistant:bbb:0', role: 'assistant', text: 'Частично…', streaming: true } },
  { id: 3, ts: 1700000002, kind: 'mirror_message', job_id: null, site: 'chat.deepseek.com', runner: '', code: 'Готово: ветка main', status: '', message: '',
    extra: { mirror_id: 'deepseek:assistant:bbb:0', role: 'assistant', text: 'Готово: ветка main', streaming: false } },
  { id: 4, ts: 1700000003, kind: 'execution_result', job_id: null, site: 'chat.deepseek.com', runner: '', code: 'git status', status: '', message: 'выполнено в веб-чате · exit=0',
    extra: { site: 'chat.deepseek.com', runner: 'shell', code: 'git status', exit_code: 0, duration_ms: 42, cwd: '/tmp', ok: true, executed: true, stdout: 'On branch main\n', stderr: '' } },
];

function fakeFetch(url, opts) {
  const p = String(url);
  calls.push(p);
  const mk = (obj) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(obj) });
  if (p.includes('/ping')) return mk({ ok: true, version: '2.13.0', platform: 'Linux', cwd: '/tmp/proj' });
  if (p.includes('/mcp/servers')) return mk({ ok: true, enabled: false, servers: [], tools: 0 });
  if (p.includes('/app/state')) return mk({ ok: true, state: { mode: 'confirm', max_steps: 10, steps: 0, active: 0, counters: { done: 0 }, waiting: null, executing: null, paused: false } });
  if (p.includes('/app/history')) return mk({ ok: true, events: HIST });
  if (p.includes('/app/send')) {
    try { sendBodies.push(JSON.parse(opts.body)); } catch (e) { /* ignore */ }
    return mk({ ok: true, result: { id: 'out-1', text: 'x', site: 'deepseek', status: 'queued' } });
  }
  if (p.includes('/app/block')) return mk({ ok: true, job: { id: 'job-101', site: 'app-terminal', runner: 'shell', code: 'ls -la', danger: null, sniffed: false } });
  if (p.includes('/app/jobs/job-101')) return mk({ ok: true, job: { id: 'job-101', status: 'done', result: { stdout: 'file.txt\n', stderr: '', exit_code: 0 } } });
  if (p.includes('/app/approve')) return mk({ ok: true });
  return mk({ ok: true });
}
class FakeEventSource {
  constructor(url) { this.url = url; this.listeners = {}; sseInstances.push(this); }
  addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); }
  emit(kind, obj) { (this.listeners[kind] || []).forEach((fn) => fn({ data: JSON.stringify(obj) })); }
}

const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:8765/app',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  beforeParse(window) { window.fetch = fakeFetch; window.EventSource = FakeEventSource; window.confirm = () => true; },
});
const w = dom.window, d = w.document;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await sleep(400);
  console.log('\napp-chat: зеркало из веб-чата');
  const bubbles = d.querySelectorAll('[data-mirror-id]');
  check('зеркальных бабблов два (user+assistant, апдейт не плодит дубль)', bubbles.length, 2);
  const assistant = d.querySelector('[data-mirror-id="deepseek:assistant:bbb:0"]');
  checkTrue('ассистент-баббл с финальным текстом стрима', assistant && assistant.textContent.includes('Готово: ветка main'));
  checkTrue('подпись сайта у ассистента', assistant && assistant.textContent.includes('DeepSeek'));
  check('стримингового хвоста после финала нет', assistant && assistant.querySelector('.stream-cursor'), null);
  const user = d.querySelector('[data-mirror-id="deepseek:user:aaa:0"]');
  checkTrue('user-баббл из DeepSeek справа', user && user.classList.contains('user-msg') && user.textContent === 'Проверь статус');

  console.log('\napp-chat: выполнение из веб-чата');
  checkTrue('карточка выполнения с командой', d.body.textContent.includes('git status'));
  checkTrue('результат выполнения с выводом', d.body.textContent.includes('On branch main'));
  checkTrue('exit=0 в результатах', d.body.textContent.includes('exit=0'));

  console.log('\napp-chat: исходящее сообщение в веб-чат');
  checkTrue('по умолчанию режим чата: поле ввода видно', !d.getElementById('chatInput').classList.contains('hidden'));
  checkTrue('по умолчанию режим чата: терминальное поле скрыто', d.getElementById('manualInput').classList.contains('hidden'));
  d.getElementById('chatInput').value = 'Проверь ветку и скажи статус';
  d.getElementById('manualForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(150);
  check('POST /app/send ходил (тело: текст+сайт)',
    sendBodies.length === 1 && (sendBodies[0].text + '|' + sendBodies[0].site),
    'Проверь ветку и скажи статус|deepseek');
  const outBubble = d.querySelector('[data-out-id="out-1"]');
  checkTrue('исходящий баббл с текстом', outBubble && outBubble.textContent.includes('Проверь ветку и скажи статус'));
  checkTrue('исходящий баббл подписан сайтом', outBubble && outBubble.textContent.includes('DeepSeek'));
  checkTrue('статус «в очереди»', outBubble && outBubble.querySelector('.out-pill') && outBubble.querySelector('.out-pill').textContent.includes('в очереди'));
  const es = sseInstances[0];
  checkTrue('SSE-подписка создана', !!es);
  if (es) {
    es.emit('outgoing_message', { id: 501, kind: 'outgoing_message', site: 'deepseek', code: 'Проверь ветку и скажи статус', extra: { out_id: 'out-1', text: 'Проверь ветку и скажи статус', site: 'deepseek', status: 'claimed' } });
    await sleep(30);
    check('SSE outgoing_message не плодит дубль баббла', d.querySelectorAll('[data-out-id="out-1"]').length, 1);
    es.emit('outgoing_status', { id: 502, kind: 'outgoing_status', site: 'deepseek', extra: { out_id: 'out-1', status: 'sent', site: 'deepseek', error: '' } });
    await sleep(30);
    checkTrue('статус стал «отправлено»', outBubble && outBubble.querySelector('.out-pill').textContent.includes('отправлено'));
  }

  console.log('\napp-chat: ручная команда из композера');
  d.getElementById('modeTermBtn').click();
  checkTrue('режим терминала: терминальное поле видно', !d.getElementById('manualInput').classList.contains('hidden'));
  d.getElementById('manualInput').value = 'ls -la';
  d.getElementById('manualForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(1700);
  checkTrue('терминал-карточка после ручной команды', d.querySelectorAll('.terminalcard').length === 1);
  checkTrue('вывод команды в терминале', d.body.textContent.includes('file.txt'));
  checkTrue('POST /app/block ходил', calls.some((c) => c.includes('/app/block')));

  console.log('\napp-chat: фильтр сессий');
  d.querySelector('[data-filter="deepseek"]').click();
  await sleep(30);
  checkTrue('зеркало DeepSeek видно в фильтре deepseek', assistant && !assistant.classList.contains('hidden'));
  const termGroup = d.querySelector('[data-site="app-terminal"]');
  checkTrue('терминальная группа скрыта фильтром deepseek', termGroup && termGroup.classList.contains('hidden'));
  d.querySelector('[data-filter="all"]').click();
  await sleep(30);
  checkTrue('сброс фильтра показывает всё', termGroup && !termGroup.classList.contains('hidden'));

  console.log('\napp-chat: режимы автопилота');
  checkTrue('режим confirm: бейдж в шапке', d.getElementById('modeBadge').textContent.includes('Авто'));
  checkTrue('режим confirm: активна кнопка Авто', d.querySelector('#modeSeg [data-mode=\"confirm\"]').classList.contains('active'));
  checkTrue('описание режима объясняет hard', d.getElementById('modeDesc').textContent.includes('Опасные (hard)'));
  w.confirm = () => false;
  d.querySelector('#modeSeg [data-mode=\"full\"]').click();
  await sleep(60);
  check('отказ от диалога «Полный» не меняет режим', d.getElementById('modeSelect').value, 'confirm');
  w.confirm = () => true;
  d.querySelector('#modeSeg [data-mode=\"full\"]').click();
  await sleep(60);
  checkTrue('клик «Полный» переключает select', d.getElementById('modeSelect').value === 'full');
  checkTrue('бейдж обновлён на полный режим', d.getElementById('modeBadge').textContent.includes('без ограничений'));
  checkTrue('полный режим: предупреждение о рисках', d.getElementById('modeDesc').textContent.includes('без вопросов'));
  checkTrue('полный режим: системная плашка о включении', d.body.textContent.includes('без ограничений'));
  checkTrue('полный режим: лимит шагов отключён', d.getElementById('maxStepsInput').disabled === true);
  d.dispatchEvent(new w.KeyboardEvent('keydown', { code: 'Digit1', altKey: true, bubbles: true }));
  await sleep(40);
  checkTrue('Alt+1 переключает на ручной', d.getElementById('modeSelect').value === 'manual');
  d.getElementById('modeBadge').click();
  await sleep(40);
  checkTrue('клик по бейджу идёт по кругу: ручной → авто', d.getElementById('modeSelect').value === 'confirm');

  check('в простое ни один шаг статусной шкалы не «выполнен»', d.querySelectorAll('#statebar li.done').length, 0);

  console.log('\nИТОГО: ' + passed + ' ok, ' + failed + ' fail');
  w.close();
  if (failed) { console.log('Провалены: ' + fails.join('; ')); process.exit(1); }
})().catch((e) => { console.error('app-chat ERROR', e); process.exit(1); });
