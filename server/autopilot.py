#!/usr/bin/env python3
"""Автопилот-движок приложения: ОДИН автомат вместо таймеров в панелях расширения.

Зачем: старый автопилот в ax-panel.js был распределён по MutationObserver,
панелям, очереди и таймерам — отсюда гонки (дубли, потерянные запуски, старт
посреди стриминга). Здесь состояние одно, на сервере, а страница/расширение —
тонкие клиенты, подписанные на события (SSE) или поллящие джобы.

Цикл джоба:  queued → waiting_approval → executing → done|skipped|blocked|error
Режимы:
  manual  — extension-блок всегда ждёт явного подтверждения;
  confirm — ждёт только hard-опасность (soft проходит с отметкой);
  full    — БЕЗ ОГРАНИЧЕНИЙ по явному выбору пользователя: все блоки, включая
            hard, выполняются сами; нет лимита шагов и loop-guard. Включается
            только с подтверждением (ack=True). Пауза и «Стоп» работают.
Ручной запуск из приложения (source='app'): hard ждёт подтверждения,
остальное — сразу (пользователь сам ввёл команду).

Защиты: дедуп по хэшу блока (окно, только source='extension'), loop-guard
(одинаковая команда N раз подряд → пропуск), лимит авто-шагов на сессию,
последовательное выполнение (один воркер — порядок гарантирован).
"""
import json
import queue
import re
import threading
import time

import policy
import store as store_mod

VALID_RUNNERS = ('shell', 'python', 'node', 'powershell', 'mcp')
VALID_MODES = ('manual', 'confirm', 'full')
TERMINAL_STATUSES = ('done', 'skipped', 'blocked', 'error')
ACTIVE_STATUSES = ('queued', 'waiting_approval', 'executing')
MAX_RETAINED_JOBS = 200


def parse_mcp_block(code):
    """Разбирает execute-mcp блок: JSON {server, tool, arguments?}.
    Порт серверной части AX.parseMcpBlock (без prototype-защит — это JSON,
    а не JS-объект; проверку ключей делает вызывающий/сервер)."""
    text = str(code or '').strip()
    if text.startswith('```'):
        lines = text.splitlines()
        if lines and lines[0].startswith('```'):
            lines = lines[1:]
        if lines and lines[-1].strip().startswith('```'):
            lines = lines[:-1]
        text = '\n'.join(lines).strip()
    try:
        data = json.loads(text)
    except (ValueError, TypeError) as e:
        raise ValueError('execute-mcp: невалидный JSON: %s' % e)
    if not isinstance(data, dict):
        raise ValueError('execute-mcp: ожидается JSON-объект {server, tool, arguments}')
    server = str(data.get('server') or '').strip()
    tool = str(data.get('tool') or '').strip()
    if not server or not tool:
        raise ValueError('execute-mcp: нужны поля server и tool')
    arguments = data.get('arguments', {})
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise ValueError('execute-mcp: arguments должен быть объектом')
    for bad in ('__proto__', 'constructor', 'prototype'):
        if bad in arguments:
            raise ValueError('execute-mcp: запрещённый ключ в arguments: %s' % bad)
    return server, tool, arguments


def _public(job):
    if job is None:
        return None
    return {k: v for k, v in job.items() if not k.startswith('_')}


class AutopilotEngine:
    OUT_QUEUE_TTL = 45.0  # сек: queued без вкладки чата → failed

    def __init__(self, executor, store=None, mcp_caller=None, abort_fn=None,
                 max_steps=10, dedup_window=60.0, loop_limit=3,
                 approval_timeout=0, start_worker=True, clock=None):
        """executor(payload)->result как server.execute. mcp_caller(server,
        tool, arguments, timeout)->result-dict. abort_fn(run_id)->bool."""
        self._executor = executor
        self._mcp_caller = mcp_caller
        self._abort_fn = abort_fn
        self.store = store if store is not None else store_mod.Store(':memory:')
        self.max_steps = max(1, int(max_steps))
        self.dedup_window = float(dedup_window)
        self.loop_limit = max(1, int(loop_limit))
        self.approval_timeout = float(approval_timeout or 0)
        self._clock = clock or time.time

        self._lock = threading.RLock()
        self._jobs = {}          # id -> job dict (внутренний, с _-ключами)
        self._order = []         # ids в порядке подачи
        self._queue = queue.Queue()
        self._seq = 0
        self._event_seq = 0
        self._mode = 'confirm'
        self._paused = False
        self._generation = 0
        self._session_steps = {}
        self._loop_key = None
        self._loop_streak = 0
        self._counters = {'submitted': 0, 'duplicate': 0, 'done': 0,
                          'skipped': 0, 'blocked': 0, 'error': 0}
        self._subscribers = []
        self._mirrors = {}       # mirror_id -> хэш последнего текста (дедуп стрима)
        self._outgoing = []      # исходящие в веб-чат: {id,text,site,status,error,ts,claimed_at}
        self._out_seq = 0
        self._worker = None
        if start_worker:
            self._worker = threading.Thread(target=self._worker_loop,
                                            name='autopilot-engine', daemon=True)
            self._worker.start()

    # ---------------------------------------------------------------- events
    def subscribe(self):
        q = queue.Queue(maxsize=1000)
        with self._lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q):
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def _emit(self, kind, job=None, message='', extra=None, code='', site=''):
        ev = {
            'kind': kind,
            'job_id': job['id'] if job else None,
            'site': site or (job or {}).get('site', ''),
            'runner': (job or {}).get('runner', ''),
            'status': (job or {}).get('status', ''),
            'code': code or (job or {}).get('code', ''),
            'message': message,
            'extra': extra or {},
        }
        try:
            ev['id'] = self.store.record(
                kind, job_id=ev['job_id'], site=ev['site'], runner=ev['runner'],
                code=ev['code'], status=ev['status'], message=message,
                extra=ev['extra'], ts=self._clock())
        except Exception:
            self._event_seq += 1
            ev['id'] = self._event_seq
        ev['ts'] = self._clock()
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(dict(ev))
            except queue.Full:
                pass
        return ev

    # ---------------------------------------------------------------- submit
    def submit(self, payload):
        payload = payload or {}
        code_raw = payload.get('code', payload.get('command', ''))
        if not isinstance(code_raw, str) or not policy.normalize_whitespace(code_raw).strip( ):
            raise ValueError('empty code')
        code = policy.normalize_whitespace(code_raw).strip()
        runner_req = str(payload.get('runner') or 'shell').strip().lower()
        if runner_req not in VALID_RUNNERS:
            raise ValueError('unknown runner: %s' % runner_req)
        source = str(payload.get('source') or 'extension').strip() or 'extension'
        session_id = str(payload.get('session_id') or 'default').strip() or 'default'
        site = str(payload.get('site') or '').strip()

        # Снифф только для «голого» shell: расширение так уже делает, а для
        # приложения/ручной вставки это единственный шанс выбрать python/ps.
        sniffed = False
        runner = runner_req
        if runner == 'shell':
            sn = policy.sniff_runner(code)
            if sn:
                runner, sniffed = sn, True

        if runner == 'mcp':
            # Битый JSON/поля — ошибка сразу, а не запрос на одобрение hard.
            parse_mcp_block(code)
        danger = (policy.mcp_block_danger(code) if runner == 'mcp'
                  else policy.danger_level(code))
        digest = policy.block_hash(code, runner)

        with self._lock:
            self._seq += 1
            job_id = 'job-%d' % self._seq
            # Дедуп: только для extension-блоков и только пока предыдущий
            # одинаковый жив или недавно успешно выполнился.
            if source == 'extension' and self.dedup_window > 0:
                for prev_id in reversed(self._order):
                    prev = self._jobs.get(prev_id)
                    if not prev or prev.get('hash') != digest:
                        continue
                    ps = prev.get('status')
                    fresh = (self._clock() - (prev.get('finished_at') or prev.get('created_at') or 0)
                             <= self.dedup_window)
                    if ps in ACTIVE_STATUSES or (ps == 'done' and fresh):
                        self._counters['duplicate'] += 1
                        dup = _public(prev)
                        dup['duplicate'] = True
                        dup['duplicate_of'] = prev['id']
                        emit_job = prev
                        break
                else:
                    dup = None
                if dup:
                    self._emit('job_duplicate', emit_job,
                               'повторный блок отклонён: уже %s (хэш %s)' % (emit_job['status'], digest))
                    return dup

            job = {
                'id': job_id,
                'hash': digest,
                'site': site,
                'runner': runner,
                'requested_runner': runner_req,
                'sniffed': sniffed,
                'danger': danger,
                'source': source,
                'session_id': session_id,
                'cwd': str(payload.get('cwd') or '').strip(),
                'timeout': payload.get('timeout'),
                'lang': str(payload.get('lang') or '').strip(),
                'code': policy.redact_secrets(code),
                'status': 'queued',
                'reason': '',
                'created_at': self._clock(),
                'started_at': None,
                'finished_at': None,
                'run_id': None,
                'result': None,
                'duplicate': False,
                '_raw_code': code,
                '_approve_event': threading.Event(),
                '_approved': None,
                '_generation': self._generation,
            }
            self._jobs[job_id] = job
            self._order.append(job_id)
            self._counters['submitted'] += 1
            # Удерживаем память: старые джобы вычищаем (история — в SQLite).
            while len(self._order) > MAX_RETAINED_JOBS:
                old = self._order.pop(0)
                self._jobs.pop(old, None)
            out = _public(job)

        self._emit('job_queued', job,
                   'блок принят%s · danger=%s' % (' (снифф → ' + runner + ')' if sniffed else '', danger or 'none'))
        self._queue.put(job_id)
        return out

    # ---------------------------------------------------------------- queries
    def get_job(self, job_id):
        with self._lock:
            return _public(self._jobs.get(str(job_id)))

    def list_jobs(self, limit=20):
        with self._lock:
            ids = self._order[-max(1, int(limit)):]
            return [_public(self._jobs[i]) for i in ids if i in self._jobs]

    def state(self):
        self._expire_outgoing()
        with self._lock:
            waiting = None
            current = None
            active = 0
            for jid in self._order:
                j = self._jobs.get(jid)
                if not j:
                    continue
                if j['status'] in ACTIVE_STATUSES:
                    active += 1
                if j['status'] == 'waiting_approval' and waiting is None:
                    waiting = _public(j)
                if j['status'] == 'executing' and current is None:
                    current = _public(j)
            return {
                'mode': self._mode,
                'unrestricted': self._mode == 'full',
                'max_steps': self.max_steps,
                'paused': self._paused,
                'active': active,
                'waiting': waiting,
                'executing': current,
                'steps': self._session_steps.get('default', 0),
                'session_steps': dict(self._session_steps),
                'counters': dict(self._counters),
                'loop_streak': self._loop_streak,
            }

    # ---------------------------------------------------------------- control
    def set_mode(self, mode, max_steps=None, ack=False):
        mode = str(mode or '').strip()
        if mode not in VALID_MODES:
            raise ValueError('unknown mode: %s (ожидается manual|confirm|full)' % mode)
        if mode == 'full' and ack is not True:
            raise ValueError('режим «Полный» без ограничений требует подтверждения (ack=true)')
        with self._lock:
            self._mode = mode
            if max_steps is not None:
                self.max_steps = max(1, int(max_steps))
            self._session_steps.clear()
            self._loop_key, self._loop_streak = None, 0
            cur_mode, cur_max = self._mode, self.max_steps
        self._emit('mode_changed', None,
                   'режим автопилота: %s · %s (счётчики сброшены)' % (
                       cur_mode, 'без ограничений' if cur_mode == 'full' else 'лимит шагов %d' % cur_max))
        return self.state()

    def set_paused(self, paused):
        with self._lock:
            self._paused = bool(paused)
            val = self._paused
        self._emit('paused' if val else 'resumed', None,
                   'автопилот на паузе' if val else 'автопилот продолжен')
        return self.state()

    def approve(self, job_id, approved=True):
        with self._lock:
            job = self._jobs.get(str(job_id))
            if not job or job['status'] != 'waiting_approval':
                return False
            job['_approved'] = bool(approved)
            ev = job['_approve_event']
        ev.set()
        return True

    def stop(self):
        """Отменяет очередь и ожидающие подтверждения, прерывает текущий процесс.
        Идущая команда на сервере рвётся через abort_fn(run_id)."""
        cancelled = 0
        aborted = False
        with self._lock:
            self._generation += 1
            self._paused = False
            gen = self._generation
            waiting = [self._jobs[i] for i in self._order
                       if i in self._jobs and self._jobs[i]['status'] == 'waiting_approval']
            executing = [self._jobs[i] for i in self._order
                         if i in self._jobs and self._jobs[i]['status'] == 'executing']
        for job in waiting:
            job['_approved'] = False
            job['_approve_event'].set()
        for job in executing:
            if self._abort_fn and job.get('run_id'):
                try:
                    aborted = bool(self._abort_fn(job['run_id'])) or aborted
                except Exception:
                    pass
        # Очередь: выгребаем pending и помечаем skipped/cancelled.
        pending = []
        while True:
            try:
                pending.append(self._queue.get_nowait())
            except queue.Empty:
                break
        with self._lock:
            for jid in pending:
                job = self._jobs.get(jid)
                if job and job['status'] == 'queued' and job.get('_generation') == gen - 1:
                    job['status'] = 'skipped'
                    job['reason'] = 'cancelled'
                    job['finished_at'] = self._clock()
                    self._counters['skipped'] += 1
                    cancelled += 1
                    self._emit('job_finished', job, 'отменён остановкой автопилота')
        self._emit('stopped', None,
                   'автопилот остановлен: отменено в очереди %d%s' % (cancelled, ', текущий процесс прерван' if aborted else ''))
        return {'cancelled': cancelled, 'aborted': aborted, 'generation': gen}

    # ------------------------------------------------------- зеркалирование
    def mirror_message(self, site, role, text, mirror_id=None, streaming=False):
        """Сообщение из вкладки веб-чата (DeepSeek и др.) в наш чат.

        Расширение шлёт сюда текст по мере стриминга: один и тот же
        mirror_id обновляет один баббл в приложении, а не плодит дубли.
        Точный повтор текста дедупится по хэшу и событие не эмитится."""
        role = str(role or 'assistant').strip().lower()
        if role not in ('user', 'assistant', 'system'):
            raise ValueError('unknown mirror role: %s' % role)
        raw = str(text or '')
        if not raw.strip():
            raise ValueError('empty mirror text')
        site = str(site or '').strip()
        digest = policy.block_hash(raw, role)
        mid = str(mirror_id or '').strip() or (
            'srv-' + policy.block_hash(raw[:160], (site + '|' + role)))
        with self._lock:
            if self._mirrors.get(mid) == digest:
                return {'mirror_id': mid, 'duplicate': True, 'changed': False}
            self._mirrors[mid] = digest
            while len(self._mirrors) > 500:
                self._mirrors.pop(next(iter(self._mirrors)))
        text_redacted = policy.redact_secrets(raw)[:4000]
        ev = self._emit('mirror_message', None, message='', code=text_redacted,
                        site=site,
                        extra={'mirror_id': mid, 'role': role,
                               'text': text_redacted, 'streaming': bool(streaming)})
        return {'mirror_id': mid, 'duplicate': False, 'changed': True,
                'event_id': ev.get('id')}

    def record_execution(self, payload, result):
        """Зеркалит выполнение из вкладки веб-чата (старый путь /run) в ленту
        приложения: панель в DeepSeek выполнила команду — наш чат показывает
        карточку результата. Вызывается только для payload с ax_source."""
        if not isinstance(result, dict):
            return None
        payload = payload or {}
        code = str(payload.get('command') or '')
        if not code.strip():
            return None
        site = str(payload.get('ax_site') or payload.get('site') or '').strip()
        if result.get('blocked'):
            msg = 'заблокировано в веб-чате: %s' % (result.get('error') or 'blocked')
        elif result.get('ok'):
            msg = 'выполнено в веб-чате · exit=%s' % result.get('exit_code')
        else:
            msg = 'ошибка запуска в веб-чате: %s' % (result.get('error') or 'см. результат')
        code_redacted = policy.redact_secrets(code)
        extra = {
            'site': site,
            'runner': result.get('runner') or payload.get('runner') or 'shell',
            'code': code_redacted,
            'exit_code': result.get('exit_code'),
            'duration_ms': result.get('duration_ms'),
            'cwd': result.get('cwd'),
            'ok': bool(result.get('ok')),
            'executed': bool(result.get('executed')),
            'blocked': bool(result.get('blocked')),
            'stdout': str(result.get('stdout') or '')[:2000],
            'stderr': str(result.get('stderr') or '')[:2000],
            'error': str(result.get('error') or '')[:500],
        }
        return self._emit('execution_result', None, message=msg, extra=extra,
                          code=code_redacted, site=site)

    # ---------------------------------------------- исходящие в веб-чат
    # Обратное направление зеркала: пользователь пишет в НАШЕМ чате, сообщение
    # кладётся в очередь, content-script вкладки веб-чата забирает его
    # (claim в pending_outgoing), вставляет в поле ввода сайта и жмёт
    # отправку — вкладку руками трогать не нужно. Ответ веб-чата приходит
    # обратно обычным mirror_message.
    @staticmethod
    def _site_matches(msg_site, want):
        a = str(msg_site or '').strip().lower()
        b = str(want or '').strip().lower()
        if not a or not b:
            return True
        if a == b:
            return True
        # 'deepseek' нужно матчить с 'chat.deepseek.com' и наоборот
        return a in b or b in a

    def enqueue_outgoing(self, text, site='deepseek'):
        raw = str(text or '')
        if not raw.strip():
            raise ValueError('empty outgoing text')
        site = str(site or 'deepseek').strip() or 'deepseek'
        text_redacted = policy.redact_secrets(raw)[:4000]
        with self._lock:
            self._out_seq += 1
            msg = {'id': 'out-%d-%d' % (self._out_seq, int(self._clock())),
                   'text': text_redacted, 'site': site, 'status': 'queued',
                   'error': '', 'ts': self._clock(), 'claimed_at': 0}
            self._outgoing.append(msg)
            public = {k: msg[k] for k in ('id', 'text', 'site', 'status', 'error', 'ts')}
        self._emit('outgoing_message', None, message='', code=text_redacted,
                   site=site, extra={'out_id': msg['id'], 'text': text_redacted,
                                     'site': site, 'status': 'queued'})
        return public

    def _expire_outgoing(self, now=None):
        """queued старше OUT_QUEUE_TTL → failed (нет вкладки чата). Вызывается
        и из state() (приложение опрашивает его), и из pending_outgoing."""
        if self.OUT_QUEUE_TTL <= 0:
            return
        now = self._clock() if now is None else now
        expired = []
        with self._lock:
            for m in self._outgoing:
                if m['status'] == 'queued' and now - m.get('ts', now) > self.OUT_QUEUE_TTL:
                    m['status'] = 'failed'
                    m['error'] = 'нет открытой вкладки веб-чата (сообщение не отправлено)'
                    expired.append(m)
        for m in expired:
            self._emit('outgoing_status', None, message=m['error'], site=m['site'],
                       extra={'out_id': m['id'], 'status': 'failed',
                              'site': m['site'], 'error': m['error']})

    def pending_outgoing(self, site=None, limit=5):
        """Сообщения, ждущие отправки во вкладку веб-чата (фильтр по сайту).

        Забранные помечаются claimed (атомарно под локом — две вкладки одного
        сайта не отправят одно сообщение дважды); claimed старше 60 с
        возвращается в queued, если расширение умерло между claim и done."""
        now = self._clock()
        taken = []
        self._expire_outgoing(now)
        with self._lock:
            for m in self._outgoing:
                if m['status'] == 'claimed' and now - m.get('claimed_at', 0) > 60:
                    m['status'] = 'queued'
                if m['status'] != 'queued':
                    continue
                if not self._site_matches(m['site'], site):
                    continue
                m['status'] = 'claimed'
                m['claimed_at'] = now
                taken.append({'id': m['id'], 'text': m['text'], 'site': m['site']})
                if len(taken) >= max(1, int(limit)):
                    break
            # кап истории очереди: старые финальные записи не копим бесконечно
            finals = [m for m in self._outgoing if m['status'] in ('sent', 'failed')]
            if len(finals) > 200:
                drop = {id(m) for m in finals[:len(finals) - 200]}
                self._outgoing = [m for m in self._outgoing if id(m) not in drop]
        for m in taken:
            self._emit('outgoing_status', None,
                       message='отправляется во вкладку %s…' % m['site'],
                       site=m['site'],
                       extra={'out_id': m['id'], 'status': 'claimed',
                              'site': m['site'], 'error': ''})
        return taken

    def complete_outgoing(self, out_id, ok, error=''):
        out_id = str(out_id or '').strip()
        if not out_id:
            return None
        found = None
        with self._lock:
            for m in self._outgoing:
                if m['id'] == out_id:
                    found = m
                    break
            if found is None:
                return None
            if found['status'] in ('sent', 'failed'):
                return {k: found[k] for k in ('id', 'text', 'site', 'status', 'error', 'ts')}
            found['status'] = 'sent' if ok else 'failed'
            found['error'] = str(error or '')[:300]
            public = {k: found[k] for k in ('id', 'text', 'site', 'status', 'error', 'ts')}
        msg = ('отправлено во вкладку %s' % public['site']) if ok else \
            ('не отправлено во вкладку %s: %s' % (public['site'], public['error'] or 'ошибка'))
        self._emit('outgoing_status', None, message=msg, site=public['site'],
                   extra={'out_id': public['id'], 'status': public['status'],
                          'site': public['site'], 'error': public['error']})
        return public

    # ---------------------------------------------------------------- worker
    def _needs_approval(self, job):
        with self._lock:
            mode = self._mode
        if mode == 'full':
            # Полный режим: без ограничений, включая hard (явный выбор пользователя).
            return False
        if job.get('danger') == 'hard':
            return True
        if job.get('source') == 'app':
            return False
        return mode == 'manual'

    def _worker_loop(self):
        while True:
            try:
                job_id = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                self._process(job_id)
            except Exception as e:  # воркер не должен умирать никогда
                try:
                    with self._lock:
                        job = self._jobs.get(job_id)
                    if job and job['status'] not in TERMINAL_STATUSES:
                        job['status'] = 'error'
                        job['reason'] = 'engine_error'
                        job['finished_at'] = self._clock()
                        self._emit('job_finished', job, 'ошибка движка: %s' % e)
                except Exception:
                    pass

    def _wait_while_paused(self, job):
        while True:
            with self._lock:
                paused, gen = self._paused, self._generation
            if job.get('_generation') != gen:
                return False
            if not paused:
                return True
            time.sleep(0.05)

    def _finish(self, job, status, reason, result=None, message=''):
        with self._lock:
            job['status'] = status
            job['reason'] = reason
            job['finished_at'] = self._clock()
            if result is not None:
                job['result'] = result
            self._counters[status if status in self._counters else 'error'] = \
                self._counters.get(status, 0) + 1
        extra = {}
        if isinstance(result, dict):
            extra = {k: result.get(k) for k in
                     ('ok', 'executed', 'exit_code', 'duration_ms', 'blocked', 'timed_out', 'cwd')
                     if k in result}
            if isinstance(result.get('stdout'), str):
                extra['stdout'] = result['stdout'][:2000]
            if isinstance(result.get('stderr'), str):
                extra['stderr'] = result['stderr'][:2000]
            if result.get('error'):
                extra['error'] = str(result['error'])[:500]
        self._emit('job_finished', job, message or ('статус: %s%s' % (status, (' · ' + reason) if reason else '')), extra)
        return _public(job)

    def _process(self, job_id):
        with self._lock:
            job = self._jobs.get(job_id)
        if not job or job['status'] != 'queued':
            return
        if not self._wait_while_paused(job):
            self._finish(job, 'skipped', 'cancelled',
                         message='отменено остановкой автопилота')
            return

        is_auto = job.get('source') == 'extension'
        with self._lock:
            unrestricted = self._mode == 'full'
        # Loop-guard и лимит шагов — только для автозапуска из расширения и
        # не в режиме «Полный» (там ограничений нет по выбору пользователя).
        if is_auto and not unrestricted:
            key = policy.normalize_for_loop(job['_raw_code']) + '|' + job['runner']
            with self._lock:
                if key == self._loop_key:
                    self._loop_streak += 1
                else:
                    self._loop_key, self._loop_streak = key, 1
                streak = self._loop_streak
            if streak > self.loop_limit:
                self._finish(job, 'skipped', 'loop_guard',
                             message='loop-guard: одна и та же команда %d раз подряд — пропуск' % streak)
                return
            with self._lock:
                steps = self._session_steps.get(job['session_id'], 0)
            if steps >= self.max_steps:
                self._finish(job, 'skipped', 'step_limit',
                             message='лимит шагов автопилота (%d) на сессию исчерпан' % self.max_steps)
                return

        if self._needs_approval(job):
            with self._lock:
                job['status'] = 'waiting_approval'
            self._emit('waiting_approval', job,
                       'нужно подтверждение: danger=%s · mode=%s' % (job.get('danger') or 'none', self._mode))
            if self.approval_timeout > 0:
                got = job['_approve_event'].wait(timeout=self.approval_timeout)
                if not got:
                    self._finish(job, 'skipped', 'approval_timeout',
                                 message='подтверждение не получено за %.0f с' % self.approval_timeout)
                    return
            else:
                job['_approve_event'].wait()
            if job.get('_generation') != self._generation or not job.get('_approved'):
                self._finish(job, 'skipped', 'rejected',
                             message='отклонено пользователем или остановлено')
                return
            self._emit('approval_granted', job, 'подтверждено пользователем')

        if not self._wait_while_paused(job):
            self._finish(job, 'skipped', 'cancelled',
                         message='отменено остановкой автопилота')
            return
        # Джоб мог быть отменён stop()'ом, пока ждали паузу/подтверждение.
        with self._lock:
            if job['status'] not in ('queued', 'waiting_approval'):
                return
            job['status'] = 'executing'
            job['started_at'] = self._clock()
            job['run_id'] = 'app-' + job['id']
            if is_auto:
                self._session_steps[job['session_id']] = \
                    self._session_steps.get(job['session_id'], 0) + 1
        self._emit('executing', job, 'выполнение на сервере · run_id=%s' % job['run_id'])

        code = job['_raw_code']
        try:
            if job['runner'] == 'mcp':
                result = self._run_mcp(job, code)
            else:
                payload = {
                    'command': code,
                    'runner': job['runner'],
                    'run_id': job['run_id'],
                }
                if job.get('timeout'):
                    payload['timeout'] = job['timeout']
                if job.get('cwd'):
                    payload['cwd'] = job['cwd']
                result = self._executor(payload)
        except Exception as e:
            result = {'ok': False, 'executed': False, 'error': str(e)}

        if not isinstance(result, dict):
            result = {'ok': False, 'executed': False, 'error': 'executor returned non-dict result'}
        if result.get('aborted'):
            # Остановлено пользователем (Stop): не «выполнено», а пропущено.
            self._finish(job, 'skipped', 'stopped', result,
                         message='остановлено пользователем · exit=%s' % result.get('exit_code'))
        elif result.get('blocked'):
            self._finish(job, 'blocked', 'blocked', result,
                         message='заблокировано сервером: %s' % (result.get('error') or 'blocked'))
        elif result.get('ok'):
            self._finish(job, 'done', '', result,
                         message='выполнено · exit=%s' % result.get('exit_code'))
        else:
            self._finish(job, 'error', str(result.get('error') or 'error')[:200], result,
                         message='ошибка запуска: %s' % (result.get('error') or 'см. результат'))

    def _run_mcp(self, job, code):
        if self._mcp_caller is None:
            return {'ok': False, 'executed': False, 'blocked': True,
                    'error': 'MCP-исполнитель недоступен в движке (нужен --mcp на сервере)'}
        try:
            server_name, tool, arguments = parse_mcp_block(code)
        except ValueError as e:
            return {'ok': False, 'executed': False, 'error': str(e)}
        timeout = None
        if job.get('timeout'):
            try:
                timeout = float(job['timeout'])
            except (TypeError, ValueError):
                timeout = None
        result = self._mcp_caller(server_name, tool, arguments, timeout)
        if isinstance(result, dict) and 'executed' not in result:
            result = dict(result)
            result.setdefault('executed', True)
        return result
