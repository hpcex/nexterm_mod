use super::{clip, jsonl, messages, valid_id, App, Session};
use percent_encoding::percent_decode_str;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

pub(super) fn text<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| {
        v.pointer(k)?
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}

fn number(v: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| {
        let n = v.pointer(k)?;
        n.as_u64().or_else(|| n.as_str()?.parse().ok())
    })
}

fn timestamp(value: &Value) -> Option<i64> {
    if let Some(s) = value.as_str() {
        if let Ok(date) = chrono::DateTime::parse_from_rfc3339(s) {
            return Some(date.timestamp_millis());
        }
    }
    if let Some(seconds) = number(value, &["/seconds"]) {
        return i64::try_from(
            seconds
                .checked_mul(1000)?
                .checked_add(number(value, &["/nanos"]).unwrap_or(0) / 1_000_000)?,
        )
        .ok();
    }
    let n = value.as_i64().or_else(|| value.as_str()?.parse().ok())?;
    Some(match n {
        1..=9_999_999_999 => n * 1000,
        1_000_000_000_000_000_000.. => n / 1_000_000,
        1_000_000_000_000_000.. => n / 1000,
        _ => n,
    })
}

// The agent may be on another OS. Recognize both drive letters and Unix
// paths without resolving the recorded workspace on this machine.
fn workspace_path(uris: &Value) -> Option<String> {
    let parsed;
    let uris = if let Some(json) = uris.as_str() {
        parsed = serde_json::from_str::<Value>(json).ok()?;
        &parsed
    } else {
        uris
    };
    uris.as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find_map(|uri| {
            let uri = uri
                .trim()
                .strip_prefix("file://")?
                .split(['?', '#'])
                .next()?;
            let path = percent_decode_str(uri).decode_utf8().ok()?;
            let path = path
                .strip_prefix("localhost")
                .filter(|s| s.starts_with('/'))
                .unwrap_or(&path);
            if path.is_empty() || path.contains('\0') {
                return None;
            }
            let path = match path.as_bytes() {
                [b'/', drive, b':', b'/', ..] if drive.is_ascii_alphabetic() => &path[1..],
                [b'/', ..] => path,
                _ => return Some(clip(&format!("//{path}"), 2048)),
            };
            Some(clip(path, 2048))
        })
}

pub(super) fn time(v: &Value) -> Option<i64> {
    [
        "/timestamp",
        "/time/created",
        "/time",
        "/created_at",
        "/createdAt",
        "/createTime",
        "/timestamp_ms",
        "/ts",
    ]
    .iter()
    .find_map(|k| timestamp(v.pointer(k)?))
}

fn quota(v: &Value) -> Option<String> {
    let limits = v.get("rate_limits").or_else(|| v.get("rateLimits"))?;
    let mut parts = Vec::new();
    if let Some(plan) = text(limits, &["/plan_type", "/planType"]) {
        parts.push(clip(plan, 64));
    }
    for key in ["primary", "secondary", "five_hour", "seven_day"] {
        let window = &limits[key];
        if let Some(percent) = window["used_percent"]
            .as_f64()
            .or_else(|| window["utilization"].as_f64())
        {
            let label = match window["window_minutes"].as_u64() {
                Some(m) if m % 1440 == 0 => format!("{}d", m / 1440),
                Some(m) if m % 60 == 0 => format!("{}h", m / 60),
                Some(m) => format!("{m}m"),
                None => key.into(),
            };
            parts.push(format!("{label} {percent}%"));
        }
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

impl Session {
    fn new(app: App, id: &str) -> Option<Self> {
        valid_id(id).then(|| Self {
            app,
            id: id.to_owned(),
            title: String::new(),
            cwd: String::new(),
            updated: 0,
            branch: None,
            parent_id: None,
            continued_in: None,
            model: None,
            effort: None,
            used: None,
            window: None,
            input: None,
            output: None,
            speed: None,
            quota: None,
        })
    }

    pub(super) fn from_path(app: App, path: &Path) -> Option<Self> {
        let stem = path.file_stem()?.to_str()?;
        let id = match app {
            App::Agy => path.ancestors().nth(3)?.file_name()?.to_str()?,
            App::Codex if stem.starts_with("rollout-") => {
                // Paginated rollouts append a second UUID after the thread ID.
                let base = stem.split_once('_').map_or(stem, |(base, _)| base);
                base.get(base.len().saturating_sub(36)..)
                    .filter(|s| uuid::Uuid::parse_str(s).is_ok())
                    .unwrap_or(stem)
            }
            _ => stem,
        };
        let mut s = Self::new(app, id)?;
        if app == App::Claude && path.parent()?.ends_with("subagents") {
            s.parent_id = path
                .ancestors()
                .nth(2)?
                .file_name()?
                .to_str()
                .filter(|p| valid_id(p))
                .map(str::to_owned);
        }
        Some(s)
    }

    pub(super) fn observe(&mut self, v: &Value) {
        let kind = v["type"].as_str().unwrap_or_default();
        if self.app == App::Claude && kind == "continued-in" {
            if let Some(next) = text(v, &["/continuedInSessionId"]).filter(|s| valid_id(s)) {
                self.continued_in = Some(next.to_owned());
            }
        }
        self.updated = self.updated.max(time(v).unwrap_or_default());
        let payload = v.get("payload").unwrap_or(v);
        let meta = match self.app {
            App::Codex => matches!(kind, "session_meta" | "turn_context" | "event_msg"),
            App::Claude => true,
            App::Agy => true,
            App::Opencode => false,
        };
        if meta {
            let id = match self.app {
                App::Codex if kind == "session_meta" => text(payload, &["/id"]),
                App::Claude if self.parent_id.is_none() => text(v, &["/sessionId"]),
                _ => None,
            };
            if let Some(id) = id.filter(|id| valid_id(id)) {
                self.id = id.to_owned();
            }
            self.fields(payload);
            if let Some(message) = v.get("message") {
                self.stats(message);
            }
            if let Some(meta) = v.get("metadata") {
                self.stats(meta);
            }
        }
        if self.title.is_empty() {
            if let Some(msg) = messages::decode(self.app, v)
                .into_iter()
                .find(|m| m.role == "user")
            {
                self.title = clip(msg.text.lines().next().unwrap_or_default(), 240);
            }
        }
    }

    fn fields(&mut self, v: &Value) {
        if let Some(s) = text(
            v,
            &["/customTitle", "/aiTitle", "/thread_name", "/title", "/name_override"],
        ) {
            self.title = clip(s, 512);
        }
        if let Some(s) = text(
            v,
            &[
                "/cwd",
                "/directory",
                "/workspacePath",
                "/workspace_path",
                "/workspaceUri",
                "/workspace_uri",
                "/workspaces/0/workspaceFolderAbsoluteUri",
                "/workspaces/0/workspaceUri",
                "/workspaces/0/workspace_folder_absolute_uri",
                "/workspaces/0/workspace_uri",
                "/workspaceFolderAbsoluteUri",
                "/workspace_folder_absolute_uri",
                "/workspace",
            ],
        ) {
            self.cwd = clip(s, 2048);
        } else if self.app == App::Agy {
            if let Some(cwd) =
                workspace_path(&v["workspace_uris"]).or_else(|| workspace_path(&v["workspaceUris"]))
            {
                self.cwd = cwd;
            }
        }
        if let Some(s) = text(v, &["/gitBranch", "/git/branch", "/branch", "/git_branch"]) {
            self.branch = Some(clip(s, 256));
        }
        if let Some(s) = text(
            v,
            &[
                "/parent_id",
                "/parentId",
                "/parentSessionId",
                "/forked_from_id",
                "/source/subagent/thread_spawn/parent_thread_id",
            ],
        )
        .filter(|s| valid_id(s))
        {
            self.parent_id = Some(s.to_string());
        }
        self.stats(v);
    }

    pub(super) fn stats(&mut self, v: &Value) {
        if let Some(model) = text(
            v,
            &[
                "/model",
                "/modelID",
                "/model_id",
                "/model/modelID",
                "/model/id",
                "/modelName",
                "/model_name",
                "/collaboration_mode/settings/model",
            ],
        )
        .filter(|m| *m != "<synthetic>")
        {
            self.model = Some(clip(model, 160));
        }
        if let Some(effort) = text(
            v,
            &[
                "/effort",
                "/reasoning_effort",
                "/reasoningEffort",
                "/reasoning/effort",
                "/collaboration_mode/settings/reasoning_effort",
                "/variant",
                "/model/variant",
                "/effortLevel",
            ],
        ) {
            self.effort = Some(clip(effort, 64));
        }
        self.window = number(
            v,
            &[
                "/info/model_context_window",
                "/model_context_window",
                "/contextWindow",
                "/context_window",
                "/context_window_size",
                "/contextWindowSize",
                "/limit/context",
                "/context_window/size",
                "/context_window/context_window_size",
                "/usage/context_window_size",
                "/usage/contextWindow",
            ],
        )
        .filter(|size| *size > 0)
        .or(self.window);
        let usage = v
            .pointer("/info/total_token_usage")
            .or_else(|| v.pointer("/info/last_token_usage"))
            .or_else(|| v.get("usage"))
            .or_else(|| v.get("tokens"))
            .or_else(|| v.get("usageMetadata"))
            .or_else(|| v.get("usage_metadata"))
            .unwrap_or(v);
        let input = number(
            usage,
            &[
                "/input_tokens",
                "/input",
                "/promptTokenCount",
                "/prompt_tokens",
                "/inputTokens",
            ],
        );
        let output = number(
            usage,
            &[
                "/output_tokens",
                "/output",
                "/candidatesTokenCount",
                "/completion_tokens",
                "/outputTokens",
            ],
        );
        self.input = input.or(self.input);
        self.output = output.or(self.output);
        self.used = number(
            v,
            &[
                "/info/last_token_usage/total_tokens",
                "/context_used",
                "/contextUsed",
                "/used",
                "/context_window/used_tokens",
            ],
        )
        .or_else(|| {
            number(
                usage,
                &[
                    "/total_tokens",
                    "/total",
                    "/totalTokenCount",
                    "/totalTokens",
                ],
            )
        })
        .or_else(|| {
            input.map(|n| {
                // Claude and OpenCode count cache reads/writes separately from input.
                let read = number(usage, &["/cache_read_input_tokens", "/cache/read"]).unwrap_or(0);
                let write =
                    number(usage, &["/cache_creation_input_tokens", "/cache/write"]).unwrap_or(0);
                let reasoning = if self.app == App::Opencode {
                    number(usage, &["/reasoning"]).unwrap_or(0)
                } else {
                    0
                };
                n.saturating_add(read)
                    .saturating_add(write)
                    .saturating_add(reasoning)
                    .saturating_add(output.unwrap_or(0))
            })
        })
        .or(self.used);
        self.speed = [
            "/tokens_per_second",
            "/tokensPerSecond",
            "/output_tokens_per_second",
            "/speed",
            "/usage/tokens_per_second",
        ]
        .iter()
        .find_map(|k| v.pointer(k)?.as_f64())
        .filter(|n| *n >= 0.0)
        .or(self.speed);
        self.quota = quota(v)
            .or_else(|| text(v, &["/quota", "/subscription", "/plan_type"]).map(|s| clip(s, 256)))
            .or_else(|| self.quota.take());
    }

    pub(super) fn summary(app: App, v: &Value, fallback: &str) -> Option<Self> {
        let id = text(
            v,
            &[
                "/conversation_id",
                "/conversationId",
                "/cascade_id",
                "/cascadeId",
                "/id",
                "/session_id",
                "/sessionId",
                "/key",
            ],
        )
        .unwrap_or(fallback);
        let mut s = Self::new(app, id)?;
        for row in [
            v,
            &v["summary"],
            &v["metadata"],
            &v["value"],
            &v["data"],
            &v["summary_json"],
        ] {
            if !row.is_object() {
                continue;
            }
            s.fields(row);
            if s.title.is_empty() {
                if let Some(title) = text(row, &["/summary", "/displayName", "/name"]) {
                    s.title = clip(title, 512);
                }
            }
            let updated = [
                "/time_updated",
                "/last_modified_time",
                "/updated_at",
                "/updatedAt",
                "/last_modified",
                "/lastModified",
                "/lastModifiedTime",
                "/lastUpdated",
                "/last_updated",
                "/last_modified_ms",
                "/last_updated_at",
                "/updated_at_ms",
                "/updateTime",
                "/updated",
                "/time_created",
            ]
            .iter()
            .find_map(|k| timestamp(row.pointer(k)?))
            .or_else(|| time(row));
            s.updated = s.updated.max(updated.unwrap_or_default());
        }
        Some(s)
    }

    pub(super) fn overlay(&mut self, row: &Self) {
        if !row.title.is_empty() {
            self.title.clone_from(&row.title);
        }
        if !row.cwd.is_empty() {
            self.cwd.clone_from(&row.cwd);
        }
        self.updated = self.updated.max(row.updated);
        macro_rules! fill {
            ($($name:ident),+) => {
                $(if self.$name.is_none() {
                    self.$name.clone_from(&row.$name);
                })+
            }
        }
        fill!(branch, parent_id, continued_in, model, effort, used, window, input, output, speed, quota);
    }
}

pub(super) fn codex_index(path: &Path) -> Option<Vec<Session>> {
    let mut rows = HashMap::new();
    jsonl::backwards(path, |v| {
        if let Some(s) = Session::summary(App::Codex, &v, "") {
            rows.entry(s.id.clone()).or_insert(s);
        }
        false
    })
    .ok()?;
    Some(rows.into_values().collect())
}

pub(super) fn agy_cache(path: &Path) -> Option<Vec<Session>> {
    let v: Value = serde_json::from_reader(File::open(path).ok()?.take(16 * 1024 * 1024)).ok()?;
    let data = v
        .get("conversations")
        .or_else(|| v.get("summaries"))
        .or_else(|| v.get("conversation_metadata"))
        .or_else(|| v.get("conversationMetadata"))
        .unwrap_or(&v);
    let mut rows = Vec::new();
    if let Some(items) = data.as_array() {
        rows.extend(
            items
                .iter()
                .filter_map(|item| Session::summary(App::Agy, item, "")),
        );
    } else if let Some(row) = Session::summary(App::Agy, data, "") {
        rows.push(row);
    } else if data.get("summary").is_some() || data.get("title").is_some() {
        let id = path.file_stem()?.to_str()?;
        rows.extend(Session::summary(App::Agy, data, id));
    } else if let Some(map) = data.as_object() {
        for (id, item) in map {
            if item.is_object() {
                rows.extend(Session::summary(App::Agy, item, id));
            }
        }
        if rows.is_empty() {
            let stem = path.file_stem()?.to_str()?;
            if !matches!(
                stem,
                "metadata" | "metadata_cache" | "conversation_summaries" | "conversation_metadata"
            ) {
                rows.extend(Session::summary(App::Agy, data, stem));
            }
        }
    }
    Some(rows)
}
