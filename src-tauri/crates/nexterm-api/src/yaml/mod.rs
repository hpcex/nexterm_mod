//! YAML for OpenCollection files.
//!
//! Files are read into an ordered [`Node`] tree (keys keep their order, unknown fields are
//! kept) and written back the way Bruno writes them: npm `yaml` 2.9 with
//! `{ lineWidth: 0, indent: 2, minContentWidth: 0, defaultStringType: 'PLAIN' }`, plus a blank
//! line before the top-level blocks (`bruno-filestore/src/formats/yml/utils.ts`). A collection
//! edited in Nexterm and in Bruno then only differs where something was actually changed.

mod emit;
mod parse;

pub use emit::{to_bruno_string, to_string};
pub use parse::from_str;

use serde_json::Value;

/// A YAML value. Mappings keep their key order.
#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Seq(Vec<Node>),
    Map(Map),
}

/// An ordered mapping with string keys.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Map(pub Vec<(String, Node)>);

impl Map {
    pub fn new() -> Self {
        Self(Vec::new())
    }

    pub fn get(&self, key: &str) -> Option<&Node> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Node> {
        self.0.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    /// Replaces the value in place, or appends the key.
    pub fn insert(&mut self, key: impl Into<String>, value: Node) {
        let key = key.into();
        match self.get_mut(&key) {
            Some(v) => *v = value,
            None => self.0.push((key, value)),
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<Node> {
        let i = self.0.iter().position(|(k, _)| k == key)?;
        Some(self.0.remove(i).1)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.0.iter().any(|(k, _)| k == key)
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(k, _)| k.as_str())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Node)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Node {
    pub fn map() -> Self {
        Node::Map(Map::new())
    }

    pub fn str(s: impl Into<String>) -> Self {
        Node::Str(s.into())
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Node::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_map(&self) -> Option<&Map> {
        match self {
            Node::Map(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_map_mut(&mut self) -> Option<&mut Map> {
        match self {
            Node::Map(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_seq(&self) -> Option<&[Node]> {
        match self {
            Node::Seq(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Node::Int(i) => Some(*i),
            Node::Float(f) if f.fract() == 0.0 && f.abs() < 9.0e15 => Some(*f as i64),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Node::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// `node.get("info")`: the value of a key when this is a mapping.
    pub fn get(&self, key: &str) -> Option<&Node> {
        self.as_map()?.get(key)
    }

    /// Follows a path of keys through nested mappings.
    pub fn at(&self, path: &[&str]) -> Option<&Node> {
        path.iter().try_fold(self, |n, k| n.get(k))
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Node::Null)
    }

    /// JSON for the frontend and for typed reads (`serde_json::from_value`).
    pub fn to_json(&self) -> Value {
        match self {
            Node::Null => Value::Null,
            Node::Bool(b) => Value::Bool(*b),
            Node::Int(i) => Value::from(*i),
            Node::Float(f) => serde_json::Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null),
            Node::Str(s) => Value::String(s.clone()),
            Node::Seq(items) => Value::Array(items.iter().map(Node::to_json).collect()),
            Node::Map(m) => Value::Object(m.0.iter().map(|(k, v)| (k.clone(), v.to_json())).collect()),
        }
    }

    /// From JSON. Object keys come in the order serde_json keeps them (sorted); callers that
    /// care about the order use [`Node::from_json_ordered`] or merge into an existing node
    /// ([`Node::merge_json`]).
    pub fn from_json(value: &Value) -> Node {
        Self::from_json_ordered(value, &no_order)
    }

    /// From JSON, putting the keys of each object in the order `order(path)` gives (unknown keys
    /// after, in their JSON order). `path` holds the keys from the root; sequence items add `"[]"`.
    pub fn from_json_ordered(value: &Value, order: &KeyOrder) -> Node {
        from_json_at(value, &mut Vec::new(), order)
    }

    /// Applies an edited JSON value onto this node: keys already here keep their place, new keys
    /// go where `order` puts them, keys missing from `value` are removed. In sequences, an item
    /// that is a mapping is merged with the mapping at the same index, so unknown fields inside
    /// headers, variables and the like survive an edit.
    pub fn merge_json(&mut self, value: &Value, order: &KeyOrder) {
        merge_at(self, value, &mut Vec::new(), order);
    }
}

/// Preferred key order of the mapping at a path (`["http", "headers", "[]"]`).
pub type KeyOrder = dyn Fn(&[String]) -> &'static [&'static str];

pub fn no_order(_: &[String]) -> &'static [&'static str] {
    &[]
}

fn rank(preferred: &[&str], key: &str) -> usize {
    preferred.iter().position(|p| *p == key).unwrap_or(usize::MAX)
}

fn from_json_at(value: &Value, path: &mut Vec<String>, order: &KeyOrder) -> Node {
    match value {
        Value::Null => Node::Null,
        Value::Bool(b) => Node::Bool(*b),
        Value::Number(n) => match n.as_i64() {
            Some(i) => Node::Int(i),
            None => Node::Float(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => Node::Str(s.clone()),
        Value::Array(items) => {
            path.push("[]".into());
            let out = items.iter().map(|v| from_json_at(v, path, order)).collect();
            path.pop();
            Node::Seq(out)
        }
        Value::Object(obj) => {
            let preferred = order(path);
            let mut keys: Vec<&String> = obj.keys().collect();
            // Stable: unknown keys keep their JSON order.
            keys.sort_by_key(|k| rank(preferred, k));
            let mut map = Map::new();
            for k in keys {
                path.push(k.clone());
                let v = from_json_at(&obj[k], path, order);
                path.pop();
                map.0.push((k.clone(), v));
            }
            Node::Map(map)
        }
    }
}

fn merge_at(node: &mut Node, value: &Value, path: &mut Vec<String>, order: &KeyOrder) {
    match (&mut *node, value) {
        (Node::Map(map), Value::Object(obj)) => {
            map.0.retain(|(k, _)| obj.contains_key(k));
            for (k, v) in map.0.iter_mut() {
                path.push(k.clone());
                merge_at(v, &obj[k.as_str()], path, order);
                path.pop();
            }
            let preferred = order(path);
            let mut fresh: Vec<&String> = obj.keys().filter(|k| !map.contains_key(k)).collect();
            fresh.sort_by_key(|k| rank(preferred, k));
            for k in fresh {
                path.push(k.clone());
                let v = from_json_at(&obj[k], path, order);
                path.pop();
                // Before the first existing key that the preferred order puts after this one, so
                // `http.headers` added to a request that has a body still lands before `body`.
                let r = rank(preferred, k);
                let at = if r == usize::MAX {
                    map.0.len()
                } else {
                    map.0.iter().position(|(ek, _)| rank(preferred, ek) > r && rank(preferred, ek) != usize::MAX).unwrap_or(map.0.len())
                };
                map.0.insert(at, (k.clone(), v));
            }
        }
        (Node::Seq(items), Value::Array(arr)) => {
            path.push("[]".into());
            let mut old = std::mem::take(items).into_iter();
            let mut out = Vec::with_capacity(arr.len());
            for v in arr {
                match old.next() {
                    Some(mut existing @ Node::Map(_)) if v.is_object() => {
                        merge_at(&mut existing, v, path, order);
                        out.push(existing);
                    }
                    _ => out.push(from_json_at(v, path, order)),
                }
            }
            path.pop();
            *items = out;
        }
        (current, value) => {
            let fresh = from_json_at(value, path, order);
            // JSON has no float / integer distinction for whole numbers: keep `1.0` as written.
            let same_number = matches!((&*current, &fresh), (Node::Float(a), Node::Int(b)) if *a == *b as f64);
            if !same_number {
                *current = fresh;
            }
        }
    }
}

#[cfg(test)]
mod tests;
