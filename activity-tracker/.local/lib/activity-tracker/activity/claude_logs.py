"""Imports turns, prompts, interrupts, denials and questions from Claude Code's transcripts.
Prompt text isn't copied, only its length."""
import json
from datetime import datetime
from pathlib import Path

from .common import config, dumps, repo_of

WANTED = ('"turn_duration"', '"promptSource"', '"interruptedMessageId"', '"toolDenialKind"', '"ai-title"',
          '"custom-title"', '"AskUserQuestion"', '"ExitPlanMode"', '"tool_result"')
ASKING = ("AskUserQuestion", "ExitPlanMode")


def millis(stamp):
    return int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)


def text_length(content):
    if isinstance(content, str):
        return len(content)
    return sum(len(b.get("text", "")) for b in content if isinstance(b, dict))


def blocks(entry, kind):
    content = entry.get("message", {}).get("content")
    return [b for b in content if isinstance(b, dict) and b.get("type") == kind] if isinstance(content, list) else []


def import_line(db, entry, origin):
    session, kind = entry.get("sessionId"), entry.get("type")
    if kind in ("ai-title", "custom-title"):
        title = entry.get("customTitle") or entry.get("aiTitle")
        db.execute("INSERT INTO sessions(session,origin,title) VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET title=?",
                   (session, origin, title, title))
        return
    if entry.get("isSidechain") or "timestamp" not in entry or not session:
        return
    at, cwd = millis(entry["timestamp"]), entry.get("cwd")
    base = {"session": session, "origin": origin, "repo": repo_of(cwd), "branch": entry.get("gitBranch")}

    def add(what, start, end, key, **data):
        db.execute("INSERT OR IGNORE INTO events(source,kind,start,end,data,key) VALUES('claude',?,?,?,?,?)",
                   (what, start, end, dumps({**base, **data}), key))
        db.execute("INSERT INTO sessions(session,origin,cwd,repo,branch) VALUES(?,?,?,?,?) ON CONFLICT(session) "
                   "DO UPDATE SET origin=excluded.origin, cwd=excluded.cwd, repo=excluded.repo, branch=excluded.branch",
                   (session, origin, cwd, base["repo"], base["branch"]))

    uuid = entry.get("uuid")
    if kind == "system" and entry.get("subtype") == "turn_duration":
        add("turn", at - entry["durationMs"], at, uuid)
    elif kind == "assistant":
        for block in blocks(entry, "tool_use"):
            if block["name"] in ASKING:
                add("question", at, at, "ask:" + block["id"], tool=block["name"])
    elif kind == "user":
        for block in blocks(entry, "tool_result"):
            db.execute("UPDATE events SET end=? WHERE key=?", (at, "ask:" + block.get("tool_use_id", "")))
        if entry.get("interruptedMessageId"):
            add("interrupt", at, at, uuid)
        elif entry.get("toolDenialKind"):
            add("denial", at, at, uuid, why=entry["toolDenialKind"])
        elif entry.get("promptSource") and not entry.get("isMeta"):
            add("prompt", at, at, uuid, how=entry["promptSource"],
                human=(entry.get("origin") or {}).get("kind", "human") == "human",
                chars=text_length(entry["message"]["content"]))


def run(db):
    for origin, folder in config()["claude_dirs"].items():
        for path in sorted(Path(folder).expanduser().glob("projects/*/*.jsonl")):
            row = db.execute("SELECT offset FROM files WHERE path=?", (str(path),)).fetchone()
            offset, size = row["offset"] if row else 0, path.stat().st_size
            if size == offset:
                continue
            if size < offset:
                offset = 0
            db.execute("BEGIN IMMEDIATE")
            with path.open("rb") as file:
                file.seek(offset)
                for raw in file:
                    if not raw.endswith(b"\n"):
                        break  # still being written
                    offset += len(raw)
                    line = raw.decode("utf-8", "replace")
                    if any(w in line for w in WANTED):
                        try:
                            import_line(db, json.loads(line), origin)
                        except (ValueError, KeyError, TypeError):
                            continue
            db.execute("INSERT INTO files VALUES(?,?) ON CONFLICT(path) DO UPDATE SET offset=excluded.offset",
                       (str(path), offset))
            db.execute("COMMIT")
