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

console.log('\nинтеграция: ax-core спрашивает адаптер');
const coreJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ax-core.js'), 'utf8');
checkTrue('ax-core isGenerationActive uses AXSites.findStopButton', /AXSites[\s\S]{0,200}findStopButton/.test(coreJs));
const contentJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
checkTrue('content.js marks panels with blockHash fingerprint (data-ax-hash)',
  /blockHash/.test(contentJs) && /dataset\.axHash/.test(contentJs));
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
