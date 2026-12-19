"""Read-only Python 3 helper sent over SSH/WSL stdin. Does not install files."""
import base64
import collections
import json
import os
import re
import sqlite3
import sys
from pathlib import Path
from urllib.parse import unquote

HOME = Path.home()
CODEX = Path(os.environ.get("CODEX_HOME") or HOME / ".codex")
CLAUDE = Path(os.environ.get("CLAUDE_CONFIG_DIR") or HOME / ".claude")
AGY = Path(os.environ.get("ANTIGRAVITY_CLI_HOME") or HOME / ".gemini/antigravity-cli")
OC = Path(os.environ.get("OPENCODE_DB_PATH") or Path(os.environ.get("XDG_DATA_HOME") or HOME / ".local/share") / "opencode/opencode.db")


def obj(data):
    try:
        v = json.loads(data)
        if isinstance(v, dict):
            return v
    except (ValueError, TypeError):
        pass
    return {}


def text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(text(p) for p in value)
    if isinstance(value, dict) and not value.get("thought") and value.get("type") not in ("thinking", "reasoning", "redacted_thinking"):
        return text(value.get("text") or value.get("content") or value.get("output"))
    return ""


def lines(path, brief):
    with path.open("rb") as f:
        size = path.stat().st_size
        if brief and size > 262144:
            buf = f.read(98304).splitlines()[:-1]
            f.seek(-163840, 2)
            for raw in buf + f.read().splitlines()[1:]:
                yield obj(raw)
        else:
            while True:
                raw = f.readline(4 * 1024 * 1024)
                if not raw:
                    break
                if not raw.endswith(b"\n") and len(raw) >= 4 * 1024 * 1024:
                    while raw and not raw.endswith(b"\n"):
                        raw = f.readline(65536)
                    continue
                yield obj(raw)


def blocks(row, meta):
    kind = row.get("type")
    if meta["app"] == "claude" and kind == "continued-in":
        target = row.get("continuedInSessionId")
        if isinstance(target, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{1,256}", target):
            meta["continuedIn"] = target
    if row.get("isMeta") or row.get("synthetic") or row.get("thought") or re.search("think|reason|thought", str(kind),re.I):
        return
    if meta["app"] == "claude":
        msg = row.get("message") or {}
        for source in (row, msg, msg.get("usage") if isinstance(msg, dict) else None):
            if not isinstance(source, dict):
                continue
            context = source.get("context_window") or {}
            for size in (source.get("contextWindow"), source.get("context_window_size"),
                         context.get("context_window_size") if isinstance(context, dict) else context):
                if type(size) is int and size > 0:
                    meta["window"] = size
                    break
    if kind == "session_meta":
        p = row["payload"]
        meta.update(id=p["id"], cwd=p.get("cwd", ""), branch=(p.get("git") or {}).get("branch"))
        parent = p.get("parent_thread_id")
        source = p.get("source")
        if not parent and isinstance(source, dict):
            spawn = ((source.get("subagent") or {}).get("thread_spawn") or {})
            parent = spawn.get("parent_thread_id")
        if parent:
            meta["parentId"] = parent
    elif kind == "turn_context":
        p = row["payload"]
        meta.update(model=p.get("model"), effort=p.get("effort"))
    elif kind == "event_msg":
        p = row["payload"]
        if p.get("type") in ("user_message", "agent_message"):
            yield "user" if p["type"] == "user_message" else "assistant", text(p.get("message")), ""
        elif p.get("type") == "turn_diff":
            yield "diff", text(p.get("unified_diff")), ""
        if p.get("type") == "token_count":
            info = p.get("info") or {}
            stats = info.get("last_token_usage") or {}
            for key, val in (("used",stats.get("total_tokens")),("window",info.get("model_context_window")),
                             ("input",stats.get("input_tokens")), ("output",stats.get("output_tokens"))):
                if val is not None:
                    meta[key] = val
            pct = ((p.get("rate_limits") or {}).get("primary") or {}).get("used_percent")
            if pct is not None:
                meta["quota"] = str(pct) + "% used"
        if p.get("type") == "context_compacted":
            yield "event", "/compact", ""
    elif kind == "response_item":
        p = row["payload"]
        t = p.get("type")
        if t == "message" and p.get("role") in ("user", "assistant"):
            body = text(p.get("content"))
            if not body.lstrip().startswith(("<environment_context>", "<permissions instructions>", "# AGENTS.md instructions")):
                yield p["role"], body, ""
        elif t in ("function_call", "custom_tool_call"):
            name = p.get("name")
            yield "diff" if name == "apply_patch" else "tool", text(p.get("arguments") or p.get("input")), name
        elif t in ("function_call_output", "custom_tool_call_output"):
            yield "result", text(p.get("output")), ""
    elif kind in ("user", "assistant") and not row.get("isMeta"):
        p = row.get("message") or {}
        if row.get("cwd"):
            meta["cwd"] = row["cwd"]
        if row.get("gitBranch"):
            meta["branch"] = row["gitBranch"]
        if p.get("model") and p["model"] != "<synthetic>":
            meta["model"] = p["model"]
        u = p.get("usage") or {}
        if u:
            meta.update(input=u.get("input_tokens"), output=u.get("output_tokens"))
            meta["used"] = sum(u.get(k) or 0 for k in ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"])
        parts = p.get("content") or []
        for part in parts if isinstance(parts, list) else [parts]:
            tag = part.get("type") if isinstance(part, dict) else ""
            if tag == "tool_use":
                yield "tool", json.dumps(part.get("input"), ensure_ascii=False), part.get("name")
            elif tag == "tool_result":
                yield "result", text(part), ""
            else:
                yield kind, text(part), ""
    elif kind == "custom-title":
        meta["title"] = row.get("customTitle")
    elif kind == "ai-title" and row.get("aiTitle"):
        meta["title"] = row["aiTitle"]
    elif meta["app"] == "agy":
        tag = str(kind or row.get("source") or row.get("role")).lower()
        if row.get("model"):
            meta["model"] = row["model"]
        if "input_tokens" in row:
            meta.update(input=row.get("input_tokens"), output=row.get("output_tokens"))
            meta["used"] = sum(row.get(k) or 0 for k in ("input_tokens","cache_read_tokens","output_tokens"))
        if "user" in tag:
            yield "user", text(row), ""
        elif "tool" in tag:
            yield "result", text(row), row.get("name")
        elif "model" in tag or "assistant" in tag or "response" in tag:
            yield "assistant", text(row), ""


def allowed(path, root):
    return path.is_file() and not path.is_symlink() and root.resolve() in path.resolve().parents


def database(path):
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
    conn.execute("PRAGMA query_only=ON")
    return conn


UUID = r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"
ROLLOUT = re.compile(r"-(" + UUID + r")(?:_" + UUID + r")?$")


def codex_id(path):
    match = ROLLOUT.search(path.stem)
    return match.group(1) if match else path.stem[-36:]


def foreground_rollout(shell_pid, proc=Path("/proc")):
    """Follow only this shell's foreground job, including the npm launcher.
    Never guess from a host's most recent session or from the cwd alone."""
    if type(shell_pid) is not int or not 1 < shell_pid <= 4194304:
        return None

    def fields(p):
        return (p / "stat").read_text().rsplit(") ", 1)[1].split()

    shell = proc / str(shell_pid)
    try:
        if shell.stat().st_uid != os.getuid() or (shell / "comm").read_text().strip() not in ("bash", "zsh", "fish", "sh"):
            return None
        group, session, tty, fg = fields(shell)[2:6]
        if tty == "0" or fg == group or not fg.isdigit() or int(fg) < 2:
            return None
        pending = [(shell, 0)]
        files = set()
        visited = set()
        while pending and len(visited) < 64:
            p, depth = pending.pop()
            if p in visited or depth > 8:
                continue
            visited.add(p)
            try:
                if depth:
                    if p.stat().st_uid != os.getuid() or fields(p)[2:6] != [fg, session, tty, fg]:
                        continue
                    if (p / "comm").read_text().strip() == "codex":
                        for fd in (p / "fd").iterdir():
                            try:
                                path = Path(os.readlink(fd))
                            except OSError:
                                continue
                            if path.match("rollout-*.jsonl") and allowed(path, CODEX / "sessions"):
                                files.add(path)
                        continue
                children = (p / "task" / p.name / "children").read_text().split()
                pending.extend((proc / child, depth + 1) for child in children[:64] if child.isdigit())
            except (OSError, IndexError, ValueError):
                continue
        if len(files) == 1 and not pending and fields(shell)[2:6] == [group, session, tty, fg]:
            return files.pop()
    except (OSError, AttributeError, IndexError, ValueError):
        pass
    return None


def candidates(app, exact=None, live=None, keys=None):
    def wanted(cli, sid):
        return (not exact or sid == exact) and (keys is None or (cli, sid) in keys)

    apps = {cli for cli, _ in keys} if keys else None
    def include(cli):
        return app in ("", cli) and (apps is None or cli in apps)
    if include("codex"):
        titles = {}
        try:
            for r in lines(CODEX / "session_index.jsonl", False):
                if wanted("codex", r.get("id")):
                    titles[r.get("id")] = r.get("thread_name")
        except OSError:
            pass
        roots = (CODEX / "sessions", CODEX / "archived_sessions")
        paths = [live] if live else (f for root in roots for f in root.rglob("rollout-*.jsonl"))
        for f in paths:
            sid = codex_id(f)
            if not wanted("codex", sid):
                continue
            if any(allowed(f, root) for root in roots):
                yield dict(app="codex", id=sid, title=titles.get(sid)), f, None
    if include("claude"):
        root = CLAUDE / "projects"
        for f in root.glob("*/*.jsonl"):
            if wanted("claude", f.stem) and allowed(f, root) and not f.name.startswith("agent-"):
                yield dict(app="claude", id=f.stem), f, None
    if include("agy"):
        agy_entries = {}
        try:
            db = database(AGY / "conversation_summaries.db")
            for sid, title, preview, uris, stamp in db.execute(
                "SELECT conversation_id,title,preview,workspace_uris,last_modified_time FROM conversation_summaries WHERE app_data_dir='antigravity-cli'"
            ):
                if not re.fullmatch(r"[A-Za-z0-9_-]+", sid):
                    continue
                f = AGY / "brain" / sid / ".system_generated/logs/transcript.jsonl"
                cwd = unquote((json.loads(uris or "[]") or [""])[0].partition("file://")[-1])
                agy_entries[sid] = dict(app="agy", id=sid, title=title or preview, cwd=cwd, updated=stamp)
        except (sqlite3.Error, ValueError, TypeError, AttributeError, OSError):
            pass
        cache = AGY / "cache/conversation_metadata.json"
        if allowed(cache, AGY):
            with cache.open("rb") as f:
                data = obj(f.read(16 * 1024 * 1024))
            for key in ("conversations", "summaries", "conversation_metadata", "conversationMetadata"):
                if key in data:
                    data = data[key]
                    break
            for fallback, row in (data.items() if isinstance(data,dict) else enumerate(data or [])):
                if not isinstance(row, dict):
                    continue
                sid = row.get("conversation_id") or row.get("conversationId") or row.get("id") or fallback
                if not isinstance(sid,str) or not re.fullmatch(r"[A-Za-z0-9_-]+",sid):
                    continue
                uris = row.get("workspace_uris") or row.get("workspaceUris") or []
                if isinstance(uris,str):
                    try:
                        uris = json.loads(uris)
                    except ValueError:
                        uris = []
                cwd = unquote(str(uris[0]).partition("file://")[-1]) if isinstance(uris,list) and uris else ""
                agy_entries.setdefault(sid, dict(app="agy",id=sid,title=row.get("title"),cwd=cwd,updated=row.get("last_modified_time")))
        for path in (AGY / "brain").glob("*/.system_generated/logs/transcript.jsonl"):
            sid = path.parents[2].name
            if re.fullmatch(r"[A-Za-z0-9_-]+",sid):
                agy_entries.setdefault(sid,dict(app="agy",id=sid))
        for sid, row in agy_entries.items():
            if not wanted("agy", sid):
                continue
            path = AGY / "brain" / sid / ".system_generated/logs/transcript.jsonl"
            yield row, path if allowed(path, AGY) else None, None
    if include("opencode") and OC.is_file():
        try:
            db = database(OC)
            seen = set()
            for table in ("session_v2","session"):
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                    continue
                for sid, parent, title, cwd, stamp in db.execute(
                    "SELECT id,parent_id,title,directory,time_updated FROM " + table + " WHERE time_archived IS NULL"
                ):
                    if sid not in seen and wanted("opencode", sid):
                        seen.add(sid)
                        yield dict(app="opencode", id=sid, title=title, cwd=cwd, updated=stamp, parentId=parent), None, (db, table=="session_v2")
        except sqlite3.Error:
            pass


def read(meta, path, oc, brief):
    if path:
        meta["updated"] = int(path.stat().st_mtime * 1000)
        for row in lines(path, brief):
            try:
                yield from blocks(row, meta)
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
    elif oc and not brief:
        db, v2 = oc
        if v2:
            sql = "SELECT m.type,p.data,p.type,m.data FROM session_message m LEFT JOIN session_part p ON m.id=p.message_id WHERE m.session_id=? ORDER BY m.seq,p.ordinal"
        else:
            sql = "SELECT m.data,p.data,NULL,NULL FROM message m JOIN part p ON m.id=p.message_id WHERE m.session_id=? ORDER BY m.time_created,p.time_created"
        for msg, data, kind, original in db.execute(sql, (meta["id"],)):
            role = msg if v2 else obj(msg).get("role")
            p = obj(data)
            if v2:
                p["type"] = kind
                if role == "user" and obj(original).get("text"):
                    yield role, text(obj(original)), ""
                    continue
            if p.get("type") == "tool":
                state = p.get("state") or {}
                yield "tool", json.dumps(state.get("input"), ensure_ascii=False), p.get("tool")
                yield "result", text(state.get("output")), ""
            elif role in ("user", "assistant") and p.get("type") == "text":
                yield role, text(p), ""


def project_for(cwd):
    """Read local Git markers only. Keep the original cwd for resume."""
    path = Path(cwd)
    if not path.is_absolute() or cwd.startswith(("//", "\\\\")) or "\0" in cwd:
        return {}
    try:
        for folder in (path, *list(path.parents)[:63]):
            marker = folder / ".git"
            if marker.is_symlink():
                break
            if marker.is_dir():
                return dict(projectRoot=str(folder))
            if marker.is_file() and marker.stat().st_size <= 4096:
                with marker.open("rb") as f:
                    line = f.read(4097).decode("utf8").strip()
                if not line.startswith("gitdir: "):
                    break
                target = Path(os.path.normpath(str(folder / line[8:])))
                if target.parent.name == "worktrees" and target.parent.parent.name == ".git":
                    return dict(projectRoot=str(target.parent.parent.parent), worktree=str(folder))
                return dict(projectRoot=str(folder))
    except (ValueError, OSError, RuntimeError):
        pass
    return {}


def query(req):
    details = req["op"] == "messages"
    index = req.get("index", False)
    keys = {tuple(k) for k in req["ids"]} if "ids" in req else None
    q = (req.get("q") or "").casefold()
    brief = not details and not (q and req.get("fullText"))
    offset, limit = req.get("offset", 0), req.get("limit", 20)
    sessions = {}
    projects = {}
    live = None
    if "shellPid" in req:
        if details or req.get("app") != "codex":
            raise ValueError("Invalid live query")
        live = foreground_rollout(req["shellPid"])
        if not live:
            return dict(sessions=[], total=0)
    for meta, path, oc in candidates(req.get("app") or "", req.get("id"), live, keys):
        try:
            if req.get("id") and meta["id"] != req["id"]:
                continue
            messages = collections.deque(maxlen=limit + offset + 1)
            hit = False
            previous = None
            for role, body, name in read(meta, path, oc, brief):
                body = re.sub(r"<(think|thinking|system-reminder|ADDITIONAL_METADATA)>.*?(?:</\1>|$)", "", body, flags=re.S)
                if role == "user":
                    body = body.partition("<USER_REQUEST>")[2].partition("</USER_REQUEST>")[0] if "<USER_REQUEST>" in body else body
                    if body.strip().startswith(("# AGENTS.md instructions", "<environment_context>", "<permissions instructions>", "<developer_instructions>")):
                        continue
                if previous == (role, body):
                    continue
                previous = (role, body)
                if not body.strip():
                    continue
                if not meta.get("title") and role == "user":
                    meta["title"] = body[:180].strip()
                if q and q not in body.casefold() and q not in str(name or "").casefold():
                    continue
                hit = True
                if details:
                    messages.append(dict(role=role, text=body[:24000] + ("\n[…]" if len(body) > 24000 else ""), name=str(name or "")[:160]))
            if req.get("id") and meta["id"] != req["id"]:
                continue
            if details:
                if not path and not oc:
                    raise RuntimeError("No saved transcript")
                end = max(0, len(messages) - offset)
                return dict(messages=list(messages)[max(0, end-limit):end], more=end > limit)
            if keys is not None and (meta["app"], meta["id"]) not in keys:
                continue
            if not re.fullmatch("[a-zA-Z0-9_.-]{1,256}", meta.get("id") or ""):
                continue
            for key in ("model", "branch", "effort", "quota", "parentId"):
                if key in meta and not isinstance(meta[key], str):
                    del meta[key]
            for key in ("input", "output", "speed", "window", "used"):
                if key in meta and type(meta[key]) not in (int, float):
                    del meta[key]
            meta["title"] = str(meta.get("title") or meta["id"])[:240]
            meta["cwd"] = str(meta.get("cwd") or "")[:4096]
            if index:
                cwd = meta["cwd"]
                if cwd not in projects:
                    projects[cwd] = project_for(cwd)
                meta.update(projects[cwd])
            try:
                meta["updated"] = int(meta.get("updated") or 0)
            except (TypeError, ValueError):
                meta["updated"] = 0
            while meta["updated"] > 10**14:
                meta["updated"] //= 1000
            if meta["updated"] < 10**11:
                meta["updated"] *= 1000
            if not q or (not brief and hit) or any(q in str(v).casefold() for v in meta.values()):
                sessions[(meta["app"], meta["id"])] = meta
        except (ValueError, OSError, TypeError, sqlite3.Error):
            if details:
                raise
    if details:
        raise RuntimeError("Session unavailable")
    rows = sorted(sessions.values(), key=lambda s: (-s["updated"], s["app"], s["id"]))
    page, size = [], 0
    for row in rows[offset:offset+limit]:
        if index:
            row = {k: row[k] for k in ("app", "id", "cwd", "updated", "projectRoot", "worktree", "continuedIn") if k in row}
        size += len(json.dumps(row, separators=(",", ":"))) + 1
        if size > 512 * 1024:
            break
        page.append(row)
    return dict(sessions=page, total=len(rows))


if __name__ == "__main__":
    request = json.loads(base64.b64decode(sys.argv[1]))
    print("NEXTERM-HISTORY " + json.dumps(query(request), separators=(",", ":")))
