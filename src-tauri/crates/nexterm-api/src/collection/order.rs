//! The key order Bruno writes OpenCollection files in (`bruno-filestore/src/formats/yml`), used
//! when Nexterm adds a key: existing keys always keep their place.

/// Which file a key order is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Request,
    Folder,
    Collection,
    Environment,
}

const HEADER: &[&str] = &["name", "value", "description", "disabled"];
const PARAM: &[&str] = &["name", "value", "type", "description", "disabled"];
const VARIABLE: &[&str] = &["name", "value", "secret", "type", "description", "disabled"];
const SCRIPT: &[&str] = &["type", "code"];
const ASSERTION: &[&str] = &["expression", "operator", "value", "description", "disabled"];
const ACTION: &[&str] = &["type", "phase", "selector", "variable", "description", "disabled"];
const AUTH: &[&str] = &[
    "type",
    // basic / digest / ntlm / wsse
    "username",
    "password",
    "domain",
    // bearer
    "token",
    // apikey
    "key",
    "value",
    "placement",
    // awsv4
    "accessKeyId",
    "secretAccessKey",
    "sessionToken",
    "service",
    "region",
    "profileName",
    // oauth1 / oauth2: Bruno writes these from its own model; keep a sensible order.
    "consumerKey",
    "consumerSecret",
    "signatureMethod",
    "privateKey",
    "accessToken",
    "tokenSecret",
    "flow",
    "accessTokenUrl",
    "authorizationUrl",
    "refreshTokenUrl",
    "callbackUrl",
    "credentials",
    "resourceOwner",
    "pkce",
    "scope",
    "state",
    "tokenConfig",
    "settings",
    "additionalParameters",
];
const BODY: &[&str] = &["type", "query", "variables", "data", "title", "selected", "body"];
const BODY_ENTRY: &[&str] = &["name", "type", "value", "filePath", "contentType", "selected", "description", "disabled"];
const INFO: &[&str] = &["name", "description", "type", "seq", "tags", "summary", "version", "authors"];
const SETTINGS: &[&str] = &[
    "encodeUrl",
    "timeout",
    "followRedirects",
    "maxRedirects",
    "forwardAuthorizationHeader",
    "omitHeaders",
    "httpVersion",
    "keepAliveInterval",
];
const REQUEST_DEFAULTS: &[&str] = &["headers", "metadata", "auth", "variables", "actions", "scripts", "settings"];
const RUNTIME: &[&str] = &["variables", "scripts", "assertions", "actions"];
const DOCS: &[&str] = &["content", "type"];

/// Preferred order of the mapping at `path` in a file of `kind`.
pub fn key_order(kind: FileKind, path: &[String]) -> &'static [&'static str] {
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    // Shared shapes, wherever they appear.
    match p.as_slice() {
        [.., "headers", "[]"] | [.., "metadata", "[]"] => return HEADER,
        [.., "params", "[]"] => return PARAM,
        [.., "variables", "[]"] => return VARIABLE,
        [.., "scripts", "[]"] => return SCRIPT,
        [.., "assertions", "[]"] => return ASSERTION,
        [.., "actions", "[]"] => return ACTION,
        [.., "auth"] => return AUTH,
        [.., "body"] | [.., "body", "[]"] => return BODY,
        [.., "body", "data", "[]"] => return BODY_ENTRY,
        [.., "info"] => return INFO,
        [.., "settings"] => return SETTINGS,
        [.., "docs"] => return DOCS,
        _ => {}
    }
    match (kind, p.as_slice()) {
        (FileKind::Request, []) => &["info", "http", "graphql", "grpc", "websocket", "runtime", "settings", "examples", "docs"],
        (FileKind::Request, ["http"] | ["graphql"]) => &["method", "url", "headers", "params", "body", "auth"],
        (FileKind::Request, ["grpc"]) => &["url", "method", "methodType", "protoFilePath", "metadata", "message", "auth"],
        (FileKind::Request, ["websocket"]) => &["url", "headers", "message", "auth"],
        (FileKind::Request, ["runtime"]) => RUNTIME,
        (FileKind::Request, ["examples", "[]"]) => &["name", "description", "request", "response"],
        (FileKind::Request, ["examples", "[]", "request"]) => &["url", "method", "headers", "params", "body"],
        (FileKind::Request, ["examples", "[]", "response"]) => &["status", "statusText", "headers", "body"],
        (FileKind::Folder, []) => &["info", "request", "docs"],
        (FileKind::Folder, ["request"]) | (FileKind::Collection, ["request"]) => REQUEST_DEFAULTS,
        (FileKind::Collection, []) => &["opencollection", "info", "config", "request", "docs", "bundled", "extensions"],
        (FileKind::Collection, ["config"]) => &["environments", "protobuf", "proxy", "clientCertificates"],
        (FileKind::Collection, ["config", "proxy"]) => &["disabled", "inherit", "config"],
        (FileKind::Collection, ["config", "proxy", "config"]) => &["protocol", "hostname", "port", "auth", "bypassProxy"],
        (FileKind::Collection, ["config", "clientCertificates", "[]"]) | (FileKind::Environment, ["clientCertificates", "[]"]) => {
            &["domain", "type", "certificateFilePath", "privateKeyFilePath", "pkcs12FilePath", "passphrase", "disabled"]
        }
        (FileKind::Environment, []) => &["name", "extends", "color", "description", "variables", "externalSecrets", "clientCertificates", "dotEnvFilePath"],
        _ => &[],
    }
}
