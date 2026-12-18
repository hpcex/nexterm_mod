//! Typed views of OpenCollection JSON, for running requests. Lenient: unknown fields are ignored
//! and missing ones take Bruno's defaults (`bruno-filestore/src/formats/yml/**/parse*.ts`).
//! Editing never goes through these types (see `collection::Collection::write`).

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// A header, form field or similar name / value pair.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct KeyValue {
    #[serde(deserialize_with = "lenient_string")]
    pub name: String,
    #[serde(deserialize_with = "lenient_string")]
    pub value: String,
    pub disabled: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Param {
    #[serde(deserialize_with = "lenient_string")]
    pub name: String,
    #[serde(deserialize_with = "lenient_string")]
    pub value: String,
    /// `query` or `path`.
    #[serde(rename = "type")]
    pub kind: String,
    pub disabled: bool,
}

/// A request / folder / collection variable, or an environment variable (maybe secret).
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Variable {
    #[serde(deserialize_with = "lenient_string")]
    pub name: String,
    pub value: Value,
    pub disabled: bool,
    pub secret: bool,
    /// Data type of a secret variable.
    #[serde(rename = "type")]
    pub data_type: Option<String>,
}

impl Variable {
    /// The value to use: plain strings as is, typed values (`{ type, data }`) converted, the
    /// selected variant of a variant list.
    pub fn resolved(&self) -> Value {
        resolve_variable_value(&self.value)
    }
}

pub fn resolve_variable_value(v: &Value) -> Value {
    match v {
        Value::Null => Value::String(String::new()),
        Value::Array(variants) => {
            let chosen = variants
                .iter()
                .find(|x| x.get("selected").and_then(Value::as_bool) == Some(true))
                .or_else(|| variants.first());
            chosen.and_then(|x| x.get("value")).map(resolve_variable_value).unwrap_or(Value::String(String::new()))
        }
        Value::Object(o) if o.contains_key("type") && o.contains_key("data") => {
            let data = o.get("data").and_then(Value::as_str).unwrap_or("");
            match o.get("type").and_then(Value::as_str) {
                Some("number") => data.trim().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map(|n| {
                    // Keep integers integral.
                    if let Ok(i) = data.trim().parse::<i64>() {
                        Value::from(i)
                    } else {
                        Value::Number(n)
                    }
                }).unwrap_or_else(|| Value::String(data.into())),
                Some("boolean") => Value::Bool(data.trim() == "true"),
                Some("null") => Value::Null,
                Some("object") => serde_json::from_str(data).unwrap_or_else(|_| Value::String(data.into())),
                _ => Value::String(data.into()),
            }
        }
        Value::Bool(_) | Value::Number(_) => v.clone(),
        Value::String(_) => v.clone(),
        Value::Object(_) => v.clone(),
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Script {
    /// `before-request`, `after-response`, `tests`, `hooks`, `grpc:*`.
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(deserialize_with = "lenient_string")]
    pub code: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Assertion {
    #[serde(deserialize_with = "lenient_string")]
    pub expression: String,
    #[serde(deserialize_with = "lenient_string")]
    pub operator: String,
    #[serde(deserialize_with = "lenient_string")]
    pub value: String,
    pub disabled: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Action {
    #[serde(rename = "type")]
    pub kind: String,
    pub phase: Option<String>,
    pub selector: ActionSelector,
    pub variable: ActionVariable,
    pub disabled: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActionSelector {
    #[serde(deserialize_with = "lenient_string")]
    pub expression: String,
    pub method: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActionVariable {
    #[serde(deserialize_with = "lenient_string")]
    pub name: String,
    pub scope: String,
}

/// `runtime` of a request.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Runtime {
    pub variables: Vec<Variable>,
    pub scripts: Vec<Script>,
    pub assertions: Vec<Assertion>,
    pub actions: Vec<Action>,
}

/// `request` defaults of the collection or a folder.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RequestDefaults {
    pub headers: Vec<KeyValue>,
    pub metadata: Vec<KeyValue>,
    /// `None`: no auth key. Bruno reads a missing auth as mode "none".
    pub auth: Option<Value>,
    pub variables: Vec<Variable>,
    pub actions: Vec<Action>,
    pub scripts: Vec<Script>,
    pub settings: Value,
}

/// Request settings (HTTP and GraphQL).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpSettings {
    pub encode_url: bool,
    /// Milliseconds; 0: none.
    pub timeout_ms: u64,
    pub follow_redirects: bool,
    pub max_redirects: u32,
    pub forward_authorization_header: bool,
    /// Lower-case header names not to send.
    pub omit_headers: Vec<String>,
    /// `auto`, `1.1` or `2`.
    pub http_version: String,
}

impl Default for HttpSettings {
    /// What Bruno uses when a request file has no `settings` at all.
    fn default() -> Self {
        Self {
            encode_url: false,
            timeout_ms: 0,
            follow_redirects: true,
            max_redirects: 5,
            forward_authorization_header: true,
            omit_headers: Vec::new(),
            http_version: "auto".into(),
        }
    }
}

impl HttpSettings {
    /// From a `settings` block, with the collection-level HTTP version as fallback.
    pub fn from_json(v: &Value, collection_http_version: Option<&str>) -> Self {
        let mut s = Self::default();
        let Some(o) = v.as_object() else {
            if let Some(hv) = collection_http_version {
                s.http_version = hv.into();
            }
            return s;
        };
        s.encode_url = o.get("encodeUrl").and_then(Value::as_bool).unwrap_or(true);
        s.timeout_ms = o.get("timeout").and_then(Value::as_f64).filter(|t| t.is_finite() && *t > 0.0).map(|t| t as u64).unwrap_or(0);
        s.follow_redirects = o.get("followRedirects").and_then(Value::as_bool).unwrap_or(true);
        s.max_redirects = o.get("maxRedirects").and_then(Value::as_f64).filter(|m| m.is_finite() && *m >= 0.0).map(|m| m as u32).unwrap_or(5);
        s.forward_authorization_header = o.get("forwardAuthorizationHeader").and_then(Value::as_bool).unwrap_or(true);
        s.omit_headers = o
            .get("omitHeaders")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(|h| h.trim().to_ascii_lowercase()).filter(|h| !h.is_empty()).collect())
            .unwrap_or_default();
        s.http_version = match o.get("httpVersion").and_then(Value::as_str) {
            Some(v @ ("1.1" | "2" | "auto")) => v.into(),
            _ => collection_http_version.unwrap_or("auto").into(),
        };
        s
    }
}

/// Request body (the selected variant when there are several).
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Body {
    #[default]
    None,
    /// `json`, `text`, `xml`, `sparql`.
    Raw { kind: String, data: String },
    FormUrlEncoded(Vec<KeyValue>),
    Multipart(Vec<MultipartEntry>),
    /// Binary file body.
    File { path: String, content_type: String },
    Graphql { query: String, variables: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct MultipartEntry {
    pub name: String,
    /// `text` or `file`.
    pub kind: String,
    /// Text value, or file paths for `file`.
    pub values: Vec<String>,
    pub content_type: Option<String>,
}

impl Body {
    pub fn from_json(v: Option<&Value>) -> Body {
        let Some(v) = v else { return Body::None };
        // A list of variants: the selected one (or the first).
        let v = match v {
            Value::Array(variants) => {
                let chosen = variants.iter().find(|x| x.get("selected").and_then(Value::as_bool) == Some(true)).or_else(|| variants.first());
                match chosen.and_then(|x| x.get("body")) {
                    Some(b) => b,
                    None => return Body::None,
                }
            }
            other => other,
        };
        if v.get("query").is_some() && v.get("type").is_none() {
            return Body::Graphql {
                query: str_of(v.get("query")),
                variables: str_of(v.get("variables")),
            };
        }
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "json" | "text" | "xml" | "sparql" => Body::Raw { kind: kind.into(), data: str_of(v.get("data")) },
            "form-urlencoded" => Body::FormUrlEncoded(
                serde_json::from_value::<Vec<KeyValue>>(v.get("data").cloned().unwrap_or(Value::Array(vec![]))).unwrap_or_default(),
            ),
            "multipart-form" => Body::Multipart(
                v.get("data")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter(|e| e.get("disabled").and_then(Value::as_bool) != Some(true))
                            .map(|e| MultipartEntry {
                                name: str_of(e.get("name")),
                                kind: e.get("type").and_then(Value::as_str).unwrap_or("text").to_string(),
                                values: match e.get("value") {
                                    Some(Value::Array(a)) => a.iter().map(|x| str_of(Some(x))).collect(),
                                    other => vec![str_of(other)],
                                },
                                content_type: e.get("contentType").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            ),
            "file" => {
                let files = v.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
                match files.iter().find(|f| f.get("selected").and_then(Value::as_bool) == Some(true)) {
                    Some(f) => Body::File { path: str_of(f.get("filePath")), content_type: str_of(f.get("contentType")) },
                    None => Body::None,
                }
            }
            "graphql" => Body::Graphql { query: str_of(v.get("query")), variables: str_of(v.get("variables")) },
            _ => Body::None,
        }
    }
}

/// The request block of an HTTP or GraphQL request file.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<KeyValue>,
    pub params: Vec<Param>,
    pub body: Body,
    /// Raw auth (`"inherit"`, an object, or `None` = none).
    pub auth: Option<Value>,
    pub graphql: bool,
}

impl HttpRequest {
    /// From a request file. `None` when it is not an HTTP / GraphQL request.
    pub fn from_item(item: &Value) -> Option<HttpRequest> {
        let (block, graphql) = match (item.get("http"), item.get("graphql")) {
            (Some(h), _) => (h, false),
            (None, Some(g)) => (g, true),
            _ => return None,
        };
        let list = |key: &str| block.get(key).cloned().unwrap_or(Value::Array(vec![]));
        let body = if graphql {
            match block.get("body") {
                Some(Value::Array(variants)) => {
                    let chosen = variants.iter().find(|x| x.get("selected").and_then(Value::as_bool) == Some(true)).or_else(|| variants.first());
                    let b = chosen.and_then(|c| c.get("body"));
                    Body::Graphql { query: str_of(b.and_then(|b| b.get("query"))), variables: str_of(b.and_then(|b| b.get("variables"))) }
                }
                Some(b) => Body::Graphql { query: str_of(b.get("query")), variables: str_of(b.get("variables")) },
                None => Body::Graphql { query: String::new(), variables: String::new() },
            }
        } else {
            Body::from_json(block.get("body"))
        };
        Some(HttpRequest {
            method: block.get("method").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or(if graphql { "POST" } else { "GET" }).to_uppercase(),
            url: str_of(block.get("url")),
            headers: serde_json::from_value(list("headers")).unwrap_or_default(),
            params: serde_json::from_value(list("params")).unwrap_or_default(),
            body,
            auth: block.get("auth").cloned(),
            graphql,
        })
    }
}

/// The variables of an environment file.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Environment {
    #[serde(deserialize_with = "lenient_string")]
    pub name: String,
    pub extends: Option<String>,
    pub variables: Vec<Variable>,
    pub dot_env_file_path: Option<String>,
    pub client_certificates: Vec<Value>,
}

pub fn str_of(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

/// Accepts numbers, booleans and null where a string is expected (hand-written YAML).
fn lenient_string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(str_of(Some(&v)))
}

/// The runtime part of a request file.
pub fn runtime_of(item: &Value) -> Runtime {
    item.get("runtime").cloned().and_then(|r| serde_json::from_value(r).ok()).unwrap_or_default()
}

/// The `request` defaults of a collection root or folder file.
pub fn defaults_of(file: &Value) -> RequestDefaults {
    file.get("request").cloned().and_then(|r| serde_json::from_value(r).ok()).unwrap_or_default()
}
