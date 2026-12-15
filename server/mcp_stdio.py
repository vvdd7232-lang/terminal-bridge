"""MCP stdio transport: one subprocess speaking JSON-RPC 2.0."""
import json
import os
import queue
import shutil
import signal
import subprocess
import threading
import time

try:
    from .mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, MAX_LINE_BYTES,
                             MAX_TOOLS_PER_SERVER, PROTOCOL_VERSION,
                             QUEUE_MAX_MESSAGES, McpError)
except ImportError:  # launched as a standalone script from server/
    from mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, MAX_LINE_BYTES,
                            MAX_TOOLS_PER_SERVER, PROTOCOL_VERSION,
                            QUEUE_MAX_MESSAGES, McpError)


class McpServerClient:
    """Один MCP-сервер: subprocess + JSON-RPC 2.0 поверх stdio."""

    def __init__(self, name, command, args=None, env=None, cwd=None,
                 timeout=DEFAULT_TIMEOUT, enabled=True):
        self.name = name
        self.command = command
        self.args = list(args or [])
        self.env = dict(env or {})
        self.cwd = cwd
        self.timeout = timeout
        self.enabled = enabled
        # Единый интерфейс с McpHttpClient: реестру и UI неважно, stdio это
        # или удалённый сервер.
        self.transport = 'stdio'
        self.url = ''
        self.proc = None
        self.next_id = 1
        self.server_info = {}
        self.capabilities = {}
        # Версия протокола после рукопожатия (сервер может выбрать свою).
        self.protocol_version = PROTOCOL_VERSION
        self.last_error = ''
        self._lock = threading.Lock()          # запросы строго по одному
        self._err_lock = threading.Lock()
        self._stderr_buf = b''
        self._stderr_thread = None
        self._queue = queue.Queue(maxsize=QUEUE_MAX_MESSAGES)      # сообщения от потока-читателя
        self._reader_thread = None
        self._waiting_for = None

    # ---------- жизненный цикл ----------
    def is_running(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self):
        # ВАЖНО: не берём _lock. Им владеет запрос, который сейчас ждёт ответа,
        # и взять блокировку можно было бы только после его таймаута — то есть
        # stop() из другого потока (или shutdown при выходе) зависал на минуты.
        # Поэтому сначала «отстреливаем» текущий процесс и очередь, а сам
        # ожидающий запрос просыпается с понятной ошибкой «сервер остановлен».
        proc, self.proc = self.proc, None
        # Очередь принадлежит конкретному процессу: её обязательно заменяем,
        # иначе ответ старого сервера с id=1 (номера начинаются заново) будет
        # принят за ответ нового процесса на его первый же запрос.
        self._queue = queue.Queue(maxsize=QUEUE_MAX_MESSAGES)
        self.server_info = {}
        self.capabilities = {}
        self._waiting_for = None
        # Разбудить поток, ожидающий ответ: кладём EOF-маркер в ту очередь,
        # из которой он читает.
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        if proc is None:
            return
        for closer in (lambda: proc.stdin.close(), proc.terminate):
            try:
                closer()
            except Exception:
                pass
        try:
            proc.wait(timeout=3)
        except Exception:
            try:
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                                   capture_output=True, timeout=5)
                else:
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    except Exception:
                        proc.kill()
            except Exception:
                pass
        finally:
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass

    def start(self):
        """Поднимает процесс. Повторный вызов безопасен."""
        with self._lock:
            if self.is_running():
                return
            if not self.command:
                raise McpError('не указана команда запуска')
            env = dict(os.environ)
            env.update(self.env)
            # Многие MCP-серверы печатают в stderr логи. Если дать им буфер, он
            # переполнится и сервер упадёт на записи — поэтому сразу читаем
            # stderr в фоне и складываем в кольцевой буфер для диагностики.
            env.setdefault('PYTHONIOENCODING', 'utf-8')
            # Разрешаем команду через PATH. Без этого на Windows не запускается
            # практически ничего node-based: там лежит реальный файл npx.CMD,
            # а Popen ищет точное имя 'npx' и падает с FileNotFoundError —
            # то есть «команда не найдена» при установленном nodejs.
            exe = shutil.which(self.command) or self.command
            extra_kwargs = {}
            if os.name == 'nt':
                extra_kwargs['creationflags'] = subprocess.CREATE_NEW_PROCESS_GROUP
            else:
                extra_kwargs['start_new_session'] = True
            try:
                self.proc = subprocess.Popen(
                    [exe] + self.args,
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    cwd=self.cwd or None, env=env, bufsize=0,
                    **extra_kwargs)
            except FileNotFoundError:
                self.proc = None
                raise McpError('команда не найдена: %s' % self.command)
            except OSError as e:
                self.proc = None
                raise McpError('не удалось запустить %s: %s' % (self.command, e))
            self.next_id = 1
            self.server_info = {}
            self.capabilities = {}
            self._stderr_buf = b''
            self._queue = queue.Queue(maxsize=QUEUE_MAX_MESSAGES)
            self._stderr_thread = threading.Thread(
                target=self._drain_stderr, daemon=True)
            self._stderr_thread.start()
            self._reader_thread = threading.Thread(
                target=self._read_stdout, args=(self.proc.stdout, self._queue),
                daemon=True)
            self._reader_thread.start()

    def _read_stdout(self, stream, out_queue):
        """Поток-читатель: без него readline() блокировался бы навсегда и
        таймаут не мог бы сработать (сервер может просто молчать).

        Ограничения на размер и глубину нужны потому, что stdout читает
        СЕРВЕР, которому мы доверяем лишь настолько, насколько доверяют
        пользователю: поток, залививший мегабайты в одну «строку», иначе
        съедал бы память процесса, пока пользователь смотрит на панель.
        """
        try:
            for raw in iter(stream.readline, b''):
                line = raw.strip()
                if not line:
                    continue
                if len(line) > MAX_LINE_BYTES:
                    # Сервер присылает нечто непристойное: рвём протокол.
                    raise McpError('сервер «%s» прислал строку больше %d байт'
                                   % (self.name, MAX_LINE_BYTES))
                try:
                    out_queue.put(json.loads(line.decode('utf-8')), timeout=5)
                except (ValueError, UnicodeDecodeError):
                    continue          # мусор в stdout — не ошибка протокола
                except queue.Full:
                    # Ответ не нужен (например, уведомление, которого мы не
                    # ждём). Молча пропускаем: очередь конечна.
                    continue
        except McpError:
            pass
        except Exception:
            pass
        finally:
            try:
                out_queue.put(None, timeout=5)   # EOF: читатель дочитал
            except queue.Full:
                pass

    # ---------- JSON-RPC ----------
    def _send(self, method, params=None, notification=False):
        # Процесс захватываем локально: stop() может обнулить self.proc в любой
        # момент (он намеренно не берёт _lock), и обращение к self.proc.stdin
        # упало бы с AttributeError вместо понятной ошибки.
        proc = self.proc
        if proc is None or proc.poll() is not None:
            # Процесса нет — значит нет и сессии: без сброса handshake()
            # «поверит», что рукопожатие было, хотя его не было.
            self.server_info = {}
            self.capabilities = {}
            raise McpError('сервер «%s» не запущен' % self.name)
        msg = {'jsonrpc': '2.0', 'method': method}
        if params is not None:
            msg['params'] = params
        rid = None
        if not notification:
            rid = self.next_id
            self.next_id += 1
            msg['id'] = rid
        try:
            proc.stdin.write((json.dumps(msg, ensure_ascii=False) + '\n').encode('utf-8'))
            proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError) as e:
            raise McpError('соединение с «%s» потеряно: %s' % (self.name, e))
        return None if notification else rid

    def _drain_stderr(self):
        """Читает stderr в фоне, чтобы не дать процессу застрять на записи."""
        proc = self.proc
        if proc is None or proc.stderr is None:
            return
        try:
            for chunk in iter(lambda: proc.stderr.read(4096), b''):
                with self._err_lock:
                    self._stderr_buf += chunk
                    if len(self._stderr_buf) > 8192:
                        self._stderr_buf = self._stderr_buf[-4096:]
        except Exception:
            pass

    def _stderr_tail(self):
        """Последние строки stderr упавшего сервера — обычно там причина."""
        try:
            proc = self.proc
            if proc is None or proc.stderr is None:
                return ''
            with self._err_lock:
                text = self._stderr_buf.decode('utf-8', 'replace').strip()
        except Exception:
            return ''
        if not text:
            return ''
        if 'UnicodeEncodeError' in text:
            return ('сервер упал с UnicodeEncodeError — его stdout не в UTF-8; '
                    'запустите его с PYTHONIOENCODING=utf-8')
        return text[-300:]

    def _read_message(self, deadline):
        """Достаёт из очереди ответ с нужным id. Таймаут честный: сервер,
        который просто молчит, не должен вешать вызов навсегда."""
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise McpError('превышено время ожидания ответа от «%s»' % self.name)
            try:
                data = self._queue.get(timeout=min(remaining, 0.5))
            except queue.Empty:
                if not self.is_running():
                    detail = self._stderr_tail()
                    raise McpError('сервер «%s» завершился (код %s)%s'
                                   % (self.name, self.proc.poll(),
                                      '. ' + detail if detail else ''))
                continue
            if data is None:          # EOF от потока-читателя
                # Сервер или остановили сами (stop()), или он умер. Различить
                # важно: «завершился» после /mcp/reload — не поломка сервера, и
                # пользователю не нужно пугаться кода возврата.
                self.server_info = {}
                self.capabilities = {}
                if self.proc is None:
                    raise McpError('сервер «%s» остановлен' % self.name)
                detail = self._stderr_tail()
                raise McpError('сервер «%s» завершился (код %s)%s'
                               % (self.name, self.proc.poll(),
                                  '. ' + detail if detail else ''))
            if not isinstance(data, dict) or data.get('id') is None:
                continue          # асинхронное уведомление
            if data.get('id') != self._waiting_for:
                continue          # чужой ответ
            if data.get('jsonrpc') != '2.0':
                raise McpError('сервер «%s» прислал ответ не JSON-RPC 2.0' % self.name)
            if 'result' not in data and 'error' not in data:
                raise McpError('сервер «%s» прислал ответ без result/error' % self.name)
            if 'error' in data and not isinstance(data['error'], dict):
                raise McpError('сервер «%s» прислал некорректный JSON-RPC error' % self.name)
            return data

    def request(self, method, params=None, timeout=None):
        """Один запрос-ответ под блокировкой (идентификаторы должны идти по порядку)."""
        with self._lock:
            deadline = time.monotonic() + (timeout or self.timeout)
            self._waiting_for = self._send(method, params)
            data = self._read_message(deadline)
            if 'error' in data:
                err = data['error']
                raise McpError(str(err.get('message') or err))
            if 'result' not in data:
                raise McpError('сервер «%s» прислал ответ без result/error' % self.name)
            return data['result']

    def notify(self, method, params=None):
        with self._lock:
            self._send(method, params, notification=True)

    # ---------- MCP ----------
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
        """initialize + notifications/initialized. Идемпотентно.

        Повторный initialize на уже поднятом сервере — нарушение протокола
        (некоторые серверы отвечают на него ошибкой или сбрасывают сессию),
        поэтому рукопожатие делаем только если его ещё не было.
        """
        if not self.is_running():
            self.start()
        if self.server_info:
            return
        self.initialize()
        try:
            self.notify('notifications/initialized')
        except McpError:
            pass  # не все серверы ждут это уведомление

    def list_tools(self):
        if not self.is_running():
            self.start()
        if not self.server_info:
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
        if not self.is_running():
            self.start()
        if not self.server_info:
            self.handshake()
        return self.request('tools/call', {'name': name, 'arguments': arguments or {}}, timeout)
