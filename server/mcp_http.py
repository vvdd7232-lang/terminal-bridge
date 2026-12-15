"""MCP Streamable HTTP transport."""
import json
import threading
import urllib.error
import urllib.request

try:
    from .mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, HTTP_MAX_BYTES,
                             MAX_TOOLS_PER_SERVER, PROTOCOL_VERSION, McpError)
except ImportError:  # launched as a standalone script from server/
    from mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, HTTP_MAX_BYTES,
                            MAX_TOOLS_PER_SERVER, PROTOCOL_VERSION, McpError)


class McpHttpClient:
    """Удалённый MCP-сервер: JSON-RPC 2.0 поверх Streamable HTTP.

    Зачем он здесь
    --------------
    Часть MCP-серверов (Context7, Zapier, Notion, Atlassian) не существует
    как локальный пакет: это удалённые HTTP-эндпоинты. Ничего ставить не
    нужно, но нужен доступ в сеть — из браузера это сделать нельзя.

    Интерфейс намеренно совпадает с McpServerClient (request/notify/start/
    stop/handshake/list_tools/call_tool), поэтому Registry, server.py и UI о
    транспорте ничего не знают.

    Особенности протокола, которые здесь учтены:
      * ответ приходит либо application/json, либо потоком SSE
        (text/event-stream) — разбираем оба;
      * сервер выдаёт Mcp-Session-Id, его надо возвращать в следующих
        запросах; серверы без сессий его просто не присылают;
      * POST с уведомлением (без id) ждёт 202 Accepted с пустым телом —
        ответного сообщения там не бывает.

    Ограничение: OAuth-логин (Zapier/Notion/Atlassian) не реализован, нужен
    готовый статический токен в заголовке из конфига.
    """

    def __init__(self, name, url, headers=None, timeout=DEFAULT_TIMEOUT,
                 enabled=True):
        self.name = name
        self.url = url
        self.headers = dict(headers or {})
        self.timeout = timeout
        self.enabled = enabled
        self.transport = 'http'
        self.command = ''          # для общего интерфейса с UI
        self.args = []
        self.env = {}
        self.cwd = None
        self.next_id = 1
        self.server_info = {}
        self.capabilities = {}
        # Версия протокола после рукопожатия (сервер может выбрать свою).
        self.protocol_version = PROTOCOL_VERSION
        self.last_error = ''
        self._lock = threading.Lock()       # запросы строго по одному
        self._session_id = ''
        self._ready = False

    # ---------- жизненный цикл ----------
    def is_running(self):
        # Процесса нет: «жив» сервер ровно настолько, насколько отвечает.
        # Для UI достаточно — статус «работает» появляется после initialize.
        return self._ready

    def stop(self):
        with self._lock:
            self._ready = False
            self._session_id = ''
            # Сбрасываем и данные рукопожатия: иначе после stop() повторный
            # handshake() видел server_info и «пропускал» initialize, а сервер
            # к тому времени уже мог забыть сессию.
            self.server_info = {}
            self.capabilities = {}

    def start(self):
        """У HTTP-транспорта поднимать нечего."""
        return

    # ---------- транспорт ----------
    def _base_headers(self):
        head = {
            'Content-Type': 'application/json',
            # Streamable HTTP требует оба типа в Accept: сервер сам решает,
            # прислать JSON или SSE-поток.
            'Accept': 'application/json, text/event-stream',
        }
        if self._session_id:
            head['Mcp-Session-Id'] = self._session_id
        head.update(self.headers)
        return head

    @staticmethod
    def _parse_sse(body):
        """Достаёт JSON-RPC-сообщения из потока SSE.

        Формат: строки «data: {...}», между событиями пустая строка. Нас
        интересует сообщение с 'id' — это и есть ответ на наш запрос.
        """
        result = None
        for raw in body.splitlines():
            line = raw.strip()
            if not line.startswith('data:'):
                continue
            payload = line[5:].strip()
            if not payload or payload == '[DONE]':
                continue
            try:
                msg = json.loads(payload)
            except ValueError:
                continue
            if isinstance(msg, dict) and msg.get('id') is not None:
                result = msg
        return result

    def _post(self, payload, timeout):
        body = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(self.url, data=body, method='POST',
                                     headers=self._base_headers())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read(HTTP_MAX_BYTES + 1)
                session = (resp.headers.get('Mcp-Session-Id')
                           or resp.headers.get('mcp-session-id'))
                if session and not self._session_id:
                    self._session_id = session.strip()
                ctype = (resp.headers.get('Content-Type') or '').lower()
        except urllib.error.HTTPError as e:
            detail = ''
            try:
                detail = e.read(2048).decode('utf-8', 'replace').strip()
            except Exception:
                pass
            if e.code in (401, 403):
                raise McpError('%s: сервер отклонил доступ (%d) — нужен верный токен '
                               'в headers конфига, OAuth-логина пока нет' % (self.name, e.code))
            raise McpError('%s: HTTP %d%s' % (self.name, e.code,
                                              (': ' + detail[:200]) if detail else ''))
        except urllib.error.URLError as e:
            raise McpError('%s: не удалось соединиться: %s' % (self.name, e.reason))
        except Exception as e:  # noqa: BLE001 — сеть умеет удивлять
            raise McpError('%s: %s' % (self.name, e))

        if len(raw) > HTTP_MAX_BYTES:
            raise McpError('%s: ответ слишком большой (больше %d МБ)'
                           % (self.name, HTTP_MAX_BYTES // 1048576))
        text = raw.decode('utf-8', 'replace').strip()
        if not text:
            return None                      # уведомление: 202 Accepted без тела
        if 'text/event-stream' in ctype or text.startswith('event:') or text.startswith('data:'):
            return self._parse_sse(text)
        try:
            return json.loads(text)
        except ValueError:
            # Часть серверов отдаёт SSE, забыв про Content-Type.
            parsed = self._parse_sse(text)
            if parsed is not None:
                return parsed
            raise McpError('%s: не понял ответ сервера' % self.name)

    # ---------- MCP ----------
    def request(self, method, params=None, timeout=None):
        with self._lock:
            request_id = self.next_id
            message = {'jsonrpc': '2.0', 'id': request_id, 'method': method}
            self.next_id += 1
            if params is not None:
                message['params'] = params
            data = self._post(message, timeout or self.timeout)
        if data is None:
            raise McpError('%s: сервер не вернул ответ на %s' % (self.name, method))
        # HTTP/SSE transport must fail as a readable MCP error on malformed
        # JSON-RPC instead of leaking AttributeError/KeyError as HTTP 500.
        if not isinstance(data, dict):
            raise McpError('%s: ответ сервера не является JSON-RPC-объектом' % self.name)
        if data.get('jsonrpc') != '2.0' or data.get('id') != request_id:
            raise McpError('%s: некорректный JSON-RPC ответ (версия или id)' % self.name)
        if 'error' in data:
            err = data['error']
            if not isinstance(err, dict):
                raise McpError('%s: сервер прислал некорректный JSON-RPC error' % self.name)
            raise McpError(str(err.get('message') or err))
        if 'result' not in data:
            raise McpError('%s: сервер прислал ответ без result/error' % self.name)
        return data['result']

    def notify(self, method, params=None):
        with self._lock:
            message = {'jsonrpc': '2.0', 'method': method}
            if params is not None:
                message['params'] = params
            try:
                self._post(message, self.timeout)
            except McpError:
                pass  # не все серверы ждут это уведомление

    def initialize(self):
        result = self.request('initialize', {
            'protocolVersion': PROTOCOL_VERSION,
            'capabilities': {},
            'clientInfo': CLIENT_INFO,
        })
        self.server_info = result.get('serverInfo', {}) or {}
        self.capabilities = result.get('capabilities', {}) or {}
        # Сервер сам выбирает версию протокола: если он ответил другой, работать
        # дальше нужно по ней, а не по нашей. Игнорировать это нельзя — часть
        # серверов отвергает запросы с чужой версией в заголовках/полях.
        negotiated = result.get('protocolVersion')
        if negotiated:
            self.protocol_version = str(negotiated)
        return result

    def handshake(self):
        """initialize + notifications/initialized. Идемпотентно."""
        if self._ready and self.server_info:
            return
        # Если initialize упал (401, нет сети), _ready оставаться true не должен:
        # иначе is_running() врёт UI-статусом «запущен», а следующий запрос
        # уходит на сервер, с которым мы так и не поздоровались.
        self._ready = False
        try:
            self.initialize()
            self.notify('notifications/initialized')
        except McpError:
            self.server_info = {}
            self.capabilities = {}
            raise
        self._ready = True

    def list_tools(self):
        self.handshake()
        tools = []
        result = self.request('tools/list', {})
        tools.extend(result.get('tools', []) or [])
        cursor = result.get('nextCursor')
        while cursor and len(tools) < MAX_TOOLS_PER_SERVER:
            result = self.request('tools/list', {'cursor': cursor})
            tools.extend(result.get('tools', []) or [])
            cursor = result.get('nextCursor')
        return tools[:MAX_TOOLS_PER_SERVER]

    def call_tool(self, name, arguments=None, timeout=None):
        self.handshake()
        return self.request('tools/call', {'name': name, 'arguments': arguments or {}}, timeout)
