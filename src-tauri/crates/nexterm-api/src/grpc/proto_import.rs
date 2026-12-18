//! `.proto` files given to the import dialog (dropped files or a folder): compiled together into
//! the services and methods to create gRPC requests for, each with an example input message.
//!
//! Imports resolve among the given files by path; when the files came from a folder whose
//! include root is unknown, an import also matches a file whose path ends with it (`common/x.proto`
//! finds `shared/common/x.proto`, and `x.proto` next to the importing file), and the directory in
//! front becomes an import path of the collection.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use anyhow::{bail, Result};
use protox::file::{ChainFileResolver, File, FileResolver, GoogleFileResolver};
use serde::{Deserialize, Serialize};

use super::call::JsonOptions;
use super::describe::{example_message, list_services, MethodKind};
use super::protos::describe_error;

#[derive(Debug, Clone, Deserialize)]
pub struct ProtoSource {
    /// Relative path (`/` or `\`), a bare file name is fine.
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtoImport {
    pub services: Vec<ProtoService>,
    /// Files compiled as roots (paths as given, `/` separated): the collection's `protoFiles`.
    pub proto_files: Vec<String>,
    /// Directories imports resolve from ("" for the top of the given files): the collection's
    /// `importPaths`.
    pub import_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtoService {
    /// `hello.HelloService`
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The given file that defines it.
    pub file: String,
    pub methods: Vec<ProtoMethod>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtoMethod {
    pub name: String,
    /// `/hello.HelloService/SayHello`
    pub path: String,
    pub kind: MethodKind,
    pub input_type: String,
    pub output_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Pretty JSON of an input message with every field.
    pub example: String,
}

fn norm(p: &str) -> String {
    let p = p.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// `import "x";` / `import public "x";` / `import weak "x";` names of a file.
pub fn imports_of(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_block = false;
    for line in text.lines() {
        let mut l = line;
        if in_block {
            match l.find("*/") {
                Some(i) => {
                    l = &l[i + 2..];
                    in_block = false;
                }
                None => continue,
            }
        }
        if let Some(i) = l.find("/*") {
            if !l[i..].contains("*/") {
                in_block = true;
            }
            l = &l[..i];
        }
        let l = l.split("//").next().unwrap_or("").trim();
        let Some(rest) = l.strip_prefix("import") else { continue };
        if !rest.starts_with(|c: char| c.is_whitespace() || c == '"' || c == '\'') {
            continue;
        }
        let rest = rest.trim_start();
        let rest = rest.strip_prefix("public").or_else(|| rest.strip_prefix("weak")).unwrap_or(rest).trim_start();
        let Some(q) = rest.chars().next().filter(|c| *c == '"' || *c == '\'') else { continue };
        if let Some(end) = rest[1..].find(q) {
            out.push(rest[1..1 + end].to_string());
        }
    }
    out
}

/// The given file an import name means (exact path first, then the shortest path ending with
/// `/name`), and the include directory that makes it resolvable.
fn resolve<'a>(files: &'a [(String, String)], name: &str) -> Option<(&'a (String, String), String)> {
    let name = norm(name);
    if let Some(f) = files.iter().find(|(p, _)| *p == name) {
        return Some((f, String::new()));
    }
    let suffix = format!("/{name}");
    files
        .iter()
        .filter(|(p, _)| p.ends_with(&suffix))
        .min_by_key(|(p, _)| p.len())
        .map(|f| (f, f.0[..f.0.len() - suffix.len()].to_string()))
}

struct Sources {
    files: Vec<(String, String)>,
    /// Name protox opened → given path.
    opened: Mutex<HashMap<String, String>>,
}

impl FileResolver for Sources {
    fn open_file(&self, name: &str) -> std::result::Result<File, protox::Error> {
        match resolve(&self.files, name) {
            Some(((path, text), _)) => {
                self.opened.lock().unwrap().insert(name.to_string(), path.clone());
                File::from_source(name, text)
            }
            None => Err(protox::Error::file_not_found(name)),
        }
    }
}

/// Compiles the sources and lists their services, methods and example messages.
pub fn describe_sources(sources: &[ProtoSource]) -> Result<ProtoImport> {
    let files: Vec<(String, String)> = sources.iter().map(|s| (norm(&s.path), s.text.clone())).filter(|(p, _)| !p.is_empty()).collect();
    if files.is_empty() {
        bail!("没有 .proto 文件");
    }
    // Files no other given file imports are the roots.
    let mut imported: BTreeSet<String> = BTreeSet::new();
    let mut include_dirs: BTreeSet<String> = BTreeSet::new();
    for (_, text) in &files {
        for name in imports_of(text) {
            if let Some(((path, _), dir)) = resolve(&files, &name) {
                imported.insert(path.clone());
                include_dirs.insert(dir);
            }
        }
    }
    let roots: Vec<String> = files.iter().map(|(p, _)| p.clone()).filter(|p| !imported.contains(p)).collect();
    let roots = if roots.is_empty() { files.iter().map(|(p, _)| p.clone()).collect() } else { roots };

    let src = Arc::new(Sources { files: files.clone(), opened: Mutex::new(HashMap::new()) });
    let services = {
        let mut chain = ChainFileResolver::new();
        chain.add(Shared(Arc::clone(&src)));
        chain.add(GoogleFileResolver::new());
        let mut compiler = protox::Compiler::with_file_resolver(chain);
        compiler.include_imports(true).include_source_info(true);
        for r in &roots {
            compiler.open_file(r).map_err(|e| anyhow::anyhow!(describe_error(&e)))?;
        }
        let pool = compiler.descriptor_pool();
        let opened = src.opened.lock().unwrap().clone();
        let opts = JsonOptions::default();
        let mut services = Vec::new();
        for s in list_services(&pool) {
            let file = pool
                .get_service_by_name(&s.name)
                .map(|d| d.parent_file().name().to_string())
                .map(|n| opened.get(&n).cloned().unwrap_or(n))
                .unwrap_or_default();
            let methods = s
                .methods
                .iter()
                .map(|m| ProtoMethod {
                    name: m.name.clone(),
                    path: m.path.clone(),
                    kind: m.kind,
                    input_type: m.input_type.clone(),
                    output_type: m.output_type.clone(),
                    description: m.description.clone(),
                    example: example_message(&pool, &m.input_type, &opts).map(|v| serde_json::to_string_pretty(&v).unwrap_or_default()).unwrap_or_else(|_| "{}".into()),
                })
                .collect();
            services.push(ProtoService { name: s.name.clone(), description: s.description.clone(), file, methods });
        }
        services
    };
    if services.is_empty() {
        bail!("这些 .proto 文件里没有 service 定义");
    }
    // Roots import each other by their path from the top too.
    include_dirs.insert(String::new());
    Ok(ProtoImport { services, proto_files: roots, import_paths: include_dirs.into_iter().collect() })
}

/// The sources as a resolver the chain can own, while this module still reads `opened`.
struct Shared(Arc<Sources>);

impl FileResolver for Shared {
    fn open_file(&self, name: &str) -> std::result::Result<File, protox::Error> {
        self.0.open_file(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(path: &str, text: &str) -> ProtoSource {
        ProtoSource { path: path.into(), text: text.into() }
    }

    #[test]
    fn imports_are_read_without_comments() {
        let text = "syntax = \"proto3\";\nimport \"a.proto\";\nimport public 'b/c.proto'; // x\n// import \"no.proto\";\n/* import \"no2.proto\";\n*/ import weak \"w.proto\";\nimported = 1;\n";
        assert_eq!(imports_of(text), ["a.proto", "b/c.proto", "w.proto"]);
    }

    #[test]
    fn services_methods_and_examples_from_a_folder() {
        let files = [
            src("shared\\common\\types.proto", "syntax = \"proto3\";\npackage common;\nimport \"google/protobuf/timestamp.proto\";\nmessage Ref { string id = 1; google.protobuf.Timestamp at = 2; }\n"),
            src("api/local.proto", "syntax = \"proto3\";\npackage api;\nmessage Local { int32 n = 1; repeated string tags = 2; }\n"),
            src(
                "api/svc.proto",
                "syntax = \"proto3\";\npackage api;\nimport \"common/types.proto\";\nimport \"local.proto\";\n// The service.\nservice Svc {\n  // Gets one.\n  rpc Get(common.Ref) returns (Local);\n  rpc Watch(Local) returns (stream common.Ref);\n}\n",
            ),
        ];
        let r = describe_sources(&files).unwrap();
        assert_eq!(r.proto_files, ["api/svc.proto"]);
        assert_eq!(r.import_paths, ["", "api", "shared"]);
        assert_eq!(r.services.len(), 1);
        let s = &r.services[0];
        assert_eq!((s.name.as_str(), s.file.as_str(), s.description.as_deref()), ("api.Svc", "api/svc.proto", Some("The service.")));
        let get = &s.methods[0];
        assert_eq!((get.path.as_str(), get.kind, get.description.as_deref()), ("/api.Svc/Get", MethodKind::Unary, Some("Gets one.")));
        let example: serde_json::Value = serde_json::from_str(&get.example).unwrap();
        assert_eq!(example["id"], "");
        assert_eq!(s.methods[1].kind, MethodKind::ServerStreaming);
        assert!(s.methods[1].example.contains("\"tags\""));
    }

    #[test]
    fn errors_are_clear() {
        assert!(describe_sources(&[]).is_err());
        let err = describe_sources(&[src("m.proto", "syntax = \"proto3\";\nmessage M {}\n")]).unwrap_err().to_string();
        assert!(err.contains("service"), "{err}");
        let err = describe_sources(&[src("bad.proto", "syntax = \"proto3\";\nservice S { rpc A(Nope) returns (Nope); }\n")]).unwrap_err().to_string();
        assert!(err.contains("Nope"), "{err}");
    }
}
