# TerminalBridge → приложение-компаньон: план и статус

> Постановка (уточнена автором): ИИ — **веб-подписки пользователя** в его браузере
> (ChatGPT/DeepSeek/Claude/Arena/GigaChat…), API-ключи не нужны. Расширение даёт
> этим чатам терминал. «Полноценное приложение» = приложение-компаньон с лентой,
> терминалом, историей и движком автопилота; расширение становится тонким адаптером.
> Превью вида: `preview/index.html`. Диагноз: `docs/DISCUSSION-app.md`.
> ОС в приоритете: **Windows + Linux**.

## Целевая архитектура

```
Вкладка веб-чата (подписка)
  └─ ax-sites.js (адаптер сайта) + panel → нашёл блок / вставил результат
        │  AX_APP_* через background (токен только там)
        ▼
server.py  ── /app (страница приложения), /app/events (SSE), /app/block, /app/state…
  ├─ autopilot.py — ОДИН движок: очередь по одному, состояния,
  │    режимы manual/confirm/full, лимит шагов, loop-guard, дедуп по хэшу, пауза/стоп
  ├─ policy.py    — dangerLevel / redactSecrets / sniffRunner на СЕРВЕРЕ
  │                 (порт из ax-detector.js; браузер больше не точка доверия)
  ├─ store.py     — SQLite: события/история (код и вывод — отредактированные/обрезанные)
  └─ execute() + MCP — существующее ядро без изменений поведения для /run
```

## Фазы

### Фаза 1 — Серверное ядро + приложение (делаем сейчас)
- [x] `server/policy.py`: `danger_level` (hard/soft/None, включая обёртки
      `bash -c "rm -rf /"` и литеральные подписи), `redact_secrets`, `sniff_runner`.
- [x] `server/store.py`: SQLite-журнал событий (`~/.terminal-bridge/app.db`,
      `TERMINALBRIDGE_APP_DB` перекрывает; `:memory:` в тестах).
- [x] `server/autopilot.py`: `AutopilotEngine`
  - состояния: `queued → waiting_approval → executing → done|skipped|blocked|error|duplicate`
  - режимы: `manual` (всегда ждать), `confirm` (ждать только hard), `full` (hard — всё равно ждать: инвариант безопасности)
  - ручной запуск из приложения (`source=app`): hard — ждать, остальное сразу
  - дедуп по хэшу блока (окно 60 с, только для source=extension), loop-guard
    (3 одинаковых подряд → пропуск), лимит авто-шагов на сессию (10)
  - пауза (воркер ждёт), стоп (очередь + ожидающие подтверждения + abort текущего процесса)
  - подписка на события (SSE), `state()` для UI
  - MCP-блоки: через `mcp_caller` (тот же `Registry.call`), неизвестный инструмент — hard
- [x] `server/server.py`: эндпоинты `/app`, `/app/state`, `/app/history`,
      `/app/events` (SSE), `/app/block`, `/app/jobs/<id>`, `/app/approve`,
      `/app/mode`, `/app/pause`, `/app/stop`. Токен страницы: встраивается в
      отдаваемый `/app` HTML ТОЛЬКО для собственного origin сервера или запроса
      без Origin; чужой localhost-origin получает страницу без токена (иначе
      любой локальный сайт вытащил бы секрет fetch'ем — /ax-token это запрещает).
- [x] `server/app.html`: настоящее приложение — лента (история+SSE), шкала состояний,
      карточка подтверждения, режимы автопилота, пауза/стоп, ручной терминал,
      вставка execute-блока, статус сервера.
- [x] Тесты: `tests/test_app_engine.py` (policy/autopilot/store), HTTP-тесты в `tests/test_server.py`
      (эндпоинты /app*, токен, SSE — smoke). Существующие 152 Python + JS-сьюты зелёные.

Критерий готовности фазы 1: `python server/server.py`, открыть `http://127.0.0.1:8765/app`,
ввести `git status` в терминале → вывод, запись в ленте и в SQLite; `rm -rf /` → карточка
подтверждения; вставить execute-python блок → выполнился python-раннером (снифф на сервере).

### Фаза 2 — Тонкие адаптеры расширения (частично сейчас, остаток — следующей итерацией)
- [x] `extension/ax-sites.js` (UMD, как ax-detector): реестр адаптеров по хосту
      (deepseek/chatgpt/claude/arena/gigachat/yandex copilot/…), селекторы кнопки Stop
      и стриминга на сайт, `adapterForHost()`, `isGenerationActive()` через адаптер (ax-core).
- [x] `AXDetector.blockHash()`: панель маркируется хэшем содержимого
      (`dataset.axHash` в `content.js`) — отпечаток для серверного дедупа при
      делегировании. Сами панели НЕ подавляются по хэшу: перерисованный
      React-ом `<pre>` должен получить свою кнопку, а сирот чистит существующая
      логика `scan` (регрессию это ловил panel-autopilot test[5] — подавление убрали).
- [x] Background: прокси `AX_APP_BLOCK/JOB/STATE/APPROVE/MODE/PAUSE` (токен/maskResult как у MCP).
- [ ] Панель делегирует автозапуск движку (`AX_APP_BLOCK` → поллинг `/app/jobs` → вставка),
      старый таймерный автопилот в `ax-panel.js` вырезается. **Отдельная итерация**: затрагивает
      `panel-autopilot.test.js`; делать после подтверждения фазы 1 на живом сервере.
- [ ] Фикстуры реального HTML каждого чата (DeepSeek/ChatGPT/Claude/Arena/Giga) в тесты.
- [ ] Попап: кнопка «Открыть приложение» (`/app`).

### Фаза 3 — Десктоп (Windows/Linux)
- [ ] Tauri-обёртка: тот же `app.html` + `server.py` как sidecar, автозапуск, трей.
- [ ] Иконка/подпись, автообновление — по остаточному принципу.

### Вне scope пока
- Встроенные веб-чаты внутри приложения (webview-логины/Google блокируют — см. DISCUSSION).
- Ачивки/кото-режим/стили панелей в приложении (вернуть позже, если захочется).
- macOS в первую очередь (Windows + Linux — приоритет автора).

## Проверка (каждая фаза)
```bash
python3 -m unittest discover -s tests -p "test_*.py"   # было: 152 OK
cd tests && npm test                                    # все JS-сьюты OK
python3 server/server.py & curl http://127.0.0.1:8765/app/state  # живой смоук
```
