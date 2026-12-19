"""Run the same stdin script used on SSH/WSL against synthetic histories only."""
import base64
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import runpy
from pathlib import Path

SCRIPT = (Path(__file__).resolve().parent.parent / "src-tauri/src/agent_remote.py").read_bytes()


class AgentSources(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)

    def query(self, **req):
        env = dict(os.environ)
        for key in ("HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "ANTIGRAVITY_CLI_HOME", "OPENCODE_DB_PATH", "XDG_DATA_HOME"):
            env.pop(key, None)
        env.update(HOME=str(self.root), USERPROFILE=str(self.root))
        arg = base64.b64encode(json.dumps(req).encode()).decode()
        out = subprocess.run([sys.executable, "-I", "-B", "-", arg], input=SCRIPT, env=env,
                             stdout=subprocess.PIPE, timeout=10, check=True).stdout
        self.assertTrue(out.startswith(b"NEXTERM-HISTORY "))
        return json.loads(out.split(b" ", 1)[1])

    def write(self, path, *rows):
        f = self.root / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("\n".join(json.dumps(d) for d in rows), encoding="utf8")

    def test_exact_session_metadata_and_partial_token_events(self):
        sid = "12345678-1234-1234-1234-123456789123"
        self.write(".codex/sessions/rollout-test-" + sid + ".jsonl",
                   dict(type="session_meta", payload=dict(id=sid, cwd="/src/project",
                        source=dict(subagent=dict(thread_spawn=dict(parent_thread_id="parent"))))),
                   dict(type="turn_context", payload=dict(model="gpt-6.3-astra", effort="high")),
                   dict(type="event_msg", payload=dict(type="token_count", info=dict(
                        model_context_window=258400, last_token_usage=dict(total_tokens=75890, input_tokens=70000, output_tokens=5890)))),
                   dict(type="event_msg", payload=dict(type="token_count", info=None)))
        self.write(".codex/sessions/rollout-unrelated.jsonl",
                   dict(type="session_meta", payload=dict(id="unrelated", cwd="/other")))
        self.write(".claude/projects/demo/" + sid + ".jsonl",
                   dict(type="user", cwd="/claude", message=dict(content="hi")))
        result = self.query(op="list", app="codex", id=sid, limit=1)
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["sessions"][0]["model"], "gpt-6.3-astra")
        self.assertEqual(result["sessions"][0]["used"], 75890)
        self.assertEqual(result["sessions"][0]["parentId"], "parent")
        self.assertEqual(self.query(op="list", app="codex", id="missing")["total"], 0)

    def test_paginated_rollout_keeps_first_uuid_and_index_title(self):
        sid = "12345678-1234-1234-1234-123456789123"
        suffix = "bbbbbbbb-aaaa-cccc-dddd-eeeeeeeeeeee"
        self.write(".codex/session_index.jsonl", dict(id=sid, thread_name="saved title"))
        self.write(".codex/sessions/rollout-test-" + sid + "_" + suffix + ".jsonl",
                   dict(type="session_meta", payload=dict(id=sid, cwd="/work")),
                   dict(type="event_msg", payload=dict(type="user_message", message="prompt")),
                   dict(type="event_msg", payload=dict(type="token_count", info=dict(
                        model_context_window=475000, last_token_usage=dict(total_tokens=49189)))))
        item = self.query(op="list", app="codex", id=sid)["sessions"][0]
        self.assertEqual((item["title"], item["window"], item["used"]), ("saved title", 475000, 49189))
        self.assertEqual(self.query(op="list", app="codex", id=suffix)["total"], 0)
        self.assertEqual(self.query(op="messages", app="codex", id=sid)["messages"][0]["text"], "prompt")
        self.write(".claude/projects/demo/test.jsonl",
                   dict(type="ai-title", aiTitle="fixture"),
                   dict(type="assistant", message=dict(usage=dict(context_window_size=200000, input_tokens=30000))))
        self.assertEqual(self.query(op="list", app="claude")["sessions"][0]["title"], "fixture")
        self.assertEqual(self.query(op="list", app="claude")["sessions"][0]["window"], 200000)

    @unittest.skipUnless(sys.platform.startswith("linux"), "needs Linux file descriptor symlinks")
    def test_only_unique_foreground_rollout_is_used(self):
        scope = runpy.run_path(str(Path(__file__).resolve().parent.parent / "src-tauri/src/agent_remote.py"))
        foreground = scope["foreground_rollout"]
        foreground.__globals__["CODEX"] = self.root / ".codex"
        proc = self.root / "proc"
        for pid, name, group, children in [(11, "fish", 11, "12 15"), (12, "node", 12, "13"),
                                          (13, "codex", 12, ""), (15, "codex", 15, "")]:
            d = proc / str(pid)
            (d / "fd").mkdir(parents=True)
            task = d / "task" / str(pid)
            task.mkdir(parents=True)
            (task / "children").write_text(children)
            (d / "stat").write_text(f"{pid} ({name}) S 1 {group} 11 34819 12")
            (d / "comm").write_text(name)
        folder = self.root / ".codex/sessions"
        folder.mkdir(parents=True)
        first, second = folder / "rollout-a.jsonl", folder / "rollout-b.jsonl"
        first.touch()
        second.touch()
        (proc / "13/fd/1").symlink_to(first)
        (proc / "15/fd/2").symlink_to(second)
        self.assertEqual(foreground(11, proc), first)
        self.assertIsNone(foreground("11", proc))
        self.assertIsNone(foreground(12, proc))
        (proc / "13/fd/2").symlink_to(second)
        self.assertIsNone(foreground(11, proc))

    def test_project_index_and_exact_pages(self):
        for n in range(125):
            self.write(f".claude/projects/current/{n:03}.jsonl",
                       dict(type="user", cwd="/current", message=dict(content="sample")))
        sid = "12345678-1234-1234-1234-123456789123"
        old = ".codex/sessions/rollout-test-" + sid + ".jsonl"
        self.write(old, dict(type="session_meta", payload=dict(id=sid, cwd="/older")),
                   dict(type="event_msg", payload=dict(type="user_message", message="older title")))
        os.utime(self.root / old, (1000000000, 1000000000))
        page = self.query(op="list", index=True, limit=2000)
        self.assertEqual(page["total"], 126)
        self.assertEqual(page["sessions"][-1], dict(app="codex", id=sid, cwd="/older", updated=1000000000000))
        keys = [[r["app"], r["id"]] for r in page["sessions"][20:40]]
        batch = self.query(op="list", ids=keys, limit=20)
        self.assertEqual(batch["total"], 20)
        self.assertEqual([[r["app"], r["id"]] for r in batch["sessions"]], keys)
        self.assertEqual(self.query(op="list", index=True, q="older title")["total"], 1)
        self.assertEqual(self.query(op="list", ids=[["codex", sid]])["sessions"][0]["title"], "older title")

    def test_linked_project_and_continuation(self):
        root = self.root / "nexterm"
        tree = self.root / "goblin"
        (root / ".git").mkdir(parents=True)
        tree.mkdir()
        (tree / ".git").write_text("gitdir: ../nexterm/.git/worktrees/goblin\n")
        self.write(".claude/projects/tmp/a.jsonl",
                   dict(type="user", cwd=str(tree / "src"), message=dict(content="first")),
                   {"type":"continued-in","continuedInSessionId":"b"})
        self.write(".claude/projects/tmp/b.jsonl", dict(type="user", cwd=str(root / "src"), message=dict(content="next")))
        page = self.query(op="list", index=True, q="nexterm")
        self.assertEqual(page["total"], 2)
        self.assertTrue(all(r["projectRoot"] == str(root) for r in page["sessions"]))
        old = next(r for r in page["sessions"] if r["id"] == "a")
        self.assertEqual((old["continuedIn"],old["cwd"],old["worktree"]), ("b", str(tree/"src"),str(tree)))

    def test_readers(self):
        sid = "12345678-1234-1234-1234-123456789123"
        self.write(".codex/sessions/2026/12/rollout-test-" + sid + ".jsonl",
                   dict(type="session_meta", payload=dict(id=sid, cwd="/src/project")),
                   dict(type="response_item", payload=dict(type="message", role="user", content=[dict(text="hello")])),
                   dict(type="response_item", payload=dict(type="function_call", name="exec", arguments="check 智能补全")),
                   dict(type="response_item", payload=dict(type="function_call_output", output="ok")),
                   dict(type="response_item", payload=dict(type="message", role="assistant", content=[dict(text="done")])) )
        self.write(".claude/projects/demo/abc.jsonl",
                   dict(type="user", cwd="/test", message=dict(content="hi")),
                   dict(type="assistant", message=dict(content=[dict(type="thinking",text="private"),dict(type="text",text="reply")])))
        self.write(".gemini/antigravity-cli/brain/agy-123/.system_generated/logs/transcript.jsonl",
                   dict(type="USER_INPUT",content="hello"),dict(type="PLANNER_RESPONSE",content="world",model="modelx",input_tokens=100))
        agy = sqlite3.connect(self.root / ".gemini/antigravity-cli/conversation_summaries.db")
        agy.execute("CREATE TABLE conversation_summaries(conversation_id,title,preview,workspace_uris,last_modified_time,app_data_dir)")
        agy.execute("INSERT INTO conversation_summaries VALUES('agy-123','sample','','[\"file:///opt/demo\"]',1000,'antigravity-cli')")
        agy.commit()
        agy.close()
        oc = self.root / ".local/share/opencode/opencode.db"
        oc.parent.mkdir(parents=True)
        db = sqlite3.connect(oc)
        db.executescript("""
            CREATE TABLE session_v2(id,parent_id,title,directory,time_updated,time_archived);
            INSERT INTO session_v2 VALUES('oc2',NULL,'v2','/opt/new',1000,NULL);
            CREATE TABLE session_message(id,session_id,data,seq,type);
            INSERT INTO session_message VALUES('m1','oc2','{"text":"question"}',1,'user');
            INSERT INTO session_message VALUES('m2','oc2','{}',2,'assistant');
            CREATE TABLE session_part(message_id,data,ordinal,type);
            INSERT INTO session_part VALUES('m2','{"text":"v2 response"}',1,'text');
            CREATE TABLE session(id,parent_id,title,directory,time_updated,time_archived);
            INSERT INTO session VALUES('oc',NULL,'demo','/opt/oc',1000,NULL);
            CREATE TABLE message(id,session_id,data,time_created);
            INSERT INTO message VALUES('m','oc','{"role":"assistant"}',10);
            CREATE TABLE part(message_id,data,time_created);
            INSERT INTO part VALUES('m','{"type":"text","text":"OpenCode"}',11);
        """)
        db.close()
        result = self.query(op="list")
        self.assertEqual(result["total"], 5)
        self.assertEqual(self.query(op="messages",app="opencode",id="oc2")["messages"][1]["text"],"v2 response")
        self.write(".gemini/antigravity-cli/cache/conversation_metadata.json",
                   dict(conversations=[dict(id="cache-123",title="cached",workspace_uris=["file:///cache%20sample"])]))
        self.assertEqual(self.query(op="list",q="cached")["sessions"][0]["cwd"],"/cache sample")
        self.assertEqual(self.query(op="list", q="智能补全", fullText=True)["total"], 1)
        self.assertEqual(self.query(op="list", q="private", fullText=True)["total"], 0)
        self.assertEqual(self.query(op="messages", app="codex", id=sid,offset=1,limit=2)["messages"][1]["role"], "result")
        self.assertEqual(self.query(op="messages", app="agy",id="agy-123")["messages"][1]["text"], "world")
        self.assertEqual(self.query(op="messages", app="opencode",id="oc")["messages"][0]["text"], "OpenCode")
        self.assertEqual(len(self.query(op="messages", app="claude",id="abc")["messages"]), 2)


if __name__ == "__main__":
    unittest.main()
