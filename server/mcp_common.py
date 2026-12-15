"""Shared MCP protocol constants and errors."""
PROTOCOL_VERSION = '2024-11-05'
CLIENT_INFO = {'name': 'terminal-bridge', 'version': '2.12.11'}
DEFAULT_TIMEOUT = 30.0
MAX_TOOLS_PER_SERVER = 200
MAX_LINE_BYTES = 8 * 1024 * 1024
QUEUE_MAX_MESSAGES = 256
HTTP_MAX_BYTES = 32 * 1024 * 1024


def _log(msg):
    # server.py can provide the central logger; standalone tests remain usable.
    try:
        from server import _log as srv_log  # type: ignore
        srv_log(msg)
    except Exception:
        print('[mcp] ' + msg)


class McpError(Exception):
    """Ошибка обращения к MCP-серверу."""
