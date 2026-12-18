//! Reading YAML (1.2 core schema, through `saphyr`) into [`Node`].

use anyhow::{anyhow, Result};
use saphyr::{LoadableYamlNode, Scalar, Yaml};

use super::{Map, Node};

/// Parses the first document; an empty file is `Null`.
pub fn from_str(text: &str) -> Result<Node> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let docs = Yaml::load_from_str(text).map_err(|e| anyhow!("YAML 格式错误：{e}"))?;
    Ok(docs.first().map(convert).unwrap_or(Node::Null))
}

fn convert(y: &Yaml) -> Node {
    match y {
        Yaml::Value(s) => scalar(s),
        Yaml::Representation(raw, style, _) => {
            // Not resolved by the loader: resolve like an untagged scalar.
            match Yaml::value_from_str(raw) {
                Yaml::Value(s) if matches!(style, saphyr::ScalarStyle::Plain) => scalar(&s),
                _ => Node::Str(raw.to_string()),
            }
        }
        Yaml::Sequence(items) => Node::Seq(items.iter().map(convert).collect()),
        Yaml::Mapping(m) => {
            let mut map = Map::new();
            for (k, v) in m.iter() {
                map.insert(key_string(k), convert(v));
            }
            Node::Map(map)
        }
        Yaml::Tagged(tag, inner) => {
            // `!!str 123` stays a string; other tags are ignored.
            if tag.suffix == "str" {
                if let Yaml::Value(s) = inner.as_ref() {
                    return Node::Str(scalar_text(s));
                }
            }
            convert(inner)
        }
        Yaml::Alias(_) | Yaml::BadValue => Node::Null,
    }
}

fn scalar(s: &Scalar) -> Node {
    match s {
        Scalar::Null => Node::Null,
        Scalar::Boolean(b) => Node::Bool(*b),
        Scalar::Integer(i) => Node::Int(*i),
        Scalar::FloatingPoint(f) => Node::Float(f.into_inner()),
        Scalar::String(s) => Node::Str(s.to_string()),
    }
}

fn scalar_text(s: &Scalar) -> String {
    match s {
        Scalar::Null => "null".into(),
        Scalar::Boolean(b) => b.to_string(),
        Scalar::Integer(i) => i.to_string(),
        Scalar::FloatingPoint(f) => f.to_string(),
        Scalar::String(s) => s.to_string(),
    }
}

fn key_string(k: &Yaml) -> String {
    match k {
        Yaml::Value(s) => scalar_text(s),
        Yaml::Representation(raw, _, _) => raw.to_string(),
        Yaml::Tagged(_, inner) => key_string(inner),
        _ => String::new(),
    }
}
