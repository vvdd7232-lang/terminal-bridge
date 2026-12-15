"""MCP configuration and registry.

Transports live separately in mcp_stdio.py and mcp_http.py; this module keeps
its public API stable for server.py and callers importing mcp_client.
"""
import json
import os
from urllib.parse import urlparse

try:
    from .mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, MAX_TOOLS_PER_SERVER,
                             PROTOCOL_VERSION, McpError, _log)
    from .mcp_http import McpHttpClient
    from .mcp_stdio import McpServerClient
except ImportError:  # launched as a standalone script from server/
    from mcp_common import (CLIENT_INFO, DEFAULT_TIMEOUT, MAX_TOOLS_PER_SERVER,
                            PROTOCOL_VERSION, McpError, _log)
    from mcp_http import McpHttpClient
    from mcp_stdio import McpServerClient


DEFAULT_CONFIG = """{
  "servers": [
    { "name": "blender", "command": "uvx", "args": ["blender-mcp"], "enabled": false },
    { "name": "godot",   "command": "npx", "args": ["-y", "godot-mcp"], "enabled": false }
  ]
}
"""


def _parse_timeout(raw, name):
    """Таймаут одного вызова из конфига.

    Раньше здесь стоял голый float(...) — опечатка в конфиге ("timeout": "30с"
    или "5с") роняла Registry целиком: MCP переставал работать не только у
    сломанного сервера, но и у всех остальных. Теперь — понятная McpError,
    которую Registry кладёт в load_warnings, а остальные серверы продолжают
    работать.
    """
    if raw is None or raw == '':
        return DEFAULT_TIMEOUT
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise McpError('сервер «%s»: timeout должен быть числом секунд, а не %r'
                       % (name, raw))
    if value <= 0:
        raise McpError('сервер «%s»: timeout должен быть больше нуля' % name)
    return min(value, 3600.0)


def _parse_enabled(raw):
    """`enabled` из JSON. bool("false") — это True, поэтому строки разбираем сами.

    Пользователь, написавший "enabled": "false", ожидает выключенный сервер,
    а не молча включённый: запуск чужих процессов без спроса — плохой сюрприз.
    """
    if isinstance(raw, str):
        return raw.strip().lower() not in ('false', '0', 'no', 'off', 'нет', '')
    return bool(raw)


def _parse_args(raw):
    """`args` — всегда список строк.

    Строка вроде "args": "--version" раньше превращалась в посимвольный список
    ['-','-','v',...] и npx получал мусор. Теперь либо одна строка = один
    аргумент, либо понятная ошибка.
    """
    if raw is None:
        return []
    if isinstance(raw, str):
        return [raw]
    if isinstance(raw, (list, tuple)):
        return [str(a) for a in raw]
    raise McpError('args должен быть списком строк')


def load_config(path, warnings=None):
    """Читает конфиг MCP-серверов. Отсутствие файла — не ошибка.

    Ошибка в ОДНОЙ записи не должна убивать весь MCP: раньше опечатка в
    timeout у одного сервера валила Registry целиком, и ни один сервер не
    работал. Теперь плохая запись пропускается, причина складывается в
    warnings (список) и показывается пользователю, остальные серверы живы.
    """
    servers = []
    def note(msg):
        if warnings is not None:
            warnings.append(msg)
        _log(msg)
    if not path or not os.path.exists(path):
        return servers
    try:
        with open(path, encoding='utf-8') as fh:
            data = json.load(fh)
    except (OSError, ValueError) as e:
        raise McpError('не удалось прочитать конфиг %s: %s' % (path, e))
    if isinstance(data, list):
        data = {'servers': data}
    if not isinstance(data, dict):
        raise McpError('конфиг должен быть объектом или списком серверов')
    for entry in (data.get('servers') or []):
        if not isinstance(entry, dict):
            continue
        name = str(entry.get('name') or '').strip()
        if not name:
            continue
        try:
            client = _build_client(entry, name, note)
        except McpError as e:
            note(str(e))
            continue
        if client is not None:
            servers.append(client)
    return servers


def _build_client(entry, name, note):
    """Собирает клиента по одной записи конфига. None — запись пропущена."""
    # Транспорт выбирается по полю type, но если type не указан, а есть url —
    # считаем это http. Так короче и нельзя ошибиться, забыв type.
    transport = str(entry.get('type') or '').strip().lower()
    url = str(entry.get('url') or '').strip()
    command = str(entry.get('command') or '').strip()
    if not transport:
        transport = 'http' if url else 'stdio'
    timeout = _parse_timeout(entry.get('timeout'), name)
    enabled = _parse_enabled(entry.get('enabled'))
    if transport not in ('http', 'stdio'):
        raise McpError('сервер «%s»: неизвестный транспорт «%s» (нужно stdio или http)'
                       % (name, transport))
    if transport == 'http':
        if not url:
            raise McpError('сервер «%s»: транспорт http требует "url"' % name)
        if not url.lower().startswith(('http://', 'https://')):
            raise McpError('сервер «%s»: url должен начинаться с http:// или https://' % name)
        raw_headers = entry.get('headers') if isinstance(entry.get('headers'), dict) else {}
        headers = {str(k): str(v) for k, v in raw_headers.items()}
        # Не даём из конфига переписать технические заголовки протокола:
        # сломанный Accept или Content-Type ломает обмен целиком.
        for reserved in ('content-type', 'accept', 'host'):
            headers.pop(reserved, None)
            for k in [h for h in headers if h.lower() == reserved]:
                headers.pop(k, None)
        return McpHttpClient(
            name=name, url=url, headers=headers,
            timeout=timeout, enabled=enabled,
        )
    if not command:
        return None
    raw_env = entry.get('env') if isinstance(entry.get('env'), dict) else {}
    try:
        args = _parse_args(entry.get('args'))
    except McpError as e:
        raise McpError('сервер «%s»: %s' % (name, e))
    return McpServerClient(
        name=name, command=command,
        args=args,
        env={str(k): str(v) for k, v in raw_env.items()},
        cwd=str(entry['cwd']) if entry.get('cwd') else None,
        timeout=timeout,
        enabled=enabled,
    )


class Registry:
    """Все настроенные MCP-серверы и их состояние."""

    def __init__(self, config_path):
        self.config_path = config_path
        self.clients = {}
        self.errors = {}
        self.load_error = ''
        # Предупреждения по отдельным записям (битый timeout, args-строка и
        # т.п.). Одна плохая запись больше не выключает весь MCP, но и молчать
        # о ней нельзя: пользователь должен знать, почему сервера нет в списке.
        self.load_warnings = []
        self.reload()

    def reload(self):
        self.stop_all()
        self.clients = {}
        self.errors = {}
        self.load_error = ''
        self.load_warnings = []
        try:
            for client in load_config(self.config_path, self.load_warnings):
                if client.name in self.clients:
                    # Два сервера с одним именем: последний молча затирал
                    # первого, а вызывать «тот же» сервер было невозможно.
                    self.load_warnings.append(
                        'сервер «%s» указан в конфиге дважды — оставлена последняя запись'
                        % client.name)
                self.clients[client.name] = client
        except McpError as e:
            self.load_error = str(e)

    def stop_all(self):
        for client in list(self.clients.values()):
            try:
                client.stop()
            except Exception:
                pass

    def describe(self):
        """Список серверов со статусом — для UI."""
        out = []
        for name in sorted(self.clients):
            client = self.clients[name]
            out.append({
                'name': name,
                'command': client.command,
                'args': client.args,
                # Транспорт и адрес нужны UI: у HTTP-сервера нет команды,
                # и без этого он выглядел бы «пустым» и сбивал с толку.
                'transport': getattr(client, 'transport', 'stdio'),
                'url': getattr(client, 'url', ''),
                'enabled': client.enabled,
                'running': client.is_running(),
                'error': self.errors.get(name, ''),
                'server_info': client.server_info,
                # Версия протокола, согласованная с сервером, — поле есть в
                # обоих клиентах, но UI и отчёт раньше о нём не знали.
                'protocol_version': getattr(client, 'protocol_version', ''),
            })
        return out

    def collect_tools(self):
        """Собирает инструменты всех включённых серверов.

        Ошибка одного сервера не должна ронять остальные: в UI показываем
        список доступных инструментов и отдельно — что сломалось.
        """
        tools = []
        for name in sorted(self.clients):
            client = self.clients[name]
            if not client.enabled:
                continue
            try:
                client.start()
                found = client.list_tools()
                self.errors[name] = ''
            except McpError as e:
                self.errors[name] = str(e)
                try:
                    client.stop()
                except Exception:
                    pass
                continue
            except Exception as e:  # noqa: BLE001 — сервер мог вернуть что угодно
                self.errors[name] = 'непредвиденная ошибка: %s' % e
                continue
            if not isinstance(found, list):
                self.errors[name] = 'сервер вернул не список инструментов'
                continue
            for tool in found:
                if not isinstance(tool, dict) or not tool.get('name'):
                    continue
                tools.append({
                    'server': name,
                    'name': tool.get('name'),
                    'title': tool.get('title') or '',
                    'description': tool.get('description') or '',
                    'inputSchema': tool.get('inputSchema') or {'type': 'object', 'properties': {}},
                })
        return tools

    def call(self, server, name, arguments=None, timeout=None):
        client = self.clients.get(server)
        if client is None:
            raise McpError('сервер «%s» не найден в конфиге' % server)
        if not client.enabled:
            raise McpError('сервер «%s» выключен' % server)
        try:
            return client.call_tool(name, arguments, timeout)
        except McpError as e:
            self.errors[server] = str(e)
            raise

    def shutdown(self):
        self.stop_all()