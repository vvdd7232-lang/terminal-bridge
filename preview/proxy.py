#!/usr/bin/env python3
"""SANDBOX-ONLY превью-прокси для TerminalBridge (НЕ продуктовая часть!).

Настоящий server.py слушает только 127.0.0.1 — и это его безопасность:
команды выполняются на ПК пользователя, наружу порт выставлять нельзя.
Превью песочницы (Arena) видит лишь порты на 0.0.0.0, поэтому здесь —
крошечный обратный прокси 0.0.0.0:8000 -> 127.0.0.1:8765, который:

  * переписывает Host в 127.0.0.1:8765 (проверка _allowed в server.py);
  * подменяет Origin на собственный origin сервера — ТОЛЬКО чтобы песочное
    превью с чужим hostname могло работать с эфемерным песочным токеном.

На машине пользователя этот файл не нужен и запускать его нельзя:
приложение открывается напрямую по http://127.0.0.1:8765/app

Запуск (только песочница): python3 preview/proxy.py [порт] [целевой порт]
"""
import http.client
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN_PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
TARGET_PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8765
TARGET_HOST = '127.0.0.1'
SELF_ORIGIN = 'http://%s:%d' % (TARGET_HOST, TARGET_PORT)


class PreviewProxy(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):  # тише: превью и так шумное
        sys.stderr.write('[preview] %s\n' % (fmt % args))

    def _forward(self, method):
        length = 0
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        body = self.rfile.read(length) if length > 0 else None

        headers = {}
        for key, value in self.headers.items():
            lk = key.lower()
            if lk in ('host', 'connection', 'content-length'):
                continue
            if lk == 'origin':
                value = SELF_ORIGIN  # см. docstring: только для песочного превью
            headers[key] = value
        headers['Host'] = '%s:%d' % (TARGET_HOST, TARGET_PORT)
        headers['Connection'] = 'close'

        conn = http.client.HTTPConnection(TARGET_HOST, TARGET_PORT, timeout=None)
        try:
            conn.request(method, self.path, body=body, headers=headers)
            resp = conn.getresponse()
        except OSError as e:
            self.send_response(502)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.end_headers()
            self.wfile.write(('{"ok": false, "error": "preview proxy: upstream unavailable: %s"}' % e).encode())
            return

        streaming = any(
            (k.lower() == 'content-type' and 'text/event-stream' in v)
            for k, v in resp.getheaders())
        has_length = resp.getheader('Content-Length') is not None

        self.send_response(resp.status, resp.reason)
        for key, value in resp.getheaders():
            lk = key.lower()
            if lk in ('transfer-encoding', 'connection'):
                continue
            if streaming and lk == 'content-length':
                continue
            self.send_header(key, value)
        if streaming or not has_length:
            self.send_header('Connection', 'close')
            self.close_connection = True
        self.end_headers()

        try:
            if streaming or not has_length:
                # SSE / close-delimited: стрим чанками без буферизации.
                while True:
                    chunk = resp.read1(8192) if hasattr(resp, 'read1') else resp.read(8192)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            else:
                data = resp.read()
                if data:
                    self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            conn.close()

    def do_GET(self):
        self._forward('GET')

    def do_POST(self):
        self._forward('POST')

    def do_HEAD(self):
        self._forward('HEAD')


if __name__ == '__main__':
    srv = ThreadingHTTPServer(('0.0.0.0', LISTEN_PORT), PreviewProxy)
    srv.daemon_threads = True
    print('TerminalBridge PREVIEW proxy (sandbox only): '
          'http://0.0.0.0:%d -> http://%s:%d' % (LISTEN_PORT, TARGET_HOST, TARGET_PORT), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
