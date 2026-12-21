#!/usr/bin/env python3
"""Политика безопасности на СЕРВЕРЕ: уровень опасности, маскирование секретов,
сниффер раннера, хэш блока.

Порт чистой логики из extension/ax-detector.js (dangerLevel / redactSecrets /
sniffRunner). Смысл переноса: раньше проверка опасности жила в браузере, а
точкой доверия должен быть сервер — его нельзя подменить скриптом страницы
чата. Семантика уровней — как в расширении:

* ``hard`` — необратимое/разрушительное: автопилот не запускает никогда,
  всегда явное подтверждение человека (даже в режиме «полный авто»).
* ``soft`` — динамическое выполнение (eval/exec/IEX): подсветка, автопилот
  проходит, но в ручном подтверждении виден.
* ``None`` — ничего подозрительного.

Модуль без зависимостей (только re/hashlib) — тестируется отдельно.
"""
import hashlib
import re

# --------------------------------------------------------------------------
# Нормализация пробелов (та же, что в server.normalize_whitespace /
# ax-detector.normalizeWhitespace): NBSP и невидимые модификаторы.
# --------------------------------------------------------------------------
_UNICODE_SPACES_RE = re.compile(
    '[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]')
_ZERO_WIDTH_RE = re.compile('[\u200b-\u200d\u2060\ufeff]')


def normalize_whitespace(text):
    if not text:
        return text
    return _ZERO_WIDTH_RE.sub('', _UNICODE_SPACES_RE.sub(' ', str(text)))


# --------------------------------------------------------------------------
# Опасные паттерны (порт DANGER_HARD / DANGER_SOFT из ax-detector.js)
# --------------------------------------------------------------------------
def _c(pat):
    return re.compile(pat, re.IGNORECASE)


DANGER_HARD = [_c(p) for p in (
    r':\(\)\s*\{\s*:\|:\s*&\s*\}',
    r'\bmkfs\b', r'\bdd\s+if=', r'\bshutdown\b', r'\breboot\b',
    r'\bformat\s+[a-z]:', r'\bdel\s+/[fs]', r'\brd\s+/s',
    r'\bsudo\b', r'\bchmod\s+-R\s+777\b',
    r'\bcurl\b.*\|\s*(bash|sh)\b', r'\bwget\b.*\|\s*(bash|sh)\b',
    r'\bgit\s+push\b.*--force', r'\bgit\s+push\b.*\s-f\b',
    r'\bnpm\s+publish\b',
    r'\bDROP\s+(TABLE|DATABASE)\b', r'\bTRUNCATE\s+TABLE\b',
    r'\bwhile\s+true\s*;\s*do\s+', r'\bfor\s*\(\s*;\s*;\s*\)',
    r'\bhalt\b', r'\bpoweroff\b', r'\bdoas\b',
)]

DANGER_SOFT = [_c(p) for p in (
    r'\beval\s*\(', r'\bexec\s*\(', r'\bInvoke[\s-]*Expression\b',
)]

# Подписи вне кавычек (BARE_SIGNATURES)
BARE_SIGNATURES = [_c(p) for p in (
    r':\(\)\s*\{\s*:\|:\s*&\s*\}',
    r'\bInvoke[\s-]*Expression\b',
    r'\bFormat-Volume\b', r'\bClear-Disk\b', r'\bInitialize-Disk\b',
    r'\bdiskpart\b',
    r'\bgit\s+clean\b[^\n]*(-[a-z]*f[a-z]*d|-[a-z]*d[a-z]*f)',
    r'\bgit\s+reset\s+--hard\b',
    r'\breg\s+delete\b', r'\bbcdedit\b',
    r'\bvssadmin\s+delete\s+shadows\b',
    r'\bcipher\s+/w\b',
    r'\btaskkill\b[^\n]*/f\b',
    r'\bnpm\s+publish\b',
    r'\bgit\s+push\b[^\n]*(--force\b|\s-f\b)',
    r'\b(shutdown|poweroff|halt|reboot|doas)\b',
    r'\bmkfs(\.\w+)?\b',
    r'\bdd\s+if=',
    r'\bDROP\s+(TABLE|DATABASE)\b',
    r'\bTRUNCATE\s+TABLE\b',
    r'\bwhile\s+true\s*;\s*do\s+',
    r'\bfor\s*\(\s*;\s*;\s*\)',
    r'\bchmod\s+-R\s+777\b',
    r'\b(Stop-Computer|Restart-Computer)\b',
)]

_CMD_BOUNDARY = r'(?:^|[;&|]\s*|&&\s*|\|\|\s*|\n\s*)'
COMMAND_SIGNATURES = [_c(p) for p in (
    _CMD_BOUNDARY + r'Remove-Item\b[^\n]*?(?:-Recurse\b|-r\b)',
    _CMD_BOUNDARY + r'(?:rd|rmdir)\b[^\n]{0,24}?(?:/[a-z]+\s+)*[A-Za-z]:[\\/]',
    _CMD_BOUNDARY + r'del\b[^\n]{0,24}?(?:/[a-z]+\s+)*[A-Za-z]:[\\/]',
    _CMD_BOUNDARY + r'(?:bash|sh|zsh|dash|ksh)\s+-c\b',
)]

# (regex команды, требует ли флага -r/-f)
CMDS_WITH_ARGS = [
    (_c(r'\brm\b\s+(-[a-z]+\s+)*'), True),
    (_c(r'\brd\b\s*(/[a-z]+\s*)*'), False),
    (_c(r'\brmdir\b\s*(/[a-z]+\s*)*'), False),
    (_c(r'\bdel\b\s*(/[a-z]+\s*)*'), False),
    (_c(r'\bRemove-Item\b\s+'), False),
]

SYS_ROOT_PATH = re.compile(
    r'^(?:[\\/~]|\*'
    r'|/+(?:etc|usr|bin|sbin|lib|boot|dev|proc|sys|var|opt|srv|root|home|System|Applications|Library|Users|Volumes)(?:/|$)'
    r'|[A-Za-z]:[\\/]?(?:Windows|Program Files(?: \(x86\))?|Users)?[\\/]?$'
    r'|\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|\$env:USERPROFILE)$',
    re.IGNORECASE)

DANGEROUS_ARGS = [_c(p) for p in (
    r'^\s*[\/~*]', r'^\s*/\*', r'^\s*\*',
    r'^\s*\$HOME\b', r'^\s*\$\{?HOME\}?', r'^\s*%USERPROFILE%',
    r'^\s*%HOMEPATH%', r'^\s*\$env:USERPROFILE',
    r'^\s*[A-Za-z]:[\\/]?\s*$',
)]

LITERAL_SIGNATURES = [_c(p) for p in (
    r"""\brm\b[^"'`\n]{0,24}?-[a-z]*[rf][a-z]*[^"'`\n]{0,40}?["'`]\s*(?:/|~|\*|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:[\\/])["'`]""",
    r"""\brm\b\s+["'`]\s*(?:/|~|\*|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:[\\/])\s*["'`]""",
    r"""\b(?:rd|rmdir)\b(?=[^"'`\n]{0,20}?/s\b)[^"'`\n]{0,20}?[A-Za-z]:[\\/][^"'`\n]*""",
    r"""\bdel\b[^"'`\n]{0,20}?[A-Za-z]:[\\/][^"'`\n]*""",
    r"""(?:^|[;&|]\s*)\s*(?:import\s+shutil[\s\S]{0,80}?)?\bshutil\s*\.\s*rmtree\b""",
    r"""(?:^|[;&|]\s*)\s*\bos\s*\.\s*(?:remove|unlink|rmdir)\s*\(""",
    r"""(?:^|[;&|]\s*)\s*\bfs\s*\.\s*(?:rm|rmdir|unlink)\w*\s*\(""",
    r"""(?:^|[;&|]\s*)\s*\bRemove-Item\b[^"'`\n]*-(?:Recurse|-r\b)""",
    r"""\b(?:require\s*\(\s*['"`]fs['"`]\s*\)\s*\.\s*)?rmSync\s*\(""",
)]

WRITE_MARKERS = _c(
    r"""\b(?:write|writelines|writeln|WriteAllText|WriteAllLines|Set-Content|Out-File|Add-Content|appendFile|writeFile|writeFileSync|createWriteStream|print)\s*[(«"]|\bWrite-Host\b|>{1,2}\s*["'\w]|<<-?\s*["']?\w+""")

_WRAPPER_RE = re.compile(
    r"""\b(bash|sh|zsh|dash|ksh|cmd|powershell|pwsh|python|python3|node)\b[^\n]{0,40}?(?:-c|-e|-Command|--eval|/c)\s+(["'])([\s\S]*?)\2""",
    re.IGNORECASE)


def strip_string_literals(cmd):
    """Вырезает содержимое строк/heredoc'ов (как в JS): упоминание опасного
    слова в литерале — данные, а не выполнение."""
    if not cmd:
        return ''
    s = str(cmd)
    s = re.sub(r"<<-?\s*(['\"]?)(\w+)\1[\s\S]*?\n\s*\2\b", '<<HEREDOC>>', s)
    s = re.sub(r'"""[\s\S]*?"""', '""', s)
    s = re.sub(r"'''[\s\S]*?'''", "''", s)
    s = re.sub(r'"(?:[^"\\]|\\.)*"', '""', s)
    s = re.sub(r"'(?:[^'\\]|\\.)*'", "''", s)
    s = re.sub(r'`[^`]*`', '``', s)
    return s


def unquoted_segments(cmd):
    """Фрагменты вне кавычек (порт unquotedSegments)."""
    s = str(cmd or '')
    out, cur, quote = [], '', None
    i = 0
    while i < len(s):
        ch = s[i]
        if quote:
            if ch == '\\' and quote == '"' and i + 1 < len(s):
                i += 2
                continue
            if ch == quote:
                if i + 1 < len(s) and s[i + 1] == quote:
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if ch in ('"', "'", '`'):
            quote = ch
            i += 1
            continue
        cur += ch
        i += 1
    if cur:
        out.append(cur)
    return out


def scan_args(text):
    """Токены первого сегмента с флагом «был в кавычках» (порт scanArgs)."""
    s = str(text or '')
    args, tk, tk_quoted, quote = [], '', False, None
    i = 0

    def flush():
        nonlocal tk, tk_quoted
        if tk:
            args.append((tk, tk_quoted))
            tk, tk_quoted = '', False

    while i < len(s):
        ch = s[i]
        if not quote:
            if ch in ';|&\n\r':
                break
            if ch in ('"', "'", '`'):
                quote, tk_quoted = ch, True
                i += 1
                continue
            if ch.isspace():
                flush()
                i += 1
                continue
            if ch == '\\' and i + 1 < len(s) and s[i + 1] in ('"', "'", ' '):
                tk += s[i + 1]
                i += 2
                continue
            tk += ch
            i += 1
            continue
        # внутри кавычек
        if ch == '\\' and quote == '"' and i + 1 < len(s):
            tk += s[i + 1]
            i += 2
            continue
        if ch == quote:
            if i + 1 < len(s) and s[i + 1] == quote:
                tk += ch
                i += 2
                continue
            quote = None
            i += 1
            continue
        tk += ch
        i += 1
    flush()
    return args


def has_dangerous_arg(after):
    for text, quoted in scan_args(after):
        t = re.sub(r'[\u00a0\s]+$', '', text)
        if not t or t in ('-', '--') or t.startswith('-'):
            continue
        if SYS_ROOT_PATH.match(t):
            return True
        if quoted:
            for rx in DANGEROUS_ARGS:
                if rx.search(t):
                    return True
    return False


def _has_dangerous_literal(cmd):
    s = str(cmd or '')
    if not s or not any(q in s for q in ('"', "'", '`')):
        return False
    for rx in LITERAL_SIGNATURES:
        if rx.search(s):
            return not WRITE_MARKERS.search(s)
    return False


def has_dangerous_signature(cmd):
    for seg in unquoted_segments(cmd):
        if not seg:
            continue
        for rx in BARE_SIGNATURES:
            if rx.search(seg):
                return True
        for rx in COMMAND_SIGNATURES:
            if rx.search(seg):
                return True
        for rx, needs_force in CMDS_WITH_ARGS:
            m = rx.search(seg)
            if not m:
                continue
            if needs_force and not re.search(r'-[a-z]*[rf]', m.group(0), re.IGNORECASE):
                continue
            if has_dangerous_arg(seg[m.end():]):
                return True
    # Обёртки вида bash -c "rm -rf /": внутренняя строка — тоже команда.
    s = str(cmd or '')
    wm = _WRAPPER_RE.search(s)
    if wm and wm.group(3) and len(wm.group(3)) < len(s):
        if danger_level(wm.group(3)) == 'hard':
            return True
    return _has_dangerous_literal(cmd)


def danger_level(cmd):
    """'hard' | 'soft' | None — порт dangerLevel()."""
    raw = str(cmd or '')
    c = strip_string_literals(raw)
    if any(rx.search(c) for rx in DANGER_HARD):
        return 'hard'
    if any(rx.search(c) for rx in DANGER_SOFT):
        return 'soft'
    if has_dangerous_signature(raw):
        return 'hard'
    return None


# --------------------------------------------------------------------------
# MCP
# --------------------------------------------------------------------------
DANGEROUS_MCP_TOOLS = [_c(p) for p in (
    r'execute', r'run_code', r'\beval\b', r'\bexec\b',
    r'^(write|edit|delete|remove|drop|destroy)_',
    r'_write$', r'_delete$', r'_remove$',
    r'save_scene', r'\bexport\b',
)]


def mcp_tool_danger(tool_name):
    t = str(tool_name or '').strip()
    if not t:
        return None
    return 'hard' if any(rx.search(t) for rx in DANGEROUS_MCP_TOOLS) else None


def mcp_block_danger(cmd):
    m = re.search(r'"tool"\s*:\s*"([^"]*)"', str(cmd or ''))
    tool = m.group(1) if m else ''
    if mcp_tool_danger(tool) == 'hard':
        return 'hard'
    return None if tool else 'hard'


# --------------------------------------------------------------------------
# Маскирование секретов (порт redactSecrets)
# --------------------------------------------------------------------------
SECRET_MASK = '«скрыто»'
_SECRET_KV_RE = re.compile(
    r'((?:--|-/)?(?:x-auth-token|auth[-_]?token|token|password|passwd|pwd|secret|api[-_]?key|access[-_]?token|private[-_]?key|client[-_]?secret)\s*[=:]?\s*)'
    r'("[^"]*"|\'[^\']*\'|[^\s"\']+)', re.IGNORECASE)
_BEARER_RE = re.compile(r'\b(bearer|basic)\s+[\w.\-+/=]{6,}', re.IGNORECASE)


def redact_secrets(text, extra_secrets=None):
    src = '' if text is None else str(text)
    if not src:
        return src
    out = src
    extras = []
    if isinstance(extra_secrets, (list, tuple)):
        extras = list(extra_secrets)
    elif extra_secrets:
        extras = [extra_secrets]
    for raw in extras:
        value = '' if raw is None else str(raw).strip()
        if len(value) < 8:
            continue
        if value in out:
            out = out.replace(value, SECRET_MASK)
    out = _BEARER_RE.sub(lambda m: m.group(1) + ' ' + SECRET_MASK, out)
    out = _SECRET_KV_RE.sub(lambda m: m.group(1) + SECRET_MASK, out)
    return out


# --------------------------------------------------------------------------
# Сниффер раннера по первой значимой строке (порт sniffRunner)
# --------------------------------------------------------------------------
_PY_FIRST = re.compile(
    r"^(import\s+[\w.]+(\s*,\s*[\w.]+)*\s*(;|$|#)|from\s+[\w.]+\s+import[\s(]|(async\s+)?def\s+\w+\s*\(|print\s*\(|print\s+['\"]|class\s+\w+(\([^)]*\))?\s*:(?!\s*\w+\s*\{)|@\w[\w.]*|if\s+__name__\s*==)")
_NODE_FIRST = re.compile(
    r"^(console\.(log|error|warn)\s*\(|require\s*\(|(const|let|var)\s+[\w\s{},:*]+\s*=\s*require\s*\(|import\s+.+\s+from\s+['\"]|export\s+(default|const\b|let\b|var\b|function\b|class\b|async\b|\{)|async\s+function\b)")
_PS_FIRST = re.compile(
    r"^((Get|Set|New|Remove|Start|Stop|Test|Write|Read|Import|Export|Invoke|Out|Select|Where|ForEach|Sort|Measure|Compare|Resolve|Split|Join|Clear|Copy|Move|Rename|Restart|Suspend|Update|Wait|Add|Format|ConvertTo|ConvertFrom|Group|Tee|Unblock|Compress|Expand|Push|Pop)-[A-Z]\w*|param\s*\(|function\s+[A-Za-z]+-|class\s+\w+(\s*:\s*\w+)?\s*\{|\$[A-Za-z_][\w:]*\s*=|\$PSVersionTable\b|\[[A-Za-z_][\w.]*\]::)")


def sniff_runner(command):
    """'python'|'node'|'powershell'|None по первой значимой строке."""
    line = ''
    in_block = None
    for raw in str(command or '').split('\n'):
        t = raw.strip()
        if in_block == 'ps':
            end = t.find('#>')
            if end == -1:
                continue
            in_block = None
            t = t[end + 2:].strip()
            if not t:
                continue
        if in_block == 'c':
            end = t.find('*/')
            if end == -1:
                continue
            in_block = None
            t = t[end + 2:].strip()
            if not t:
                continue
        if not t:
            continue
        if t.startswith('<#'):
            end = t.find('#>', 2)
            if end == -1:
                in_block = 'ps'
                continue
            t = t[end + 2:].strip()
            if not t:
                continue
        if t.startswith('/*'):
            end = t.find('*/', 2)
            if end == -1:
                in_block = 'c'
                continue
            t = t[end + 2:].strip()
            if not t:
                continue
        if re.match(r'(#|//|rem\s)', t, re.IGNORECASE):
            continue
        line = t
        break
    if not line:
        return None
    if _PY_FIRST.search(line):
        return 'python'
    if _NODE_FIRST.search(line):
        return 'node'
    if _PS_FIRST.search(line):
        return 'powershell'
    return None


# --------------------------------------------------------------------------
# Идентичность блока
# --------------------------------------------------------------------------
def block_hash(code, runner=''):
    """Стабильный хэш содержимого блока: повторная перерисовка <pre> с тем же
    кодом даёт тот же хэш — по нему движок и расширение дедупят запуски."""
    norm = normalize_whitespace(str(code or '')).strip()
    h = hashlib.sha256((str(runner or '') + '\n' + norm).encode('utf-8'))
    return h.hexdigest()[:12]


def normalize_for_loop(cmd):
    return re.sub(r'\s+', ' ', normalize_whitespace(str(cmd or '')).strip().lower())
