//! Tests always supply an explicit synthetic home. Never call homes() or query().
use super::*;
use rusqlite::Connection;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use tempfile::TempDir;

struct Fixture {
    dir: TempDir,
    homes: catalog::Homes,
    cache: Mutex<Cache>,
}

impl Fixture {
    fn new(app: App) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = if app == App::Opencode {
            dir.path().join("opencode.db")
        } else {
            dir.path().to_owned()
        };
        let homes = vec![(app, root)];
        Self {
            dir,
            homes,
            cache: Mutex::default(),
        }
    }

    fn file(&self, path: &str, lines: &[Value]) -> PathBuf {
        let file = self.dir.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let mut f = fs::File::create(&file).unwrap();
        for line in lines {
            writeln!(f, "{line}").unwrap();
        }
        file
    }

    fn run(&self, request: Value) -> Value {
        execute(request, &self.homes, &self.cache).unwrap()
    }

    fn list(&self) -> Value {
        self.run(json!({"op":"list"}))
    }
    fn read(&self, id: &str) -> Value {
        self.run(json!({"op":"messages","app":self.homes[0].0,"id":id}))
    }
}

fn claude(s: &str) -> Value {
    json!({"type":"user","message":{"role":"user","content":s}})
}

#[test]
fn project_index_reaches_older_directories_and_hydrates_only_selected_keys() {
    let mut f = Fixture::new(App::Claude);
    f.homes.push((App::Codex, f.dir.path().to_owned()));
    for n in 0..125 {
        f.file(
            &format!("projects/current/{n:03}.jsonl"),
            &[json!({"type":"user","cwd":"/current","timestamp":"2026-02-01T00:00:00Z",
                "message":{"content":"current title"}})],
        );
    }
    f.file("sessions/old.jsonl", &[
        json!({"type":"session_meta","timestamp":"2026-01-01T00:00:00Z","payload":{"id":"000","cwd":"/older","title":"older title"}})
    ]);
    let page = f.run(json!({"op":"list","index":true,"limit":2000}));
    assert_eq!(page["total"], 126);
    let old = &page["sessions"][125];
    assert_eq!(old["id"], "000");
    assert_eq!(old["cwd"], "/older");
    assert_eq!(old["app"], "codex");
    assert!(old["updated"].as_i64().unwrap() > 0);
    assert!(page["sessions"][0].get("title").is_none());
    let older = f.run(json!({"op":"list","ids":[["codex","000"]]}));
    assert_eq!(older["total"], 1);
    assert_eq!(older["sessions"][0]["title"], "older title");
    let searched = f.run(json!({"op":"list","index":true,"q":"older"}));
    assert_eq!(searched["total"], 1);
    assert_eq!(searched["sessions"][0]["cwd"], "/older");
}

#[test]
fn index_groups_linked_worktrees_and_preserves_cwd_and_explicit_continuations() {
    let f = Fixture::new(App::Claude);
    let root = f.dir.path().join("nexterm");
    let tree = f.dir.path().join("goblin");
    let nested = tree.join("src");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(&nested).unwrap();
    fs::write(tree.join(".git"), "gitdir: ../nexterm/.git/worktrees/goblin\n").unwrap();
    f.file("projects/demo/a.jsonl", &[
        json!({"type":"user","cwd":nested,"message":{"content":"first"}}),
        json!({"type":"continued-in","continuedInSessionId":"b"}),
    ]);
    f.file("projects/demo/b.jsonl", &[
        json!({"type":"user","cwd":root.join("lib"),"message":{"content":"next"}})
    ]);
    let page = f.run(json!({"op":"list","index":true,"q":"nexterm"}));
    assert_eq!(page["total"],2);
    let rows = page["sessions"].as_array().unwrap();
    assert!(rows.iter().all(|row| row["projectRoot"]==json!(root)));
    let a = rows.iter().find(|row|row["id"]=="a").unwrap();
    assert_eq!(a["continuedIn"], "b");
    assert_eq!(a["worktree"], json!(tree));
    assert_eq!(a["cwd"],json!(nested));
}

#[test]
fn exact_metadata_filters_app_and_session() {
    let f = Fixture::new(App::Codex);
    f.file("sessions/rollout-a.jsonl", &[json!({"type":"session_meta","payload":{"id":"a","cwd":"/a"}})]);
    f.file("sessions/rollout-b.jsonl", &[json!({"type":"session_meta","payload":{"id":"b","cwd":"/b"}})]);
    let page = f.run(json!({"op":"list","app":"codex","id":"a","limit":1}));
    assert_eq!(page["total"], 1);
    assert_eq!(page["sessions"][0]["id"], "a");
    assert_eq!(f.run(json!({"op":"list","app":"claude","id":"a"}))["total"], 0);
    assert_eq!(f.run(json!({"op":"list","app":"codex","id":"missing"}))["total"], 0);
}

#[test]
fn codex_index_token_count_private_data_and_paging() {
    let f = Fixture::new(App::Codex);
    f.file(
        "session_index.jsonl",
        &[
            json!({"id":"x","thread_name":"older"}),
            json!({"id":"gone","thread_name":"deleted"}),
            json!({"id":"x","thread_name":"新的标题","updated_at":"2026-02-01T00:00:00Z"}),
        ],
    );
    f.file("sessions/2026/01/12/rollout-synthetic.jsonl",&[
        json!({"type":"session_meta","payload":{"id":"x","cwd":"/work","git":{"branch":"dev"},"source":{"subagent":{"thread_spawn":{"parent_thread_id":"base"}}}}}),
        json!({"type":"turn_context","payload":{"model":"m1","effort":"high"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"secret"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /tmp\nsecret"}]}}),
        json!({"type":"event_msg","payload":{"type":"user_message","message":"First"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"First"}]}}),
        json!({"type":"response_item","payload":{"type":"reasoning","summary":"secret"}}),
        json!({"type":"event_msg","payload":{"type":"agent_reasoning","text":"secret"}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","input":"patch"}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call_output","output":"done"}}),
        json!({"type":"event_msg","payload":{"type":"agent_message","message":"Last"}}),
        json!({"type":"response_item","timestamp":"2026-01-12T00:00:00Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Last"}]}}),
        json!({"type":"event_msg","payload":{"type":"token_count","info":{"model_context_window":128000,
            "total_token_usage":{"input_tokens":4000,"output_tokens":500,"total_tokens":4500},
            "last_token_usage":{"total_tokens":1400}},"rate_limits":{"plan_type":"pro","primary":{"used_percent":12.5,"window_minutes":300}}}})
    ]);
    let list = f.list();
    assert_eq!(list["total"], 1);
    assert_eq!(
        list["sessions"][0],
        json!({"app":"codex","id":"x","title":"新的标题","cwd":"/work","branch":"dev",
        "parentId":"base","model":"m1","effort":"high","updated":1769904000000i64,"used":1400,"input":4000,"output":500,"window":128000,"quota":"pro · 5h 12.5%"})
    );
    let page = |n| f.run(json!({"op":"messages","app":"codex","id":"x","offset":n,"limit":2}));
    assert_eq!(
        page(0),
        json!({"messages":[{"role":"result","text":"done"},{"role":"assistant","text":"Last","time":1768176000000i64}],"more":true})
    );
    assert_eq!(
        page(2),
        json!({"messages":[{"role":"user","text":"First"},{"role":"diff","text":"patch","name":"apply_patch"}],"more":false})
    );
    assert_eq!(
        f.run(json!({"op":"list","q":"secret","fullText":true}))["total"],
        0
    );
    assert_eq!(f.run(json!({"op":"list","q":"LaSt"}))["total"], 0);
    assert_eq!(
        f.run(json!({"op":"list","q":"LaSt","fullText":true}))["total"],
        1
    );
}

#[test]
fn paginated_codex_uses_thread_uuid_and_claude_reads_context_limit() {
    let f = Fixture::new(App::Codex);
    let id = "12345678-1234-1234-1234-123456789123";
    let name = format!("sessions/rollout-test-{id}_eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.jsonl");
    f.file(&name, &[json!({"type":"turn_context","payload":{"model":"sample"}})]);
    assert_eq!(f.list()["sessions"][0]["id"], id);
    let f = Fixture::new(App::Claude);
    f.file("projects/test/abc.jsonl", &[json!({"type":"ai-title","aiTitle":"fixture name"}),json!({"type":"assistant","message":{
        "usage":{"input_tokens":50000,"context_window_size":200000}
    }})]);
    let page = f.list();
    assert_eq!(page["sessions"][0]["title"], "fixture name");
    assert_eq!(page["sessions"][0]["used"], 50000);
    assert_eq!(page["sessions"][0]["window"], 200000);
}

#[test]
fn claude_blocks_cache_updates_and_subagents() {
    let f = Fixture::new(App::Claude);
    let path=f.file("projects/-work/abc.jsonl",&[
        json!({"type":"user","isMeta":true,"message":{"content":"secret"}}),
        json!({"type":"user","gitBranch":"dev","cwd":"/work","sessionId":"abc","timestamp":"2026-01-01T00:00:00Z",
            "message":{"content":"<system-reminder>secret</system-reminder>问题"}}),
        json!({"type":"assistant","message":{"model":"claude","content":[{"type":"thinking","thinking":"secret"},
            {"type":"redacted_thinking","data":"secret"},{"type":"text","text":"answer"},
            {"type":"tool_use","name":"Edit","input":{"file":"a"}}],"usage":{"input_tokens":100,"cache_read_input_tokens":80,"output_tokens":50}}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","content":[{"type":"text","text":"answer2"}]}]}})
    ]);
    f.file("projects/-work/abc/subagents/agent-z.jsonl",&[
        json!({"type":"user","sessionId":"abc","timestamp":"2025-12-31T00:00:00Z","message":{"content":"child"}})
    ]);
    let list = f.list();
    assert_eq!(list["total"], 2);
    assert_eq!(list["sessions"][1]["parentId"], "abc");
    assert_eq!(list["sessions"][1]["id"], "agent-z");
    let s = &list["sessions"][0];
    assert_eq!(s["title"], "问题");
    assert_eq!(s["model"], "claude");
    assert_eq!(s["used"], 230);
    assert_eq!(f.list(), list);
    let all = f.read("abc");
    assert!(!all.to_string().contains("secret"));
    assert_eq!(all["messages"].as_array().unwrap().len(), 4);
    assert_eq!(all["messages"][2]["name"], "Edit");
    assert_eq!(
        f.run(json!({"op":"messages","app":"claude","id":"abc","q":"ANSWER","offset":1}))
            ["messages"],
        json!([{"role":"assistant","text":"answer"}])
    );
    writeln!(
        fs::OpenOptions::new().append(true).open(&path).unwrap(),
        "{}",
        json!({"type":"custom-title","customTitle":"renamed"})
    )
    .unwrap();
    assert_eq!(f.list()["sessions"][0]["title"], "renamed");
    fs::remove_file(path).unwrap();
    assert_eq!(f.list()["total"], 1);
}

#[test]
fn agy_merges_summary_and_transcript_without_duplicate_entries() {
    let f = Fixture::new(App::Agy);
    let dbpath = f.dir.path().join("conversation_summaries.db");
    let db = Connection::open(&dbpath).unwrap();
    db.execute_batch("CREATE TABLE conversation_summaries(conversation_id TEXT,summary TEXT,last_modified INTEGER);
        INSERT INTO conversation_summaries VALUES('a','DB title',1770000000);").unwrap();
    drop(db);
    let before = fs::read(&dbpath).unwrap();
    f.file("metadata/cache.json",&[json!({"summaries":{"a":{"cwd":"/synthetic","model":"test","effort":"medium"},"b":{"summary":"metadata only"}}})]);
    f.file("brain/a/.system_generated/logs/transcript.jsonl",&[
        json!({"role":"system","content":"hidden"}),
        json!({"role":"user","timestamp":"2026-01-10T00:00:00Z","content":"<USER_REQUEST>question</USER_REQUEST>\nhidden"}),
        json!({"role":"model","parts":[{"thought":true,"text":"hidden"},{"text":"reply"}],
            "usageMetadata":{"promptTokenCount":800,"candidatesTokenCount":75,"totalTokenCount":900},"tokensPerSecond":12.5})
    ]);
    let list = f.list();
    assert_eq!(list["total"], 2);
    assert_eq!(
        list["sessions"][0],
        json!({"app":"agy","id":"a","title":"DB title","updated":1770000000000i64,"cwd":"/synthetic",
        "input":800,"output":75,"used":900,"speed":12.5,"model":"test","effort":"medium"})
    );
    assert_eq!(
        f.read("a")["messages"],
        json!([{"role":"user","text":"question","time":1768003200000i64},{"role":"assistant","text":"reply"}])
    );
    assert_eq!(f.read("b"), json!({"messages":[],"more":false}));
    assert_eq!(fs::read(dbpath).unwrap(), before);
}

#[test]
fn opencode_sqlite_wal_changes_and_parts() {
    let f = Fixture::new(App::Opencode);
    let path = f.dir.path().join("opencode.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(r#"PRAGMA journal_mode=WAL;
        CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,time_updated INTEGER);
        CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
        CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session VALUES('ses_1','parent','/project','title',1770000001000);
        INSERT INTO message VALUES('m1','ses_1',1770000000000,'{"role":"user"}'),
          ('m2','ses_1',1770000001000,'{"role":"assistant","modelID":"unit","variant":"high","tokens":{"input":10,"output":8,"cache":{"read":6}}}');
        INSERT INTO part VALUES('p1','m1',1770000000000,'{"type":"text","text":"hello"}'),
          ('p2','m1',1770000000001,'{"type":"text","synthetic":true,"text":"secret"}'),
          ('p3','m2',1770000001000,'{"type":"reasoning","text":"secret"}'),
          ('p4','m2',1770000001001,'{"type":"tool","tool":"write","state":{"input":{"path":"x"},"output":"written","metadata":{"diff":"+line"}}}'),
          ('p5','m2',1770000001002,'{"type":"text","text":"done"}');"#).unwrap();
    assert_eq!(
        f.list()["sessions"][0],
        json!({"app":"opencode","id":"ses_1","title":"title","updated":1770000001000i64,
        "cwd":"/project","parentId":"parent","model":"unit","effort":"high","input":10,"output":8,"used":24})
    );
    let page = f.run(json!({"op":"messages","id":"ses_1","app":"opencode","offset":1,"limit":3}));
    assert_eq!(page["messages"][0]["role"], "tool");
    assert_eq!(page["messages"][1]["text"], "written");
    assert_eq!(page["messages"][2]["role"], "diff");
    assert_eq!(page["more"], true);
    assert!(!f.read("ses_1").to_string().contains("secret"));
    db.execute("UPDATE session SET title='changed'", [])
        .unwrap();
    assert_eq!(f.list()["sessions"][0]["title"], "changed");
}

#[test]
fn opencode_v2_and_v1_share_a_custom_database() {
    let mut f = Fixture::new(App::Opencode);
    let data = f.dir.path().join("opencode");
    fs::create_dir_all(&data).unwrap();
    let path = data.join("custom.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(r#"PRAGMA journal_mode=WAL;
        CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,time_updated INTEGER);
        CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
        CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session VALUES('legacy','v1 history',1760000000000),('migrated','stale',1765000000000);
        INSERT INTO message VALUES('old','legacy',1760000000000,'{"role":"user"}');
        INSERT INTO part VALUES('a','old',1760000000001,'{"type":"text","text":"older prompt"}');
        CREATE TABLE session_v2(id TEXT PRIMARY KEY,parent_id TEXT,title TEXT,directory TEXT,
            model TEXT,tokens_input INTEGER,tokens_output INTEGER,time_updated INTEGER);
        CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
        CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,time_created INTEGER,data TEXT);
        INSERT INTO session_v2 VALUES('migrated','legacy','v2 history','/work',
            '{"id":"model-2","variant":"high"}',345,77,1770000001000);
        INSERT INTO session_message VALUES
            ('z','migrated','user',1,1770000000000,'{"text":"question"}'),
            ('y','migrated','synthetic',2,1770000000000,'{"text":"secret"}'),
            ('x','migrated','system',3,1770000000000,'{"text":"secret"}'),
            ('a','migrated','assistant',4,1770000000000,'{"tokens":{"input":40,"output":9,"reasoning":2,"cache":{"read":6,"write":1}}}');
        INSERT INTO session_part VALUES
            ('a','migrated',3,'text',1770000000100,'{"text":"final answer"}'),
            ('a','migrated',2,'tool',1770000000100,'{"name":"read","state":{"input":{"path":"hello"},"content":[{"type":"text","text":"tool answer"}]}}'),
            ('a','migrated',1,'reasoning',1770000000100,'{"text":"secret"}'),
            ('a','migrated',0,'text',1770000000100,'{"text":"start"}');"#).unwrap();
    f.homes = catalog::configured_homes(None, |k| match k {
        "XDG_DATA_HOME" => Some(f.dir.path().to_owned()),
        "OPENCODE_DB_PATH" => Some("custom.sqlite".into()),
        _ => None,
    });
    let list = f.list();
    assert_eq!(list["total"], 2);
    assert_eq!(
        list["sessions"][0],
        json!({"app":"opencode","id":"migrated","parentId":"legacy","cwd":"/work",
        "updated":1770000001000i64,"title":"v2 history","model":"model-2","effort":"high","used":58,"input":345,"output":77})
    );
    assert_eq!(f.read("legacy")["messages"][0]["text"], "older prompt");
    let messages = f.read("migrated");
    let items = messages["messages"].as_array().unwrap();
    assert_eq!(items.len(), 5);
    assert_eq!(
        items[0],
        json!({"role":"user","text":"question","time":1770000000000i64})
    );
    assert_eq!(items[1]["text"], "start");
    assert_eq!(items[2]["name"], "read");
    assert_eq!(items[3]["role"], "result");
    assert_eq!(items[4]["text"], "final answer");
    let filtered = f.run(
        json!({"op":"messages","app":"opencode","id":"migrated","q":"answer","limit":1,"offset":1}),
    );
    assert_eq!(filtered["messages"][0]["text"], "tool answer");
    assert_eq!(filtered["more"], false);
    assert_eq!(
        f.run(json!({"op":"list","q":"secret","fullText":true}))["total"],
        0
    );
    db.execute("UPDATE session_v2 SET title='updated'", [])
        .unwrap();
    assert_eq!(f.list()["sessions"][0]["title"], "updated");
    f.homes = catalog::configured_homes(None, |key| {
        (key == "OPENCODE_DB_PATH").then(|| path.clone())
    });
    assert_eq!(f.list()["total"], 2);
    db.execute_batch("DROP TABLE part; DROP TABLE message; DROP TABLE session;")
        .unwrap();
    assert_eq!(f.list()["total"], 1);
    assert_eq!(f.read("migrated"), messages);
    f.homes = catalog::configured_homes(None, |key| {
        (key == "OPENCODE_DB_PATH").then(|| data.join("missing.sqlite"))
    });
    assert!(execute(
        json!({"op":"messages","app":"opencode","id":"migrated"}),
        &f.homes,
        &f.cache
    )
    .is_err());
    assert_eq!(f.list()["total"], 0);
    assert!(!data.join("missing.sqlite").exists());
}

#[test]
fn agy_conversation_metadata_file_uris_and_last_modified_time() {
    let f = Fixture::new(App::Agy);
    f.file("cache/conversation_metadata.json",&[json!({
        "linux":{"summary":"cache","workspace_uris":["https://example.invalid","file:///tmp/a%20b/%E7%A4%BA%E4%BE%8B"],"last_modified_time":"2026-02-01T00:00:00.345Z"},
        "win":{"title":"cached","workspace_uris":"[\"file:///C%3A/Repo%20One\"]","last_modified_time":{"seconds":"1769670000","nanos":23000000}}
    })]);
    let cached = f.list();
    assert_eq!(cached["total"], 2);
    assert_eq!(cached["sessions"][1]["cwd"], "C:/Repo One");
    assert_eq!(cached["sessions"][1]["updated"], 1769670000023i64);
    let db = Connection::open(f.dir.path().join("conversation_summaries.db")).unwrap();
    db.execute_batch(r#"CREATE TABLE conversation_summaries(conversation_id TEXT,summary TEXT,workspace_uris TEXT,last_modified_time INTEGER);
        INSERT INTO conversation_summaries VALUES ('win','updated','["file:///D:/Repo%20Two"]',1770000001000),
        ('server','share','["file://host/path%23name"]',1760000000);"#).unwrap();
    let list = f.list();
    assert_eq!(list["total"], 3);
    assert_eq!(
        list["sessions"][0],
        json!({"app":"agy","id":"win","title":"updated","cwd":"D:/Repo Two","updated":1770000001000i64})
    );
    assert_eq!(
        list["sessions"][1],
        json!({"app":"agy","id":"linux","title":"cache","cwd":"/tmp/a b/示例","updated":1769904000345i64})
    );
    assert_eq!(list["sessions"][2]["cwd"], "//host/path#name");
    assert_eq!(list["sessions"][2]["updated"], 1760000000000i64);
    assert_eq!(f.run(json!({"op":"list","q":"示例"}))["total"], 1);
}

#[test]
fn rows_cross_blocks_search_ignores_preview_and_bad_rows() {
    let f = Fixture::new(App::Claude);
    let path = f.file(
        "projects/p/a.jsonl",
        &[
            claude("first"),
            claude(&"汉".repeat(60000)),
            claude("middle needle"),
            claude(&"文".repeat(60000)),
            claude(&"x".repeat(jsonl::MAX_LINE + 1)),
            claude("last"),
        ],
    );
    fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"{\"partial\":")
        .unwrap();
    let result = f.read("a");
    assert_eq!(result["messages"].as_array().unwrap().len(), 5);
    assert_eq!(result["messages"][0]["text"], "first");
    assert_eq!(result["messages"][4]["text"], "last");
    assert!(result["messages"][1]["text"]
        .as_str()
        .unwrap()
        .ends_with('…'));
    assert_eq!(
        f.run(json!({"op":"list","q":"needle","fullText":true}))["total"],
        1
    );
}

#[test]
fn output_limits_and_request_validation() {
    let f = Fixture::new(App::Claude);
    f.file(
        "projects/p/large.jsonl",
        &(0..40)
            .map(|i| claude(&format!("{i} {}", "\t".repeat(32000) + "x")))
            .collect::<Vec<_>>(),
    );
    let result = f.read("large");
    let count = result["messages"].as_array().unwrap().len();
    assert!(count > 0 && count < 40);
    assert_eq!(result["more"], true);
    assert!(result.to_string().len() < PAGE_BYTES + 64);
    assert!(result["messages"][count - 1]["text"]
        .as_str()
        .unwrap()
        .starts_with("39 "));
    let next = f.run(json!({"op":"messages","app":"claude","id":"large","offset":count}));
    assert!(next["messages"].as_array().unwrap().last().unwrap()["text"]
        .as_str()
        .unwrap()
        .starts_with(&format!("{} ", 39 - count)));
    for req in [
        json!({"op":"list","root":"../"}),
        json!({"op":"messages","app":"claude","id":"../../x"}),
        json!({"op":"messages","app":"claude","id":"C:\\file"}),
        json!({"op":"messages","app":"claude","id":"missing"}),
        json!({"op":"messages","app":"unknown","id":"a"}),
        json!({"op":"list","offset":-1}),
        json!({"op":"list","q":"a".repeat(1025)}),
    ] {
        assert!(execute(req, &f.homes, &f.cache).is_err());
    }
}

#[test]
fn external_paths_are_outside_the_catalog() {
    let f = Fixture::new(App::Claude);
    let other = Fixture::new(App::Claude);
    other.file("projects/p/out.jsonl", &[claude("external")]);
    let root = f.dir.path().canonicalize().unwrap();
    assert!(catalog::inside(&root, &other.dir.path().join("projects/p/out.jsonl")).is_none());
    assert_eq!(f.list()["total"], 0);
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        other.dir.path().join("projects"),
        f.dir.path().join("projects"),
    )
    .unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(
        other.dir.path().join("projects"),
        f.dir.path().join("projects"),
    )
    .is_err()
    {
        // Creating a symlink requires developer mode on some Windows setups.
        return;
    }
    assert_eq!(f.list()["total"], 0);
}

#[test]
fn changing_home_drops_cached_paths_and_stale_results() {
    let mut f = Fixture::new(App::Claude);
    let other = Fixture::new(App::Claude);
    f.file("projects/p/id.jsonl", &[claude("old")]);
    other.file("projects/p/id.jsonl", &[claude("new")]);
    assert_eq!(f.read("id")["messages"][0]["text"], "old");
    f.homes.clone_from(&other.homes);
    assert_eq!(f.read("id")["messages"][0]["text"], "new");
    f.homes.clear();
    assert!(execute(
        json!({"op":"messages","app":"claude","id":"id"}),
        &f.homes,
        &f.cache
    )
    .is_err());
}

#[test]
fn agy_step_transcript_and_nested_metadata() {
    let f = Fixture::new(App::Agy);
    f.file("conversations/metadata/steps.json",&[json!({"summary":"steps title",
        "workspaces":[{"workspaceFolderAbsoluteUri":"file:///work"}],"lastModifiedTime":{"seconds":"1770100000","nanos":123000000}})]);
    f.file("brain/steps/.system_generated/logs/transcript.jsonl",&[
        json!({"type":"USER_INPUT","content":"go"}),
        json!({"type":"THINKING","role":"assistant","content":"hidden"}),
        json!({"type":"PLANNER_RESPONSE","content":"using tool","tool_calls":[{"name":"open","arguments":"data"}]}),
        json!({"type":"TOOL_RESULT","name":"open","content":"ok"}),
        json!({"type":"PLANNER_RESPONSE","content":"<think>hidden</think>done"})
    ]);
    let list = f.list();
    assert_eq!(list["total"], 1);
    assert_eq!(list["sessions"][0]["cwd"], "file:///work");
    assert_eq!(list["sessions"][0]["title"], "steps title");
    assert_eq!(
        f.read("steps")["messages"],
        json!([
            {"role":"user","text":"go"},{"role":"assistant","text":"using tool"},
            {"role":"tool","name":"open","text":"data"},{"role":"result","name":"open","text":"ok"},
            {"role":"assistant","text":"done"}
        ])
    );
}

#[test]
fn list_across_apps_stable_ties_and_offset() {
    let mut f = Fixture::new(App::Claude);
    f.homes.push((App::Codex, f.dir.path().to_owned()));
    for id in ["b", "a"] {
        f.file(
            &format!("projects/p/{id}.jsonl"),
            &[json!({"type":"user","timestamp":"2026-01-01T00:00:00Z","message":{"content":id}})],
        );
    }
    f.file(
        "archived_sessions/c.jsonl",
        &[json!({"type":"session_meta","timestamp":"2026-03-01T00:00:00Z","payload":{"id":"c"}})],
    );
    let result = f.run(json!({"op":"list","offset":1,"limit":1}));
    assert_eq!(result["total"], 3);
    assert_eq!(result["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(result["sessions"][0]["id"], "a");
    assert_eq!(f.list()["sessions"][0]["id"], "c");
    assert_eq!(
        f.run(json!({"op":"list","offset":3}))["sessions"],
        json!([])
    );
}
