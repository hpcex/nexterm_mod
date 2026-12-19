use super::metadata::{text, time};
use super::{clip, App, Message, PAGE_BYTES};
use serde_json::Value;

pub(super) struct Page<'a> {
    query: &'a str,
    skip: usize,
    limit: usize,
    bytes: usize,
    previous: Option<Message>,
    pub items: Vec<Message>,
    pub more: bool,
}

impl<'a> Page<'a> {
    pub(super) fn new(query: &'a str, skip: usize, limit: usize) -> Self {
        Self {
            query,
            skip,
            limit,
            bytes: 0,
            previous: None,
            items: Vec::new(),
            more: false,
        }
    }

    // Rows arrive newest first. A row can contain multiple chronological parts.
    pub(super) fn add(&mut self, messages: Vec<Message>) -> bool {
        for msg in messages.into_iter().rev() {
            // Codex records both event_msg and response_item for the same text.
            let duplicate = self.previous.as_ref().is_some_and(|last| {
                last.role == msg.role && last.text == msg.text && last.name == msg.name
            });
            if duplicate {
                continue;
            }
            let msg = self.previous.insert(msg);
            if !self.query.is_empty() && !msg.text.to_lowercase().contains(self.query) {
                continue;
            }
            if self.skip > 0 {
                self.skip -= 1;
                continue;
            }
            if self.items.len() >= self.limit {
                self.more = true;
                return true;
            }
            let msg = Message {
                role: msg.role,
                text: clip(&msg.text, 32 * 1024),
                name: msg.name.clone(),
                time: msg.time,
            };
            self.bytes += serde_json::to_vec(&msg).unwrap().len() + 1;
            if self.bytes > PAGE_BYTES {
                self.more = true;
                return true;
            }
            self.items.push(msg);
        }
        false
    }
}

fn visible(s: &str) -> String {
    let mut body = s.trim();
    if let Some((_, request)) = body.split_once("<USER_REQUEST>") {
        body = request
            .split("</USER_REQUEST>")
            .next()
            .unwrap_or_default()
            .trim();
    }
    if [
        "# AGENTS.md instructions",
        "<environment_context>",
        "<permissions instructions>",
        "<developer_instructions>",
        "<user_instructions>",
        "<local-command-caveat>",
        "<command-name>",
        "<local-command-stdout>",
        "<EPHEMERAL_MESSAGE>",
        "<ADDITIONAL_METADATA>",
        "This session is being continued from a previous conversation",
    ]
    .iter()
    .any(|p| body.starts_with(p))
    {
        return String::new();
    }
    let mut body = body.to_owned();
    for (open, close) in [
        ("<system-reminder>", "</system-reminder>"),
        ("<thinking>", "</thinking>"),
        ("<think>", "</think>"),
        ("<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>"),
    ] {
        if body.contains(open) {
            let mut visible = String::new();
            let mut rest = body.as_str();
            while let Some((before, after)) = rest.split_once(open) {
                visible.push_str(before);
                rest = after
                    .split_once(close)
                    .map(|(_, tail)| tail)
                    .unwrap_or_default();
            }
            visible.push_str(rest);
            body = visible;
        }
    }
    body.trim().to_owned()
}

fn hidden(v: &Value) -> bool {
    [
        "isMeta",
        "is_meta",
        "synthetic",
        "ignored",
        "thought",
        "isThinking",
        "is_thinking",
        "is_thought",
        "is_system",
    ]
    .iter()
    .any(|k| v[*k].as_bool() == Some(true))
        || text(v, &["/role", "/source"]).is_some_and(|r| {
            r.eq_ignore_ascii_case("system") || r.eq_ignore_ascii_case("developer")
        })
        || text(v, &["/type", "/kind"]).is_some_and(|kind| {
            let kind = kind.to_ascii_lowercase();
            kind.contains("think")
                || kind.contains("reason")
                || kind.contains("thought")
                || matches!(
                    kind.as_str(),
                    "system" | "system_message" | "developer" | "metadata"
                )
        })
}

fn render(v: &Value) -> String {
    match v {
        Value::String(s) => s.to_owned(),
        Value::Null => String::new(),
        Value::Array(parts) => parts
            .iter()
            .filter(|v| !hidden(v))
            .filter_map(|v| {
                v.as_str().or_else(|| match v["type"].as_str() {
                    Some("text" | "input_text" | "output_text") => v["text"].as_str(),
                    _ => None,
                })
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => v.to_string(),
    }
}

struct Row {
    time: Option<i64>,
    items: Vec<Message>,
}

impl Row {
    fn push(&mut self, role: &'static str, body: &str, name: Option<&str>) {
        let body = visible(body);
        if !body.is_empty() {
            self.items.push(Message {
                role,
                text: body,
                name: name.map(|s| clip(s, 128)),
                time: self.time,
            });
        }
    }

    fn part(&mut self, role: &'static str, v: &Value) {
        if hidden(v) {
            return;
        }
        if let Some(body) = v.as_str() {
            self.push(role, body, None);
            return;
        }
        let kind = text(v, &["/type", "/kind"])
            .unwrap_or_default()
            .to_ascii_lowercase();
        let name = text(v, &["/name", "/tool", "/toolName", "/tool_name"]);
        if let Some(call) = v.get("functionCall") {
            self.push("tool", &render(&call["args"]), call["name"].as_str());
        } else if let Some(result) = v.get("functionResponse") {
            self.push(
                "result",
                &render(&result["response"]),
                result["name"].as_str(),
            );
        } else {
            match kind.as_str() {
                "text" | "input_text" | "output_text" | "" => {
                    if let Some(body) = text(v, &["/text", "/content"]) {
                        self.push(role, body, None);
                    }
                }
                "tool_use" | "function_call" | "custom_tool_call" | "tool_call"
                | "server_tool_use" | "tool" => {
                    let args = v
                        .get("arguments")
                        .or_else(|| v.get("input"))
                        .or_else(|| v.get("args"))
                        .or_else(|| v.get("content"))
                        .or_else(|| v.pointer("/state/input"));
                    let input = args.map(render).unwrap_or_default();
                    let role = if name == Some("apply_patch") {
                        "diff"
                    } else {
                        "tool"
                    };
                    self.push(
                        role,
                        if input.is_empty() {
                            name.unwrap_or_default()
                        } else {
                            &input
                        },
                        name,
                    );
                    if let Some(out) = v
                        .pointer("/state/output")
                        .or_else(|| v.pointer("/state/content"))
                        .or_else(|| v.pointer("/state/error"))
                    {
                        self.push("result", &render(out), name);
                    }
                    if let Some(diff) = text(v, &["/state/metadata/diff"]) {
                        self.push("diff", diff, name);
                    }
                }
                "tool_result"
                | "function_call_output"
                | "custom_tool_call_output"
                | "tool_output" => {
                    if let Some(out) = v
                        .get("output")
                        .or_else(|| v.get("content"))
                        .or_else(|| v.get("result"))
                    {
                        self.push("result", &render(out), name);
                    }
                }
                "diff" | "patch" => {
                    if let Some(diff) = text(v, &["/diff", "/patch", "/text"]) {
                        self.push("diff", diff, name);
                    } else if let Some(files) = v["files"].as_array() {
                        self.push(
                            "diff",
                            &files
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("\n"),
                            name,
                        );
                    }
                }
                _ => {}
            }
        }
    }

    fn content(&mut self, role: &'static str, content: &Value) {
        if let Some(parts) = content.as_array() {
            for part in parts {
                self.part(role, part);
            }
        } else {
            self.part(role, content);
        }
    }
}

fn role(v: &Value) -> Option<&'static str> {
    match text(v, &["/role", "/source", "/type"])?
        .to_ascii_lowercase()
        .as_str()
    {
        "user" | "human" | "user_input" | "user_message" => Some("user"),
        "assistant" | "model" | "planner_response" | "agent_message" | "model_response" => {
            Some("assistant")
        }
        "tool" | "tool_call" | "tool_use" => Some("tool"),
        "tool_result" | "tool_output" | "result" => Some("result"),
        _ => None,
    }
}

pub(super) fn decode(app: App, row: &Value) -> Vec<Message> {
    if hidden(row) {
        return Vec::new();
    }
    let mut out = Row {
        time: time(row),
        items: Vec::new(),
    };
    match app {
        App::Codex => {
            let v = &row["payload"];
            if hidden(v) {
                return Vec::new();
            }
            match (row["type"].as_str(), v["type"].as_str()) {
                (Some("response_item"), Some("message")) => {
                    if let Some(role) = role(v) {
                        out.content(role, &v["content"]);
                    }
                }
                (Some("response_item"), _) => out.part("assistant", v),
                (Some("event_msg"), Some("user_message" | "agent_message")) => {
                    if let Some(role) = role(v) {
                        out.content(role, &v["message"]);
                    }
                }
                (Some("event_msg"), Some("turn_diff")) => {
                    if let Some(diff) = text(v, &["/unified_diff", "/diff"]) {
                        out.push("diff", diff, None);
                    }
                }
                (Some("event_msg"), Some("warning" | "error" | "turn_aborted")) => {
                    if let Some(s) = text(v, &["/message", "/reason"]) {
                        out.push("event", s, None);
                    }
                }
                _ => {}
            }
        }
        App::Claude => {
            let message = &row["message"];
            if matches!(row["type"].as_str(), Some("user" | "assistant")) && !hidden(message) {
                if let Some(role) = role(row) {
                    out.content(role, &message["content"]);
                }
            }
        }
        App::Agy => {
            let v = row.get("message").filter(|v| v.is_object()).unwrap_or(row);
            if hidden(v) {
                return Vec::new();
            }
            if let Some(role) = role(v).or_else(|| role(row)) {
                if matches!(role, "tool" | "result") && v.get("type").is_some() {
                    out.part(role, v);
                } else if let Some(content) = v
                    .get("content")
                    .or_else(|| v.get("parts"))
                    .or_else(|| v.get("text"))
                    .or_else(|| v.get("message"))
                    .or_else(|| v.get("response"))
                {
                    out.content(role, content);
                }
                if let Some(calls) = v
                    .get("toolCalls")
                    .or_else(|| v.get("tool_calls"))
                    .and_then(Value::as_array)
                {
                    for call in calls {
                        let call = call.get("function").unwrap_or(call);
                        let name = text(call, &["/name", "/toolName"]);
                        let input = call
                            .get("arguments")
                            .or_else(|| call.get("args"))
                            .map(render)
                            .unwrap_or_default();
                        out.push(
                            "tool",
                            if input.is_empty() {
                                name.unwrap_or_default()
                            } else {
                                &input
                            },
                            name,
                        );
                    }
                }
            }
        }
        App::Opencode => {}
    }
    out.items
}

pub(super) fn opencode(message: &Value, part: &Value, created: i64) -> Vec<Message> {
    let mut out = Row {
        time: Some(created),
        items: Vec::new(),
    };
    if let Some(role) = role(message).filter(|_| !hidden(message)) {
        out.part(role, part);
    }
    out.items
}
