//! `.proto` files compiled in pure Rust by protox: no protoc, nothing to install. The well-known
//! types (`google/protobuf/*.proto`) are always importable.

use std::path::{Component, Path, PathBuf};

use anyhow::{bail, Result};
use prost_reflect::DescriptorPool;
use protox::file::{ChainFileResolver, File, FileResolver, GoogleFileResolver};

/// Compiles `files` (with everything they import) into a pool.
///
/// Imports are looked up in `import_paths` first, then in the directory of each file (like
/// protobufjs, which Bruno uses). Comments are kept for the schema descriptions.
pub fn compile_protos(files: &[PathBuf], import_paths: &[PathBuf]) -> Result<DescriptorPool> {
    if files.is_empty() {
        bail!("没有指定 .proto 文件");
    }
    let mut includes: Vec<PathBuf> = Vec::new();
    for dir in import_paths {
        let dir = normalize(dir);
        if dir.is_dir() && !includes.contains(&dir) {
            includes.push(dir);
        }
    }
    let mut targets = Vec::new();
    for file in files {
        let file = normalize(file);
        if !file.is_file() {
            bail!("找不到 .proto 文件：{}", file.display());
        }
        if let Some(parent) = file.parent() {
            let parent = parent.to_path_buf();
            if !includes.contains(&parent) {
                includes.push(parent);
            }
        }
        targets.push(file);
    }
    let mut compiler = protox::Compiler::new(&includes).map_err(|e| anyhow::anyhow!(describe_error(&e)))?;
    compiler.include_imports(true).include_source_info(true);
    for file in &targets {
        compiler.open_file(file).map_err(|e| anyhow::anyhow!(describe_error(&e)))?;
    }
    Ok(compiler.descriptor_pool())
}

/// Compiles in-memory sources given as `(name, text)`; imports resolve among them and the
/// well-known types.
pub fn compile_sources(sources: &[(&str, &str)]) -> Result<DescriptorPool> {
    struct Sources(Vec<(String, String)>);
    impl FileResolver for Sources {
        fn open_file(&self, name: &str) -> Result<File, protox::Error> {
            match self.0.iter().find(|(n, _)| n == name) {
                Some((n, src)) => File::from_source(n, src),
                None => Err(protox::Error::file_not_found(name)),
            }
        }
    }
    let mut chain = ChainFileResolver::new();
    chain.add(Sources(sources.iter().map(|(n, s)| (n.to_string(), s.to_string())).collect()));
    chain.add(GoogleFileResolver::new());
    let mut compiler = protox::Compiler::with_file_resolver(chain);
    compiler.include_imports(true).include_source_info(true);
    for (name, _) in sources {
        compiler.open_file(name).map_err(|e| anyhow::anyhow!(describe_error(&e)))?;
    }
    Ok(compiler.descriptor_pool())
}

/// `file:line:col: message`, with miette's label and help when there are any.
pub(crate) fn describe_error(e: &protox::Error) -> String {
    use miette::Diagnostic;
    let mut msg = e.to_string();
    let mut location = None;
    if let (Some(src), Some(mut labels)) = (e.source_code(), e.labels()) {
        if let Some(label) = labels.next() {
            if let Ok(span) = src.read_span(label.inner(), 0, 0) {
                let file = span.name().map(str::to_string).or_else(|| e.file().map(str::to_string)).unwrap_or_default();
                location = Some(format!("{file}:{}:{}", span.line() + 1, span.column() + 1));
                if let Some(text) = label.label() {
                    if !text.is_empty() && !msg.contains(text) {
                        msg = format!("{msg}（{text}）");
                    }
                }
            }
        }
    }
    if location.is_none() {
        location = e.file().map(str::to_string);
    }
    let mut out = match location {
        Some(l) => format!("编译 .proto 失败：{l}: {msg}"),
        None => format!("编译 .proto 失败：{msg}"),
    };
    if let Some(help) = e.help() {
        out.push_str(&format!("\n{help}"));
    }
    out
}

/// Absolute, with `.` and `..` folded, so include paths and files compare as prefixes.
fn normalize(p: &Path) -> PathBuf {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_with_imports_and_reports_errors() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("shared/common")).unwrap();
        std::fs::create_dir_all(root.join("api")).unwrap();
        std::fs::write(
            root.join("shared/common/types.proto"),
            "syntax = \"proto3\";\npackage common;\nimport \"google/protobuf/timestamp.proto\";\n// A reference.\nmessage Ref { string id = 1; google.protobuf.Timestamp at = 2; }\n",
        )
        .unwrap();
        std::fs::write(root.join("api/local.proto"), "syntax = \"proto3\";\npackage api;\nmessage Local { int32 n = 1; }\n").unwrap();
        std::fs::write(
            root.join("api/svc.proto"),
            "syntax = \"proto3\";\npackage api;\nimport \"common/types.proto\";\nimport \"local.proto\";\nservice Svc { rpc Get(common.Ref) returns (Local); }\n",
        )
        .unwrap();

        let pool = compile_protos(&[root.join("api/../api/svc.proto")], &[root.join("shared"), root.join("missing")]).unwrap();
        let svc = pool.get_service_by_name("api.Svc").unwrap();
        assert_eq!(svc.methods().next().unwrap().input().full_name(), "common.Ref");
        assert!(pool.get_message_by_name("google.protobuf.Timestamp").is_some());
        // Comments survive for the schema descriptions.
        let refmsg = pool.get_message_by_name("common.Ref").unwrap();
        assert!(refmsg.parent_file_descriptor_proto().source_code_info.is_some());

        // Missing import path: the import cannot be found.
        let err = compile_protos(&[root.join("api/svc.proto")], &[]).unwrap_err().to_string();
        assert!(err.contains("common/types.proto"), "{err}");

        // Syntax errors carry a location.
        std::fs::write(root.join("api/bad.proto"), "syntax = \"proto3\";\nmessage Bad {\n  string x = ;\n}\n").unwrap();
        let err = compile_protos(&[root.join("api/bad.proto")], &[]).unwrap_err().to_string();
        assert!(err.contains("bad.proto:3:"), "{err}");

        // Undefined types.
        std::fs::write(root.join("api/undef.proto"), "syntax = \"proto3\";\nmessage U {\n  Nope x = 1;\n}\n").unwrap();
        let err = compile_protos(&[root.join("api/undef.proto")], &[]).unwrap_err().to_string();
        assert!(err.contains("undef.proto") && err.contains("Nope"), "{err}");

        assert!(compile_protos(&[root.join("api/none.proto")], &[]).is_err());
        assert!(compile_protos(&[], &[]).is_err());
    }

    #[test]
    fn compiles_sources() {
        let pool = compile_sources(&[("a.proto", "syntax = \"proto3\";\npackage a;\nimport \"b.proto\";\nmessage A { b.B b = 1; }\n"), ("b.proto", "syntax = \"proto3\";\npackage b;\nmessage B {}\n")]).unwrap();
        assert!(pool.get_message_by_name("a.A").is_some());
        assert!(pool.get_message_by_name("b.B").is_some());
    }
}
