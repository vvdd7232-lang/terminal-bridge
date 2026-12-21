#!/usr/bin/env python3
"""SQLite-журнал приложения-компаньона: события автопилота и запусков.

Храним НЕ сырой вывод, а отредактированный и обрезанный (секреты не должны
переживать в базу, а мегабайты логов — раздувать файл). Путь по умолчанию:
``~/.terminal-bridge/app.db`` (рядом с файлом токена, вне репозитория),
перекрывается env ``TERMINALBRIDGE_APP_DB``. Если файл недоступен —
тихий fallback на ``:memory:`` (приложение работает, история не переживает
перезапуск), о чём говорит флаг ``fallback``.

Только стандартная библиотека (sqlite3). Потокобезопасно: одно соединение +
Lock (сервер многопоточный).
"""
import json
import os
import sqlite3
import threading
import time

import policy

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      REAL NOT NULL,
    kind    TEXT NOT NULL,
    job_id  TEXT,
    site    TEXT,
    runner  TEXT,
    code    TEXT,
    status  TEXT,
    message TEXT,
    extra   TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
"""

MAX_CODE_CHARS = 2000
MAX_TEXT_CHARS = 1000
MAX_EXTRA_STRING = 4000


def default_db_path():
    env = os.environ.get('TERMINALBRIDGE_APP_DB', '').strip()
    if env:
        return env
    return os.path.join(os.path.expanduser('~'), '.terminal-bridge', 'app.db')


def _clip_obj(value, depth=0):
    if depth > 4:
        return value
    if isinstance(value, str):
        v = policy.redact_secrets(value)
        return v[:MAX_EXTRA_STRING] if len(v) > MAX_EXTRA_STRING else v
    if isinstance(value, dict):
        return {str(k): _clip_obj(v, depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clip_obj(v, depth + 1) for v in value[:20]]
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    return str(value)[:200]


class Store:
    def __init__(self, path=None):
        self._lock = threading.Lock()
        self.fallback = False
        self.path = path if path is not None else default_db_path()
        try:
            if self.path != ':memory:':
                parent = os.path.dirname(os.path.abspath(self.path))
                if parent:
                    os.makedirs(parent, exist_ok=True)
            self._conn = sqlite3.connect(self.path, check_same_thread=False)
            self._conn.row_factory = sqlite3.Row
            with self._lock:
                self._conn.executescript(SCHEMA)
                self._conn.commit()
        except (OSError, sqlite3.Error):
            self.path = ':memory:'
            self.fallback = True
            self._conn = sqlite3.connect(':memory:', check_same_thread=False)
            self._conn.row_factory = sqlite3.Row
            with self._lock:
                self._conn.executescript(SCHEMA)
                self._conn.commit()

    def record(self, kind, job_id=None, site='', runner='', code='', status='',
               message='', extra=None, ts=None):
        """Записывает событие; возвращает id строки. Код/тексты редактируются
        и обрезаются здесь, чтобы вызывающий не мог случайно сохранить секрет."""
        code_s = policy.redact_secrets(str(code or ''))[:MAX_CODE_CHARS]
        msg_s = policy.redact_secrets(str(message or ''))[:MAX_TEXT_CHARS]
        extra_s = json.dumps(_clip_obj(extra or {}), ensure_ascii=False)
        with self._lock:
            cur = self._conn.execute(
                'INSERT INTO events(ts, kind, job_id, site, runner, code, status, message, extra)'
                ' VALUES(?,?,?,?,?,?,?,?,?)',
                (float(ts if ts is not None else time.time()), str(kind), job_id,
                 str(site or ''), str(runner or ''), code_s, str(status or ''),
                 msg_s, extra_s))
            self._conn.commit()
            return cur.lastrowid

    @staticmethod
    def _row_to_dict(row):
        extra = {}
        try:
            extra = json.loads(row['extra'] or '{}')
        except (ValueError, TypeError):
            extra = {}
        return {
            'id': row['id'], 'ts': row['ts'], 'kind': row['kind'],
            'job_id': row['job_id'], 'site': row['site'], 'runner': row['runner'],
            'code': row['code'], 'status': row['status'],
            'message': row['message'], 'extra': extra,
        }

    def list_events(self, limit=50, since_id=0):
        """Последние ``limit`` событий в хронологическом порядке."""
        try:
            limit = max(1, min(int(limit), 500))
        except (TypeError, ValueError):
            limit = 50
        with self._lock:
            if since_id:
                rows = self._conn.execute(
                    'SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?',
                    (int(since_id), limit)).fetchall()
            else:
                rows = self._conn.execute(
                    'SELECT * FROM events ORDER BY id DESC LIMIT ?',
                    (limit,)).fetchall()
                rows.reverse()
        return [self._row_to_dict(r) for r in rows]

    def count(self):
        with self._lock:
            row = self._conn.execute('SELECT COUNT(*) AS n FROM events').fetchone()
        return int(row['n']) if row else 0

    def close(self):
        with self._lock:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass
