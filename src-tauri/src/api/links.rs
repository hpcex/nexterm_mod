//! What the API pane's links to terminals and port forwards need from the backend: gRPC /
//! WebSocket requests with their variables filled in ("copy as grpcurl / websocat", "run in
//! terminal"; HTTP uses `api_prepare`), secret values found in a command, and the pane's route
//! status.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::State;

use super::commands::base_scopes;
use super::{store, RouteStatus};
use crate::AppContext;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandArgs {
    pub root: String,
    pub path: String,
    /// Unsaved edits of the request (the file on disk otherwise).
    #[serde(default)]
    pub item: Option<Value>,
    #[serde(default)]
    pub environment: Option<String>,
    /// The request's own settings instead of `nexterm.json`'s for `path` (an unsaved request's).
    #[serde(default)]
    pub request_settings: Option<nexterm_api::collection::RequestSettings>,
}

/// A gRPC / WebSocket request as `utils/apiExport/prepare.ts` reads it, variables filled in.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedCommand {
    /// The request file with its `grpc` / `websocket` block interpolated (messages too) and the
    /// auth it ends up with (inherited from folders / the collection) in place of its own.
    pub item: Value,
    /// Default headers (gRPC: metadata) of the collection and folders, outermost first, as
    /// `{ headers: [...] }`.
    pub defaults: Vec<Value>,
    /// `.proto` files of the collection settings and their import paths (absolute); the
    /// request's own `protoFilePath` is made absolute in `item`.
    pub proto_files: Vec<String>,
    pub import_paths: Vec<String>,
    pub unresolved: Vec<String>,
    /// The request's own proxy setting (`grpcurl` takes `HTTPS_PROXY`, `websocat` `--socks5`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<super::proxy::CommandProxy>,
}

fn prepare_command(s: &super::CollectionState, args: CommandArgs) -> anyhow::Result<PreparedCommand> {
    use nexterm_api::prepare::{effective_auth, interpolate_value, scopes};
    use nexterm_api::vars::Interpolator;
    let item_ctx = nexterm_api::run::item_context(&s.collection, &args.path, args.item)?;
    let own = super::proxy::own_settings(s, &args.path, args.request_settings.as_ref());
    let kind = if item_ctx.item.get("grpc").is_some() {
        "grpc"
    } else if item_ctx.item.get("websocket").is_some() {
        "websocket"
    } else {
        anyhow::bail!("不是 gRPC / WebSocket 请求");
    };
    let (base, _) = base_scopes(s, args.environment.as_deref());
    let item_scopes = scopes(&item_ctx, &base);
    let mut interp = Interpolator::new(&item_scopes);
    let raw = item_ctx.item.get(kind).cloned().unwrap_or(Value::Object(Map::new()));
    let auth = effective_auth(&item_ctx, raw.get("auth"));
    let mut block = raw.clone();
    if let Some(o) = block.as_object_mut() {
        o.remove("auth");
    }
    let mut block = interpolate_value(&block, &mut interp);
    let root = s.collection.root();
    if let Some(o) = block.as_object_mut() {
        if !auth.is_null() {
            o.insert("auth".into(), interpolate_value(&auth, &mut interp));
        }
        if let Some(p) = o.get("protoFilePath").and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty()) {
            let abs = nexterm_api::grpc::spec::resolve(root, p).to_string_lossy().into_owned();
            o.insert("protoFilePath".into(), Value::String(abs));
        }
    }
    let mut item = item_ctx.item.clone();
    item[kind] = block;
    let list_key = if kind == "grpc" { "metadata" } else { "headers" };
    let mut defaults = Vec::new();
    let mut layer = |doc: &Value| {
        if let Some(list) = doc.pointer(&format!("/request/{list_key}")) {
            defaults.push(serde_json::json!({ "headers": interpolate_value(list, &mut interp) }));
        }
    };
    layer(&item_ctx.root);
    for f in item_ctx.folders.iter().flatten() {
        layer(f);
    }
    let (mut proto_files, mut import_paths) = (Vec::new(), Vec::new());
    if kind == "grpc" && item.pointer("/grpc/protoFilePath").and_then(Value::as_str).is_none_or(|p| p.trim().is_empty()) {
        if let Some(pb) = item_ctx.root.pointer("/config/protobuf").and_then(|p| nexterm_api::grpc::spec::ProtobufConfig::from_json(p).ok()) {
            proto_files = pb.proto_files(root).iter().map(|p| p.to_string_lossy().into_owned()).collect();
            import_paths = pb.import_paths(root).iter().map(|p| p.to_string_lossy().into_owned()).collect();
        }
    }
    let mut unresolved = interp.take_unresolved();
    let (proxy, missing) = super::proxy::command_proxy(s, &own, &item_scopes);
    unresolved.extend(missing.into_iter().filter(|m| !unresolved.contains(m)).collect::<Vec<_>>());
    Ok(PreparedCommand { item, defaults, proto_files, import_paths, unresolved, proxy })
}

#[tauri::command]
pub fn api_prepare_command(ctx: State<'_, AppContext>, args: CommandArgs) -> Result<PreparedCommand, String> {
    let s = ctx.apis.by_root(&args.root).map_err(|e| format!("{e:#}"))?;
    prepare_command(&s, args).map_err(|e| format!("{e:#}"))
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaskedText {
    /// `text` with each secret value replaced by `{{name}}`.
    pub masked: String,
    /// The secret variables whose values were in `text`.
    pub names: Vec<String>,
}

/// Replaces the values of `secrets` (name → value) in `text`, longest value first so a secret
/// containing another is masked whole. Values shorter than 4 characters are left (they would
/// mask ordinary text), like the history.
pub fn mask_secrets(text: &str, secrets: &Map<String, Value>) -> MaskedText {
    let mut list: Vec<(&str, &str)> = secrets.iter().filter_map(|(k, v)| Some((k.as_str(), v.as_str()?))).filter(|(_, v)| v.chars().count() >= 4).collect();
    list.sort_by_key(|(_, v)| std::cmp::Reverse(v.len()));
    let mut masked = text.to_string();
    let mut names = Vec::new();
    for (name, value) in list {
        if masked.contains(value) {
            masked = masked.replace(value, &format!("{{{{{name}}}}}"));
            names.push(name.to_string());
        }
    }
    names.sort();
    MaskedText { masked, names }
}

/// The secret variables of the environment whose values are in `text` (a command about to be
/// run in a terminal), and `text` without them.
#[tauri::command]
pub fn api_mask_secrets(ctx: State<'_, AppContext>, root: String, environment: Option<String>, text: String) -> Result<MaskedText, String> {
    let s = ctx.apis.by_root(&root).map_err(|e| format!("{e:#}"))?;
    let secrets = environment.as_deref().filter(|e| !e.is_empty()).map(|e| store::secrets(&s.key, e)).unwrap_or_default();
    Ok(mask_secrets(&text, &secrets))
}

/// The pane's route and how far it got (after `api_update_session`).
#[tauri::command]
pub fn api_route_status(ctx: State<'_, AppContext>, instance_id: String) -> Option<RouteStatus> {
    ctx.apis.route_status(&instance_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn secrets_are_masked_longest_first() {
        let secrets = json!({ "token": "abcd1234", "inner": "abcd", "pin": "12" });
        let r = mask_secrets("curl -H 'Authorization: Bearer abcd1234' -d abcd -d 12", secrets.as_object().unwrap());
        assert_eq!(r.masked, "curl -H 'Authorization: Bearer {{token}}' -d {{inner}} -d 12");
        assert_eq!(r.names, vec!["inner".to_string(), "token".to_string()]);
        assert_eq!(mask_secrets("nothing", secrets.as_object().unwrap()), MaskedText { masked: "nothing".into(), names: vec![] });
    }

    #[test]
    fn grpc_and_websocket_requests_are_filled_in_for_commands() {
        let dir = std::env::temp_dir().join(format!("nexterm-api-links-{}", uuid::Uuid::new_v4().simple()));
        nexterm_api::collection::Collection::create(&dir, "c").unwrap();
        let collection = nexterm_api::collection::Collection::open(&dir).unwrap();
        let state = super::super::CollectionState {
            key: "id:test".into(),
            collection,
            runtime_vars: std::sync::Mutex::new(Map::from_iter([("host".to_string(), json!("10.0.0.5")), ("tok".to_string(), json!("t0k3n"))])),
            env_overrides: Default::default(),
            cookies: Default::default(),
            signature: std::sync::Mutex::new(0),
        };
        let item = json!({
            "info": { "name": "g", "type": "grpc" },
            "grpc": { "url": "grpc://{{host}}:50051", "method": "pkg.Svc/Get", "metadata": [{ "name": "x-id", "value": "{{tok}}" }], "message": "{\"id\": \"{{tok}}\"}", "auth": { "type": "bearer", "token": "{{tok}}" }, "protoFilePath": "protos/a.proto" }
        });
        let p = prepare_command(&state, CommandArgs { root: String::new(), path: "g.yml".into(), item: Some(item), environment: None, request_settings: None }).unwrap();
        assert_eq!(p.item["grpc"]["url"], "grpc://10.0.0.5:50051");
        assert_eq!(p.item["grpc"]["metadata"][0]["value"], "t0k3n");
        assert_eq!(p.item["grpc"]["auth"]["token"], "t0k3n");
        assert!(p.item["grpc"]["message"].as_str().unwrap().contains("t0k3n"));
        assert!(std::path::Path::new(p.item["grpc"]["protoFilePath"].as_str().unwrap()).is_absolute());
        assert!(p.unresolved.is_empty());

        let ws = json!({ "info": { "name": "w", "type": "websocket" }, "websocket": { "url": "ws://{{host}}/s?k={{missing}}", "headers": [] } });
        let p = prepare_command(&state, CommandArgs { root: String::new(), path: "w.yml".into(), item: Some(ws), environment: None, request_settings: None }).unwrap();
        assert_eq!(p.item["websocket"]["url"], "ws://10.0.0.5/s?k={{missing}}");
        assert_eq!(p.unresolved, vec!["missing".to_string()]);
        assert!(p.item["websocket"].get("auth").is_none());
        assert!(p.proxy.is_none());

        // An unsaved request's own proxy comes with the call (nexterm.json has nothing for its path).
        let own = nexterm_api::collection::RequestSettings { proxy: Some(json!({ "mode": "custom", "config": { "protocol": "socks5", "hostname": "{{host}}", "port": 1080 } })), insecure_tls: None };
        let ws = json!({ "info": { "name": "w", "type": "websocket" }, "websocket": { "url": "ws://x/s", "headers": [] } });
        let p = prepare_command(&state, CommandArgs { root: String::new(), path: "w.yml".into(), item: Some(ws), environment: None, request_settings: Some(own) }).unwrap();
        let proxy = serde_json::to_value(p.proxy.unwrap()).unwrap();
        assert_eq!((proxy["protocol"].as_str(), proxy["host"].as_str()), (Some("socks5"), Some("10.0.0.5")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
