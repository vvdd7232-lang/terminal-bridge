#!/usr/bin/env python3
"""Тесты server.py: whitelist, smart_decode, _clip, normalize_whitespace, view.
Запуск из корня проекта:
    python tests/test_server.py
или
    python -m unittest tests.test_server
"""
import json
import os
import sys
import unittest

# Импортируем server.py как модуль (лежит в ../server/)
ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, '..', 'server'))

import server  # noqa: E402
import mcp_client  # noqa: E402


class TestNormalizeWhitespace(unittest.TestCase):
    def test_nbsp_to_space(self):
        self.assertEqual(server.normalize_whitespace('a\u00a0b'), 'a b')

    def test_en_em_space(self):
        self.assertEqual(server.normalize_whitespace('a\u2003b'), 'a b')

    def test_zero_width_removed(self):
        self.assertEqual(server.normalize_whitespace('a\u200bb\ufeffc'), 'abc')

    def test_empty(self):
        self.assertEqual(server.normalize_whitespace(''), '')
        self.assertIsNone(server.normalize_whitespace(None))

    def test_normal_text_unchanged(self):
        self.assertEqual(server.normalize_whitespace('ls -la'), 'ls -la')


class TestSmartDecode(unittest.TestCase):
    def test_utf8_cyrillic(self):
        self.assertEqual(server.smart_decode('привет'.encode('utf-8')), 'привет')

    def test_empty(self):
        self.assertEqual(server.smart_decode(b''), '')
        self.assertEqual(server.smart_decode(None), '')

    def test_str_passthrough(self):
        self.assertEqual(server.smart_decode('уже строка'), 'уже строка')

    def test_cp866_cyrillic(self):
        # Строка в cp866 без валидного UTF-8 — должна распознаться как cp866/cp1251
        raw = 'привет'.encode('cp866')
        out = server.smart_decode(raw)
        self.assertIn('привет', out)

    def test_mixed_buffer(self):
        # cmd (cp866) + node/python (utf-8) в одном буфере
        raw = 'привет'.encode('cp866') + b'\n' + 'мир'.encode('utf-8')
        out = server.smart_decode(raw)
        self.assertIn('привет', out)
        self.assertIn('мир', out)

    def test_readable_score(self):
        # UTF-8 кириллица должна получать больше очков, чем мусор
        s_ok = server._readable_score('привет мир')
        s_bad = server._readable_score('\ufffd\ufffd\ufffd')
        self.assertGreater(s_ok, s_bad)


class TestClip(unittest.TestCase):
    def test_under_limit(self):
        text, trunc = server._clip('hello')
        self.assertEqual(text, 'hello')
        self.assertFalse(trunc)

    def test_over_limit(self):
        server.MAX_OUTPUT = 5
        try:
            text, trunc = server._clip('hello world')
            self.assertTrue(trunc)
            self.assertLessEqual(len(text.encode('utf-8')), 5)
        finally:
            server.MAX_OUTPUT = 1_000_000

    def test_zero_means_unlimited(self):
        server.MAX_OUTPUT = 0
        try:
            big = 'x' * 100000
            text, trunc = server._clip(big)
            self.assertEqual(len(text), 100000)
            self.assertFalse(trunc)
        finally:
            server.MAX_OUTPUT = 1_000_000


class TestWhitelist(unittest.TestCase):
    def setUp(self):
        server.WHITELIST = frozenset({'ls', 'git status', 'python'})

    def tearDown(self):
        server.WHITELIST = None

    def test_exact_match(self):
        ok, _ = server._check_whitelist('ls')
        self.assertTrue(ok)

    def test_prefix_with_args(self):
        ok, _ = server._check_whitelist('ls -la')
        self.assertTrue(ok)

    def test_prefix_with_path(self):
        ok, _ = server._check_whitelist('ls /tmp')
        self.assertTrue(ok)

    def test_not_prefix_lsfoo(self):
        ok, reason = server._check_whitelist('lsfoo')
        self.assertFalse(ok)

    def test_git_status_ok(self):
        ok, _ = server._check_whitelist('git status -s')
        self.assertTrue(ok)

    def test_git_push_blocked(self):
        ok, reason = server._check_whitelist('git push')
        self.assertFalse(ok)

    def test_chain_blocked(self):
        ok, reason = server._check_whitelist('ls && rm -rf /')
        self.assertFalse(ok)
        self.assertIn('metacharacter', reason)

    def test_pipe_blocked(self):
        ok, _ = server._check_whitelist('ls | grep foo')
        self.assertFalse(ok)

    def test_subshell_blocked(self):
        ok, _ = server._check_whitelist('echo $(whoami)')
        self.assertFalse(ok)

    def test_empty_blocked(self):
        ok, _ = server._check_whitelist('')
        self.assertFalse(ok)

    def test_disabled_whitelist_allows_everything(self):
        server.WHITELIST = None
        ok, _ = server._check_whitelist('rm -rf /')
        self.assertTrue(ok)

    # --- регрессия v2.6.1: перевод строки больше не обходит whitelist ---
    def test_newline_after_allowed_prefix_blocked(self):
        ok, reason = server._check_whitelist('cd .\nrm -rf /tmp/x')
        self.assertFalse(ok)
        self.assertIn('metacharacter', reason)

    def test_crlf_after_allowed_prefix_blocked(self):
        ok, _ = server._check_whitelist('ls\r\nrm -rf /')
        self.assertFalse(ok)

    def test_bare_newline_blocked(self):
        ok, _ = server._check_whitelist('ls\nwhoami')
        self.assertFalse(ok)

    def test_plain_multiline_without_allowed_prefix_blocked(self):
        ok, _ = server._check_whitelist('python\nrm -rf /')
        self.assertFalse(ok)


class TestWhitelistCoversView(unittest.TestCase):
    """view читает файлы с диска — в whitelist-режиме он тоже должен быть ограничен."""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.NamedTemporaryFile(suffix='.png', delete=False)
        self.tmp.write(bytes.fromhex(
            '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4'
            '890000000d4944415478da63f8cf00000003000100c9c59b7a0000000049454e'
            '44ae426082'))
        self.tmp.close()

    def tearDown(self):
        server.WHITELIST = None
        try:
            os.unlink(self.tmp.name)
        except OSError:
            pass

    def test_view_allowed_when_whitelist_off(self):
        server.WHITELIST = None
        r = server.execute({'command': 'view ' + self.tmp.name, 'runner': 'shell'})
        self.assertTrue(r.get('ok'))
        self.assertIn('view', r)

    def test_view_blocked_when_whitelist_on(self):
        server.WHITELIST = frozenset({'ls'})
        r = server.execute({'command': 'view ' + self.tmp.name, 'runner': 'shell'})
        self.assertFalse(r.get('ok'))
        self.assertTrue(r.get('blocked'))
        self.assertIn('whitelist', r.get('error', ''))

    def test_view_allowed_when_prefix_whitelisted(self):
        server.WHITELIST = frozenset({'view'})
        r = server.execute({'command': 'view ' + self.tmp.name, 'runner': 'shell'})
        self.assertTrue(r.get('ok'))
        self.assertIn('view', r)


class TestCorsHeaders(unittest.TestCase):
    """CORS не должен отдавать wildcard: только проверенный Origin."""

    def _headers_for(self, origin):
        import http.client
        import threading
        from http.server import ThreadingHTTPServer

        srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        srv.daemon_threads = True
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', srv.server_address[1], timeout=5)
            conn.request('OPTIONS', '/run', headers={'Origin': origin, 'Host': '127.0.0.1'})
            resp = conn.getresponse()
            resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}
        finally:
            srv.shutdown()
            srv.server_close()

    def test_local_origin_is_echoed_not_wildcard(self):
        status, headers = self._headers_for('http://127.0.0.1:3000')
        self.assertEqual(status, 204)
        self.assertEqual(headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000')
        self.assertNotEqual(headers.get('access-control-allow-origin'), '*')

    def test_foreign_origin_forbidden(self):
        status, _ = self._headers_for('https://evil.example')
        self.assertEqual(status, 403)

    def test_extension_origin_allowed(self):
        status, headers = self._headers_for('chrome-extension://abcdefghijklmnop')
        self.assertEqual(status, 204)
        self.assertEqual(headers.get('access-control-allow-origin'),
                         'chrome-extension://abcdefghijklmnop')


class TestMcpEndpoints(unittest.TestCase):
    """Эндпоинты /mcp/*. Важно: MCP выключен по умолчанию и закрыт токеном
    так же, как /run — иначе это была бы новая дыра в безопасности."""

    def setUp(self):
        self._saved = (server.MCP_REGISTRY, server.AUTH_TOKEN)
        server.AUTH_TOKEN = None
        server.MCP_REGISTRY = None
        import http.client
        import threading
        from http.server import ThreadingHTTPServer
        self.http = http.client
        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.srv.daemon_threads = True
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.port = self.srv.server_address[1]
        self._cleanup_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_tmp_http.json')
        with open(self._cleanup_path, 'w', encoding='utf-8') as fh:
            json.dump({'servers': [
                {'name': 'fake', 'command': sys.executable,
                 'args': [os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                       'fake_mcp_server.py'), 'ok'],
                 'enabled': True}]}, fh)
        server.MCP_REGISTRY = mcp_client.Registry(self._cleanup_path)

    def tearDown(self):
        if server.MCP_REGISTRY is not None:
            server.MCP_REGISTRY.shutdown()
        server.MCP_REGISTRY, server.AUTH_TOKEN = self._saved
        self.srv.shutdown()
        self.srv.server_close()
        if os.path.exists(self._cleanup_path):
            os.remove(self._cleanup_path)

    def _req(self, method, path, body=None, token=None):
        headers = {'Host': '127.0.0.1'}
        if token:
            headers['X-Auth-Token'] = token
        payload = None
        if body is not None:
            payload = json.dumps(body)
            headers['Content-Type'] = 'application/json'
        conn = self.http.HTTPConnection('127.0.0.1', self.port, timeout=30)
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, json.loads(raw.decode('utf-8'))

    def test_mcp_disabled_by_default(self):
        server.MCP_REGISTRY = None
        status, data = self._req('POST', '/mcp/tools')
        self.assertEqual(status, 400)
        self.assertFalse(data['ok'])
        self.assertIn('--mcp', data['error'])

    def test_servers_status(self):
        status, data = self._req('GET', '/mcp/servers')
        self.assertEqual(status, 200)
        self.assertTrue(data['enabled'])
        self.assertEqual(data['servers'][0]['name'], 'fake')

    def test_tools_listing(self):
        status, data = self._req('POST', '/mcp/tools')
        self.assertEqual(status, 200)
        self.assertEqual(data['count'], 3)
        self.assertEqual(data['tools'][0]['server'], 'fake')

    def test_call_tool(self):
        status, data = self._req('POST', '/mcp/call',
                                 {'server': 'fake', 'tool': 'create_cube', 'arguments': {'size': 3}})
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])
        self.assertIn('сделано', data['result']['content'][0]['text'])

    def test_call_unknown_server_is_400(self):
        status, data = self._req('POST', '/mcp/call', {'server': 'нет', 'tool': 'x'})
        self.assertEqual(status, 400)
        self.assertIn('не найден', data['error'])

    def test_call_requires_fields(self):
        status, data = self._req('POST', '/mcp/call', {'server': 'fake'})
        self.assertEqual(status, 400)
        self.assertIn('server и tool', data['error'])

    def test_call_rejects_non_object_arguments(self):
        status, data = self._req('POST', '/mcp/call',
                                 {'server': 'fake', 'tool': 'create_cube', 'arguments': 'нет'})
        self.assertEqual(status, 400)
        self.assertIn('объектом', data['error'])

    def test_token_is_required(self):
        # Токен ASCII-ный намеренно: заголовки HTTP кодируются latin-1, и
        # не-ASCII токен упал бы ещё на отправке, не проверив саму защиту.
        server.AUTH_TOKEN = 'secret-token-123'
        for method, path, body in (('POST', '/mcp/tools', {}),
                                   ('POST', '/mcp/call', {'server': 'fake', 'tool': 'create_cube'}),
                                   ('POST', '/mcp/reload', {}),
                                   ('GET', '/mcp/servers', None)):
            status, data = self._req(method, path, body)
            self.assertEqual(status, 401, '%s %s должен требовать токен' % (method, path))
            self.assertFalse(data['ok'])

    def test_wrong_token_rejected(self):
        server.AUTH_TOKEN = 'secret-token-123'
        status, _ = self._req('POST', '/mcp/tools', {}, token='wrong-token')
        self.assertEqual(status, 401)

    def test_correct_token_accepted(self):
        server.AUTH_TOKEN = 'secret-token-123'
        status, data = self._req('POST', '/mcp/tools', {}, token='secret-token-123')
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])

    def test_reload(self):
        status, data = self._req('POST', '/mcp/reload')
        self.assertEqual(status, 200)
        self.assertEqual(data['servers'][0]['name'], 'fake')

    def test_unknown_endpoint_still_404(self):
        status, _ = self._req('POST', '/mcp/nope')
        self.assertEqual(status, 404)


class TestMcpSecurity(unittest.TestCase):
    """Защита MCP-пути: whitelist, таймаут, __proto__, обрезка ответа."""

    def _handler_env(self, registry, whitelist=None, rate_limit=0, max_output=1_000_000):
        """Поднимает реальный HTTP-сервер с нужными настройками."""
        import http.client
        import threading
        from http.server import ThreadingHTTPServer
        saved = (server.MCP_REGISTRY, server.AUTH_TOKEN, server.WHITELIST,
                 server.RATE_LIMIT, server.MAX_OUTPUT)
        server.MCP_REGISTRY = registry
        server.AUTH_TOKEN = None
        server.WHITELIST = whitelist
        server.RATE_LIMIT = rate_limit
        server.MAX_OUTPUT = max_output
        srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        srv.daemon_threads = True
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        def restore():
            (server.MCP_REGISTRY, server.AUTH_TOKEN, server.WHITELIST,
             server.RATE_LIMIT, server.MAX_OUTPUT) = saved
            srv.shutdown()
            srv.server_close()

        return http.client, srv.server_address[1], restore

    def setUp(self):
        self.cfg = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_tmp_sec.json')
        with open(self.cfg, 'w', encoding='utf-8') as fh:
            json.dump({'servers': [{'name': 'fake', 'command': sys.executable,
                                    'args': [os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                          'fake_mcp_server.py'), 'ok'],
                                    'enabled': True}]}, fh)
        self.reg = mcp_client.Registry(self.cfg)
        self.addCleanup(self.reg.shutdown)
        self.addCleanup(lambda: os.path.exists(self.cfg) and os.remove(self.cfg))

    def _post(self, path, payload):
        http_client, port, _ = getattr(self, '_srv')
        conn = http_client.HTTPConnection('127.0.0.1', port, timeout=30)
        conn.request('POST', path, body=json.dumps(payload),
                     headers={'Content-Type': 'application/json'})
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, json.loads(raw.decode('utf-8'))

    def _start(self, **kw):
        self._srv = self._handler_env(self.reg, **kw)
        self.addCleanup(self._srv[2])

    # --- whitelist ---
    def test_whitelist_blocks_mcp_call(self):
        self._start(whitelist=frozenset({'ls'}))
        status, data = self._post('/mcp/call', {'server': 'fake', 'tool': 'create_cube'})
        self.assertEqual(status, 403)
        self.assertIn('whitelist', data['error'])

    def test_whitelist_blocks_mcp_tools(self):
        # Даже список инструментов не отдаём: он поднимает процессы MCP-серверов.
        self._start(whitelist=frozenset({'ls'}))
        status, data = self._post('/mcp/tools', {})
        self.assertEqual(status, 403)

    def test_without_whitelist_mcp_works(self):
        self._start(whitelist=None)
        status, data = self._post('/mcp/call',
                                 {'server': 'fake', 'tool': 'create_cube', 'arguments': {}})
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])

    # --- таймаут ---
    def test_timeout_is_capped(self):
        """payload с timeout=999999 не должен держать процесс MCP-сервера часами."""
        self._start()
        captured = {}
        orig = self.reg.call

        def spy(server, name, args=None, timeout=None):
            captured['timeout'] = timeout
            return orig(server, name, args, 5)
        self.reg.call = spy
        self._post('/mcp/call', {'server': 'fake', 'tool': 'create_cube', 'timeout': 999999})
        self.assertLessEqual(captured.get('timeout') or 0, 600)

    def test_timeout_zero_becomes_sane(self):
        self._start()
        captured = {}
        orig = self.reg.call

        def spy(server, name, args=None, timeout=None):
            captured['timeout'] = timeout
            return orig(server, name, args, 5)
        self.reg.call = spy
        self._post('/mcp/call', {'server': 'fake', 'tool': 'create_cube', 'timeout': 0.001})
        self.assertGreaterEqual(captured.get('timeout') or 0, 1)

    # --- прототипное загрязнение ---
    def test_proto_keys_rejected(self):
        self._start()
        for bad in ('__proto__', 'constructor', 'prototype'):
            status, data = self._post('/mcp/call',
                                      {'server': 'fake', 'tool': 'create_cube',
                                       'arguments': {bad: {'x': 1}}})
            self.assertEqual(status, 400, bad)
            self.assertIn(bad, data['error'])

    # --- обрезка ответа ---
    def test_big_response_is_clipped(self):
        self._start(max_output=100)
        status, data = self._post('/mcp/call',
                                 {'server': 'fake', 'tool': 'create_cube',
                                  'arguments': {'big': 'A' * 5000}})
        self.assertEqual(status, 200)
        text = data['result']['content'][0]['text']
        self.assertLess(len(text), 300)
        self.assertIn('обрезано', text)

    def test_mcp_clip_limit_counts_utf8_bytes(self):
        self._start(max_output=100)
        status, data = self._post('/mcp/call',
                                 {'server': 'fake', 'tool': 'create_cube',
                                  'arguments': {'big': 'я' * 5000}})
        self.assertEqual(status, 200)
        text = data['result']['content'][0]['text']
        self.assertLessEqual(len(text.encode('utf-8')), 100)
        self.assertTrue(data['truncated'])

    def test_clip_limit_follows_max_output_flag(self):
        self.assertEqual(server._mcp_clip_limit(), server.MAX_OUTPUT)

    # --- отчёт для ИИ ---
    def test_report_lists_tools_with_examples(self):
        self._start()
        status, data = self._post('/mcp/report', {})
        self.assertEqual(status, 200)
        text = data['text']
        self.assertEqual(data['count'], 3)
        # Точное имя инструмента — ради этого отчёт и нужен.
        self.assertIn('create_cube', text)
        self.assertIn('execute-mcp', text)
        self.assertIn('"server": "fake"', text)
        self.assertIn('size', text)          # аргумент из inputSchema
        self.assertIn('обязательный', text)

    def test_report_saves_to_desktop(self):
        self._start()
        target = os.path.join(server._desktop_dir(), 'mcp-tools.md')
        existed = os.path.exists(target)
        status, data = self._post('/mcp/report', {'save': True})
        self.assertEqual(status, 200)
        self.assertTrue(data['saved_to'], data)
        self.assertTrue(os.path.exists(data['saved_to']))
        with open(data['saved_to'], encoding='utf-8') as fh:
            self.assertIn('create_cube', fh.read())
        if not existed:
            os.remove(target)

    def test_desktop_dir_is_a_directory(self):
        self.assertTrue(os.path.isdir(server._desktop_dir()))

    def test_report_marks_disabled_servers(self):
        self.reg.clients['fake'].enabled = False
        self._start()
        status, data = self._post('/mcp/report', {})
        self.assertEqual(status, 200)
        self.assertIn('выключен', data['text'])


class TestMcpStartupPrompt(unittest.TestCase):
    """Интерактивный выбор MCP при запуске сервера.

    Главное, что тут проверяется: сервер часто стартует из ярлыка или автозагрузки,
    где stdin — не терминал. Там вопрос обязан молча пропускаться, иначе сервер
    зависнет навсегда на input().
    """

    SHIPPED = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'server', 'mcp_servers.json')

    def _call(self, answers, tty=True, cfg=None):
        """Вызывает _prompt_mcp с подменённым stdin. answers — что «введёт» юзер."""
        import builtins

        saved_stdin = server.sys.stdin
        asked = []

        class FakeStdin:
            def __init__(self, is_tty):
                self._tty = is_tty

            def isatty(self):
                return self._tty

            def readline(self):
                return ''

        try:
            server.sys.stdin = FakeStdin(tty)
            real_input = builtins.input

            def fake_input(prompt=''):
                asked.append(prompt)
                if not answers:
                    raise EOFError
                return answers.pop(0)

            builtins.input = fake_input
            return server._prompt_mcp(cfg or self.SHIPPED), asked
        finally:
            server.sys.stdin = saved_stdin
            builtins.input = real_input

    def test_no_tty_skips_question_entirely(self):
        result, asked = self._call(['y'], tty=False)
        self.assertFalse(result, 'без терминала MCP обязан остаться выключенным')
        self.assertEqual(asked, [], 'вопрос не должен задаваться без терминала')

    def test_yes_enables(self):
        result, asked = self._call(['y'])
        self.assertTrue(result)
        self.assertTrue(asked and 'MCP' in asked[0])

    def test_russian_yes_is_understood(self):
        self.assertTrue(self._call(['да'])[0])

    def test_no_disables(self):
        self.assertFalse(self._call(['n'])[0])

    def test_empty_answer_defaults_to_no(self):
        # Ответ по умолчанию — «нет»: экспериментальное не должно включаться
        # случайно, если пользователь просто нажал Enter.
        self.assertFalse(self._call([''])[0])

    def test_garbage_disables(self):
        self.assertFalse(self._call(['возможно'])[0])

    def test_eof_disables(self):
        self.assertFalse(self._call([])[0], 'Ctrl+D в терминале — это отказ, а не включение')

    def test_prompt_does_not_modify_config(self):
        """Выбор влияет только на текущий запуск: конфиг пользователя не трогаем."""
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_tmp_prompt.json')
        with open(path, 'w', encoding='utf-8') as fh:
            json.dump({'servers': [{'name': 'a', 'command': 'x', 'enabled': False}]}, fh)
        before = open(path, encoding='utf-8').read()
        try:
            self._call(['y'], cfg=path)
            self.assertEqual(open(path, encoding='utf-8').read(), before)
        finally:
            os.remove(path)

    def test_empty_config_reports_nothing_to_enable(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_tmp_empty.json')
        with open(path, 'w', encoding='utf-8') as fh:
            json.dump({'servers': []}, fh)
        try:
            result, asked = self._call(['y'], cfg=path)
            self.assertFalse(result)
            self.assertEqual(asked, [], 'пустой конфиг — вопрос бессмыслен')
        finally:
            os.remove(path)

    def test_broken_config_does_not_crash(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_tmp_broken.json')
        with open(path, 'w', encoding='utf-8') as fh:
            fh.write('не json')
        try:
            self.assertFalse(self._call(['y'], cfg=path)[0])
        finally:
            os.remove(path)

    def test_flag_priority_in_main(self):
        """--mcp / --no-mcp сильнее вопроса, --yes отвечает «да» без терминала."""
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..',
                                'server', 'server.py'), encoding='utf-8').read()
        self.assertIn("add_argument('--mcp'", src)
        self.assertIn("add_argument('--no-mcp'", src)
        self.assertIn("add_argument('--yes'", src)
        # Порядок: явное включение, явный отказ, авто-да, иначе вопрос.
        self.assertRegex(src, r'if args\.mcp:\s*\n\s*want_mcp = True')
        self.assertRegex(src, r'elif args\.no_mcp:\s*\n\s*want_mcp = False')
        self.assertRegex(src, r'elif args\.yes:\s*\n\s*want_mcp = True')
        self.assertRegex(src, r'else:\s*\n\s*want_mcp = _prompt_mcp\(_mcp_cfg\)')


class TestHandleView(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.NamedTemporaryFile(suffix='.png', delete=False)
        # минимальный PNG (1x1)
        self.tmp.write(bytes.fromhex(
            '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4'
            '890000000d4944415478da63f8cf00000003000100c9c59b7a0000000049454e'
            '44ae426082'))
        self.tmp.close()

    def tearDown(self):
        try:
            os.unlink(self.tmp.name)
        except OSError:
            pass

    def test_view_png_ok(self):
        r = server._handle_view(self.tmp.name)
        self.assertTrue(r['ok'])
        self.assertTrue(r['view']['data_url'].startswith('data:image/png;base64,'))

    def test_view_empty_path(self):
        r = server._handle_view('')
        self.assertFalse(r['ok'])

    def test_view_not_found(self):
        r = server._handle_view('C:/nonexistent/nope.png')
        self.assertFalse(r['ok'])

    def test_view_non_image(self):
        import tempfile
        t = tempfile.NamedTemporaryFile(suffix='.txt', delete=False)
        t.write(b'hello')
        t.close()
        try:
            r = server._handle_view(t.name)
            self.assertFalse(r['ok'])
            self.assertIn('not an image', r['error'])
        finally:
            os.unlink(t.name)


class TestVersion(unittest.TestCase):
    def test_version_string(self):
        self.assertIsInstance(server.VERSION, str)
        self.assertGreater(len(server.VERSION), 0)

    def test_version_matches_manifests(self):
        """Версия сервера и расширения не должны расходиться — иначе бейдж и
        диагностика вводят в заблуждение (раньше тест проверял только тип)."""
        import json
        root = os.path.join(ROOT, '..')
        with open(os.path.join(root, 'extension', 'manifest.json'), encoding='utf-8') as f:
            ff = json.load(f)['version']
        with open(os.path.join(root, 'extension', 'manifest.chrome.json'), encoding='utf-8') as f:
            cr = json.load(f)['version']
        self.assertEqual(server.VERSION, ff)
        self.assertEqual(server.VERSION, cr)


class TestTokenAutosync(unittest.TestCase):
    """Zero-touch токен: он должен переживать перезапуск сервера (файл), а
    расширение — забирать актуальный токен через GET /ax-token. Раньше токен
    генерировался заново каждый запуск, и команды падали с 401."""

    def setUp(self):
        import tempfile
        self._saved_file = server.TOKEN_FILE
        self._saved_token = server.AUTH_TOKEN
        fd, self.tmp = tempfile.mkstemp(suffix='.token')
        os.close(fd)
        os.remove(self.tmp)  # начинаем с «файла нет»
        server.TOKEN_FILE = self.tmp

    def tearDown(self):
        server.TOKEN_FILE = self._saved_file
        server.AUTH_TOKEN = self._saved_token
        try:
            os.remove(self.tmp)
        except OSError:
            pass

    def test_token_is_created_and_persisted(self):
        first = server._load_or_create_token()
        self.assertTrue(first)
        self.assertTrue(os.path.exists(self.tmp))
        # Второй вызов читает тот же файл — токен стабилен между запусками.
        self.assertEqual(server._load_or_create_token(), first)

    def test_existing_token_file_is_reused(self):
        with open(self.tmp, 'w', encoding='utf-8') as fh:
            fh.write('MY-STABLE-TOKEN')
        self.assertEqual(server._load_or_create_token(), 'MY-STABLE-TOKEN')

    def _req(self, path, origin=None):
        import http.client
        import threading
        from http.server import ThreadingHTTPServer
        srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        srv.daemon_threads = True
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', srv.server_address[1], timeout=5)
            headers = {'Host': '127.0.0.1'}
            if origin:
                headers['Origin'] = origin
            conn.request('GET', path, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, json.loads(raw.decode('utf-8'))
        finally:
            srv.shutdown()
            srv.server_close()

    def test_ax_token_returns_current_token(self):
        server.AUTH_TOKEN = 'current-secret'
        status, data = self._req('/ax-token')
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])
        self.assertTrue(data['auth_required'])
        self.assertEqual(data['token'], 'current-secret')

    def test_ax_token_reflects_disabled_auth(self):
        server.AUTH_TOKEN = None
        status, data = self._req('/ax-token')
        self.assertEqual(status, 200)
        self.assertFalse(data['auth_required'])
        self.assertEqual(data['token'], '')

    def test_ax_token_rejects_foreign_origin(self):
        server.AUTH_TOKEN = 'current-secret'
        status, _ = self._req('/ax-token', origin='https://evil.example')
        self.assertEqual(status, 403)

    def test_ax_token_allows_extension_origin(self):
        server.AUTH_TOKEN = 'current-secret'
        status, data = self._req('/ax-token', origin='chrome-extension://abcdefghijklmnop')
        self.assertEqual(status, 200)
        self.assertEqual(data['token'], 'current-secret')

    def test_ax_token_rejects_localhost_web_origin(self):
        server.AUTH_TOKEN = 'current-secret'
        status, _ = self._req('/ax-token', origin='http://localhost:3000')
        self.assertEqual(status, 403)
        status, _ = self._req('/ax-token', origin='http://127.0.0.1:8080')
        self.assertEqual(status, 403)

    def test_ax_token_disabled_by_flag(self):
        server.AUTH_TOKEN = 'current-secret'
        server.TOKEN_SYNC_ENABLED = False
        try:
            status, data = self._req('/ax-token', origin='chrome-extension://abcdefghijklmnop')
            self.assertEqual(status, 403)
            self.assertIn('disabled', data.get('error', ''))
        finally:
            server.TOKEN_SYNC_ENABLED = True

    def test_ax_token_allowed_origin_filter(self):
        server.AUTH_TOKEN = 'current-secret'
        server.ALLOWED_ORIGIN = 'moz-extension://my-extension-uuid'
        try:
            status, _ = self._req('/ax-token', origin='chrome-extension://other-id')
            self.assertEqual(status, 403)
            status, data = self._req('/ax-token', origin='moz-extension://my-extension-uuid')
            self.assertEqual(status, 200)
            self.assertEqual(data['token'], 'current-secret')
        finally:
            server.ALLOWED_ORIGIN = None


class TestSecurityHardenings(unittest.TestCase):
    def setUp(self):
        server.WHITELIST = frozenset({'python', 'node', 'ls'})
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        server.WHITELIST = None

    def test_whitelist_blocks_inline_python(self):
        ok, reason = server._check_whitelist('python -c "import os"')
        self.assertFalse(ok)
        self.assertIn('inline code execution', reason)

    def test_whitelist_blocks_inline_node(self):
        ok, reason = server._check_whitelist('node -e "process.exit()"')
        self.assertFalse(ok)
        self.assertIn('inline code execution', reason)

    def test_whitelist_allows_script_file(self):
        ok, _ = server._check_whitelist('python script.py')
        self.assertTrue(ok)
        ok, _ = server._check_whitelist('node app.js')
        self.assertTrue(ok)

    def test_execute_blocks_raw_interpreters_in_whitelist_mode(self):
        r = server.execute({'command': 'print(1)', 'runner': 'python'})
        self.assertFalse(r.get('ok'))
        self.assertTrue(r.get('blocked'))
        self.assertIn('whitelist', r.get('error', ''))

    def test_view_blocks_sensitive_paths(self):
        server.WHITELIST = None
        r = server.execute({'command': 'view ~/.ssh/id_rsa.png', 'runner': 'shell'})
        self.assertFalse(r.get('ok'))
        self.assertIn('restricted', r.get('error', ''))

        r = server.execute({'command': 'view /etc/shadow.png', 'runner': 'shell'})
        self.assertFalse(r.get('ok'))
        self.assertIn('restricted', r.get('error', ''))

    def test_view_blocks_unsafe_svg(self):
        server.WHITELIST = None
        import tempfile
        tmp = tempfile.NamedTemporaryFile(suffix='.svg', delete=False)
        tmp.write(b'<svg><script>alert(1)</script></svg>')
        tmp.close()
        try:
            r = server.execute({'command': 'view ' + tmp.name, 'runner': 'shell'})
            self.assertFalse(r.get('ok'))
            self.assertIn('unsafe SVG', r.get('error', ''))
        finally:
            try:
                os.unlink(tmp.name)
            except OSError:
                pass

    def test_detect_venv_finds_virtualenv(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmpdir:
            venv_bin = os.path.join(tmpdir, '.venv', 'bin')
            os.makedirs(venv_bin, exist_ok=True)
            fake_py = os.path.join(venv_bin, 'python')
            with open(fake_py, 'w') as f:
                f.write('#!/bin/sh\n')
            os.chmod(fake_py, 0o755)

            found = server._detect_venv_python(tmpdir)
            self.assertEqual(os.path.realpath(found), os.path.realpath(fake_py))

    def test_detect_venv_fallback_to_sys_executable(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmpdir:
            found = server._detect_venv_python(tmpdir)
            self.assertEqual(found, sys.executable)

    def test_abort_terminates_running_process(self):
        import threading
        import time
        server.WHITELIST = None
        server.AUTH_TOKEN = None
        run_id = 'test_abort_123'
        cmd = 'sleep 5' if os.name != 'nt' else 'ping 127.0.0.1 -n 6'

        res_box = []
        def runner():
            r = server.execute({'command': cmd, 'runner': 'shell', 'run_id': run_id, 'timeout': 10})
            res_box.append(r)
        t = threading.Thread(target=runner)
        t.start()
        time.sleep(0.3)

        aborted = server._abort_proc(run_id)
        self.assertTrue(aborted)
        t.join(timeout=3)
        self.assertEqual(len(res_box), 1)
        r = res_box[0]
        self.assertTrue(r.get('aborted'))
        self.assertEqual(r.get('exit_code'), 130)


class TestAppEndpoints(unittest.TestCase):
    """Приложение-компаньон: /app страница, /app/state|history|events|block|jobs|approve|mode.
    Движок настоящий (server.APP_ENGINE), команды — безобидные (python print),
    hard-команда уходит только в ожидание подтверждения и отклоняется тестом."""

    def setUp(self):
        import http.client  # noqa: F401  (используется в _req)
        import threading
        from http.server import ThreadingHTTPServer
        self._saved_token = server.AUTH_TOKEN
        self._saved_wl = server.WHITELIST
        server.AUTH_TOKEN = 'app-test-token'
        server.WHITELIST = None
        server.APP_ENGINE.set_mode('confirm')
        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.srv.daemon_threads = True
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        try:
            server.APP_ENGINE.set_mode('confirm')
        except Exception:
            pass
        self.srv.shutdown()
        self.srv.server_close()
        server.AUTH_TOKEN = self._saved_token
        server.WHITELIST = self._saved_wl

    def _req(self, method, path, body=None, token='app-test-token', origin=None, raw=False):
        import http.client
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        headers = {'Host': '127.0.0.1'}
        if token:
            headers['X-Auth-Token'] = token
        if origin:
            headers['Origin'] = origin
        payload = None
        if body is not None:
            payload = json.dumps(body)
            headers['Content-Type'] = 'application/json'
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        data_raw = resp.read()
        conn.close()
        if raw:
            return resp.status, data_raw.decode('utf-8', 'replace')
        try:
            return resp.status, json.loads(data_raw.decode('utf-8'))
        except ValueError:
            return resp.status, {'raw': data_raw.decode('utf-8', 'replace')}

    def _poll_job(self, job_id, want=None, timeout=10.0):
        import time
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            status, data = self._req('GET', '/app/jobs/' + job_id)
            self.assertEqual(status, 200)
            last = data.get('job') or {}
            if want and last.get('status') == want:
                return last
            if not want and last.get('status') in ('done', 'skipped', 'blocked', 'error'):
                return last
            time.sleep(0.05)
        self.fail('job %s did not reach %r: %r' % (job_id, want, last))

    def test_app_page_embeds_token_for_local_client(self):
        status, text = self._req('GET', '/app', token=None, raw=True)
        self.assertEqual(status, 200)
        self.assertIn('TerminalBridge', text)
        self.assertIn('app-test-token', text)
        self.assertNotIn('__AX_TOKEN__', text)

    def test_app_page_hides_token_from_foreign_localhost(self):
        status, text = self._req('GET', '/app', token=None,
                                 origin='http://127.0.0.1:9999', raw=True)
        self.assertEqual(status, 200)
        self.assertNotIn('app-test-token', text)

    def test_app_state_requires_token(self):
        status, _ = self._req('GET', '/app/state', token=None)
        self.assertEqual(status, 401)
        status, data = self._req('GET', '/app/state')
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])
        self.assertIn(data['state']['mode'], ('manual', 'confirm', 'full'))

    def test_app_block_python_executes(self):
        status, data = self._req('POST', '/app/block',
                                 {'code': 'print(2+2)', 'runner': 'python', 'source': 'app'})
        self.assertEqual(status, 202)
        job_id = data['job']['id']
        done = self._poll_job(job_id)
        self.assertEqual(done['status'], 'done')
        self.assertIn('4', (done.get('result') or {}).get('stdout', ''))
        status, hist = self._req('GET', '/app/history?limit=20')
        self.assertEqual(status, 200)
        self.assertTrue(any(e.get('job_id') == job_id for e in hist['events']))

    def test_app_block_requires_token_and_validation(self):
        status, _ = self._req('POST', '/app/block',
                              {'code': 'print(1)', 'runner': 'python'}, token=None)
        self.assertEqual(status, 401)
        status, _ = self._req('POST', '/app/block', {'code': '   '})
        self.assertEqual(status, 400)
        status, _ = self._req('POST', '/app/block', {'code': 'ls', 'runner': 'ruby'})
        self.assertEqual(status, 400)

    def test_app_full_mode_needs_ack(self):
        status, data = self._req('POST', '/app/mode', {'mode': 'full'})
        self.assertEqual(status, 400)
        status, data = self._req('POST', '/app/mode', {'mode': 'full', 'ack': True})
        self.assertEqual(status, 200)
        self.assertTrue(data['state']['unrestricted'])
        self._req('POST', '/app/mode', {'mode': 'confirm'})

    def test_app_hard_block_waits_approval_then_rejected(self):
        status, data = self._req('POST', '/app/mode', {'mode': 'confirm'})
        self.assertEqual(status, 200)
        status, data = self._req('POST', '/app/block',
                                 {'code': 'rm -rf /', 'runner': 'shell', 'source': 'extension'})
        self.assertEqual(status, 202)
        job_id = data['job']['id']
        waiting = self._poll_job(job_id, want='waiting_approval')
        self.assertEqual(waiting['danger'], 'hard')
        status, data = self._req('POST', '/app/approve', {'job_id': job_id, 'approved': False})
        self.assertEqual(status, 200)
        done = self._poll_job(job_id)
        self.assertEqual(done['status'], 'skipped')
        self.assertEqual(done['reason'], 'rejected')

    def test_app_unknown_job_and_approve_404(self):
        status, _ = self._req('GET', '/app/jobs/job-999999')
        self.assertEqual(status, 404)
        status, _ = self._req('POST', '/app/approve', {'job_id': 'job-999999', 'approved': True})
        self.assertEqual(status, 404)

    def test_app_mirror_requires_token_and_dedupes(self):
        payload = {'site': 'chat.deepseek.com', 'role': 'assistant',
                   'text': 'Готово, ветка main', 'mirror_id': 'deepseek:assistant:abc:0'}
        status, _ = self._req('POST', '/app/mirror', payload, token=None)
        self.assertEqual(status, 401)
        status, data = self._req('POST', '/app/mirror', payload)
        self.assertEqual(status, 200)
        self.assertFalse(data['result']['duplicate'])
        status, data = self._req('POST', '/app/mirror', payload)
        self.assertEqual(status, 200)
        self.assertTrue(data['result']['duplicate'])
        status, hist = self._req('GET', '/app/history?limit=30')
        self.assertEqual(status, 200)
        self.assertTrue(any(e.get('kind') == 'mirror_message' for e in hist['events']))

    def test_run_with_ax_source_records_execution(self):
        status, data = self._req('POST', '/run', {
            'command': 'print(2+2)', 'runner': 'python',
            'ax_source': 'extension', 'ax_site': 'chat.deepseek.com'})
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])
        status, hist = self._req('GET', '/app/history?limit=30')
        self.assertEqual(status, 200)
        execs = [e for e in hist['events'] if e.get('kind') == 'execution_result']
        self.assertTrue(execs, 'execution_result должен появиться в истории')
        self.assertEqual(execs[-1]['site'], 'chat.deepseek.com')

    def test_app_send_outgoing_flow(self):
        # без токена — нельзя ни положить в очередь, ни забрать из неё
        status, _ = self._req('POST', '/app/send', {'text': 'привет', 'site': 'deepseek'}, token=None)
        self.assertEqual(status, 401)
        status, _ = self._req('GET', '/app/outgoing?site=chat.deepseek.com', token=None)
        self.assertEqual(status, 401)
        status, data = self._req('POST', '/app/send', {'text': 'привет из приложения', 'site': 'deepseek'})
        self.assertEqual(status, 202)
        out_id = data['result']['id']
        # вкладка DeepSeek забирает только своё, и только один раз (claim)
        status, data = self._req('GET', '/app/outgoing?site=chat.deepseek.com')
        self.assertEqual(status, 200)
        self.assertEqual(len(data['messages']), 1)
        self.assertEqual(data['messages'][0]['id'], out_id)
        status, data = self._req('GET', '/app/outgoing?site=chat.deepseek.com')
        self.assertEqual(data['messages'], [])
        # вкладка отчиталась об отправке
        status, data = self._req('POST', '/app/outgoing-done', {'id': out_id, 'ok': True})
        self.assertEqual(status, 200)
        self.assertEqual(data['result']['status'], 'sent')
        status, hist = self._req('GET', '/app/history?limit=30')
        kinds = [e.get('kind') for e in hist['events']]
        self.assertIn('outgoing_message', kinds)
        self.assertIn('outgoing_status', kinds)

    def test_app_events_sse_first_frame(self):
        import http.client
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request('GET', '/app/events?token=app-test-token',
                     headers={'Host': '127.0.0.1'})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        first = resp.readline().decode('utf-8', 'replace')
        second = resp.readline().decode('utf-8', 'replace')
        conn.close()
        self.assertIn('event: state', first)
        self.assertIn('"mode"', second)


if __name__ == '__main__':
    unittest.main(verbosity=2)
