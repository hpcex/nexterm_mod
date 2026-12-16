//! What the UI needs from a descriptor pool: the services and methods to pick from, a JSON
//! Schema of a message type for completion and validation in the message editor, and an example
//! message to start from.
//!
//! The schema follows the protobuf JSON mapping (64-bit integers as strings, enums by name,
//! well-known types in their JSON forms) and the field naming of [`JsonOptions`]. Message and
//! enum types are in `$defs` and referenced with `$ref`, so recursive types are fine. Proto
//! details go in `x-proto-*` annotations; comments from the `.proto` become descriptions.

use std::collections::{BTreeMap, HashSet};

use anyhow::{anyhow, Result};
use prost_reflect::{Cardinality, DescriptorPool, EnumDescriptor, FieldDescriptor, FileDescriptor, Kind, MessageDescriptor, MethodDescriptor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::call::JsonOptions;
use super::target::split_method;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MethodKind {
    Unary,
    ClientStreaming,
    ServerStreaming,
    BidiStreaming,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    /// `hello.HelloService`
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub methods: Vec<MethodInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodInfo {
    /// `SayHello`
    pub name: String,
    /// `hello.HelloService.SayHello`
    pub full_name: String,
    /// `/hello.HelloService/SayHello`, as saved in the request's `method`.
    pub path: String,
    pub kind: MethodKind,
    pub input_type: String,
    pub output_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Every service with its methods, sorted by name.
pub fn list_services(pool: &DescriptorPool) -> Vec<ServiceInfo> {
    let mut out: Vec<ServiceInfo> = pool
        .services()
        .map(|s| ServiceInfo {
            name: s.full_name().to_string(),
            description: doc(&s.parent_file(), s.path()),
            methods: s
                .methods()
                .map(|m| MethodInfo {
                    name: m.name().to_string(),
                    full_name: m.full_name().to_string(),
                    path: format!("/{}/{}", s.full_name(), m.name()),
                    kind: MethodKind::of(&m),
                    input_type: m.input().full_name().to_string(),
                    output_type: m.output().full_name().to_string(),
                    description: doc(&m.parent_file(), m.path()),
                })
                .collect(),
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// A method by `/pkg.Service/Method`, `pkg.Service/Method` or `pkg.Service.Method`.
pub fn find_method(pool: &DescriptorPool, method: &str) -> Result<MethodDescriptor> {
    let (service, name) = split_method(method)?;
    let svc = pool.get_service_by_name(&service).ok_or_else(|| anyhow!("找不到服务 {service}，请刷新服务列表"))?;
    let found = svc.methods().find(|m| m.name() == name);
    found.ok_or_else(|| anyhow!("服务 {service} 中没有方法 {name}"))
}

fn message_by_name(pool: &DescriptorPool, name: &str) -> Result<MessageDescriptor> {
    pool.get_message_by_name(name.trim_start_matches('.')).ok_or_else(|| anyhow!("找不到消息类型 {name}"))
}

/// A JSON Schema (draft 2020-12) for messages of type `message`.
pub fn message_schema(pool: &DescriptorPool, message: &str, opts: &JsonOptions) -> Result<Value> {
    let desc = message_by_name(pool, message)?;
    let mut b = SchemaBuilder { defs: BTreeMap::new(), todo: Vec::new(), opts: *opts };
    let root_ref = b.message_ref(&desc);
    while let Some(next) = b.todo.pop() {
        let def = match &next {
            Pending::Message(m) => b.message_def(m),
            Pending::Enum(e) => enum_def(e),
        };
        b.defs.insert(next.name(), def);
    }
    // The root is the message itself (not just a $ref), so editors that ignore a top-level $ref
    // still complete; recursive references go through $defs.
    let mut root = match root_ref {
        Value::Object(o) if o.contains_key("$ref") => b.defs.get(desc.full_name()).cloned().unwrap_or_else(|| json!({})),
        other => other,
    };
    let obj = root.as_object_mut().expect("schema is an object");
    obj.insert("$schema".into(), json!("https://json-schema.org/draft/2020-12/schema"));
    if !b.defs.is_empty() {
        obj.insert("$defs".into(), Value::Object(b.defs.into_iter().collect()));
    }
    Ok(root)
}

enum Pending {
    Message(MessageDescriptor),
    Enum(EnumDescriptor),
}

impl Pending {
    fn name(&self) -> String {
        match self {
            Pending::Message(m) => m.full_name().to_string(),
            Pending::Enum(e) => e.full_name().to_string(),
        }
    }
}

struct SchemaBuilder {
    defs: BTreeMap<String, Value>,
    todo: Vec<Pending>,
    opts: JsonOptions,
}

impl SchemaBuilder {
    fn queue(&mut self, p: Pending) -> Value {
        let name = p.name();
        if !self.defs.contains_key(&name) && !self.todo.iter().any(|t| t.name() == name) {
            // Placeholder so recursion stops here.
            self.defs.insert(name.clone(), Value::Null);
            self.todo.push(p);
        }
        json!({ "$ref": format!("#/$defs/{name}") })
    }

    fn message_ref(&mut self, m: &MessageDescriptor) -> Value {
        match well_known_schema(m.full_name()) {
            Some(s) => s,
            None => self.queue(Pending::Message(m.clone())),
        }
    }

    fn kind_schema(&mut self, kind: &Kind) -> Value {
        match kind {
            Kind::Double | Kind::Float => json!({ "type": "number" }),
            Kind::Int32 | Kind::Sint32 | Kind::Sfixed32 => json!({ "type": "integer", "minimum": i32::MIN, "maximum": i32::MAX }),
            Kind::Uint32 | Kind::Fixed32 => json!({ "type": "integer", "minimum": 0, "maximum": u32::MAX }),
            Kind::Int64 | Kind::Sint64 | Kind::Sfixed64 => json!({ "type": ["string", "integer"], "pattern": "^-?[0-9]+$" }),
            Kind::Uint64 | Kind::Fixed64 => json!({ "type": ["string", "integer"], "pattern": "^[0-9]+$", "minimum": 0 }),
            Kind::Bool => json!({ "type": "boolean" }),
            Kind::String => json!({ "type": "string" }),
            Kind::Bytes => json!({ "type": "string", "contentEncoding": "base64" }),
            Kind::Enum(e) if e.full_name() == "google.protobuf.NullValue" => json!({ "type": "null" }),
            Kind::Enum(e) => self.queue(Pending::Enum(e.clone())),
            Kind::Message(m) => self.message_ref(m),
        }
    }

    fn field_schema(&mut self, f: &FieldDescriptor) -> Value {
        let mut s = if f.is_map() {
            let entry = f.kind().as_message().cloned().expect("map entry");
            let key = entry.map_entry_key_field();
            let value = self.kind_schema(&entry.map_entry_value_field().kind());
            let mut m = json!({ "type": "object", "additionalProperties": value });
            match key.kind() {
                Kind::Bool => m["propertyNames"] = json!({ "enum": ["true", "false"] }),
                Kind::String => {}
                Kind::Uint32 | Kind::Fixed32 | Kind::Uint64 | Kind::Fixed64 => m["propertyNames"] = json!({ "pattern": "^[0-9]+$" }),
                _ => m["propertyNames"] = json!({ "pattern": "^-?[0-9]+$" }),
            }
            m
        } else if f.is_list() {
            json!({ "type": "array", "items": self.kind_schema(&f.kind()) })
        } else {
            self.kind_schema(&f.kind())
        };
        let obj = s.as_object_mut().expect("schema is an object");
        let proto_type = field_type_name(f);
        let description = match doc(&f.parent_file(), f.path()) {
            Some(d) => format!("{d}\n\n{proto_type} {} = {}", f.name(), f.number()),
            None => format!("{proto_type} {} = {}", f.name(), f.number()),
        };
        obj.insert("description".into(), json!(description));
        obj.insert("x-proto-type".into(), json!(proto_type));
        obj.insert("x-proto-number".into(), json!(f.number()));
        if let Some(o) = f.containing_oneof() {
            if !o.is_synthetic() {
                obj.insert("x-proto-oneof".into(), json!(o.name()));
            }
        }
        s
    }

    fn message_def(&mut self, m: &MessageDescriptor) -> Value {
        let mut props = Map::new();
        let mut oneofs: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut required = Vec::new();
        for f in m.fields() {
            let name = field_json_name(&f, &self.opts);
            if let Some(o) = f.containing_oneof() {
                if !o.is_synthetic() {
                    oneofs.entry(o.name().to_string()).or_default().push(name.clone());
                }
            }
            if f.cardinality() == Cardinality::Required {
                required.push(name.clone());
            }
            let schema = self.field_schema(&f);
            props.insert(name, schema);
        }
        let mut def = json!({ "type": "object", "title": m.full_name(), "properties": props, "additionalProperties": false });
        if let Some(d) = doc(&m.parent_file(), m.path()) {
            def["description"] = json!(d);
        }
        if !oneofs.is_empty() {
            def["x-proto-oneofs"] = json!(oneofs);
        }
        if !required.is_empty() {
            def["required"] = json!(required);
        }
        def
    }
}

fn enum_def(e: &EnumDescriptor) -> Value {
    let names: Vec<String> = e.values().map(|v| v.name().to_string()).collect();
    let numbers: Vec<i32> = e.values().map(|v| v.number()).collect();
    let mut def = json!({ "type": "string", "title": e.full_name(), "enum": names, "x-proto-enum-numbers": numbers });
    if let Some(d) = doc(&e.parent_file(), e.path()) {
        def["description"] = json!(d);
    }
    def
}

/// JSON forms of the well-known types.
fn well_known_schema(full_name: &str) -> Option<Value> {
    let nullable = |t: Value| json!({ "type": t });
    Some(match full_name {
        "google.protobuf.Timestamp" => json!({ "type": "string", "format": "date-time", "examples": ["1970-01-01T00:00:00Z"] }),
        "google.protobuf.Duration" => json!({ "type": "string", "pattern": "^-?[0-9]+(\\.[0-9]{1,9})?s$", "examples": ["1.5s"] }),
        "google.protobuf.FieldMask" => json!({ "type": "string", "examples": ["name,address.city"] }),
        "google.protobuf.Struct" => json!({ "type": "object" }),
        "google.protobuf.Value" => json!({}),
        "google.protobuf.ListValue" => json!({ "type": "array" }),
        "google.protobuf.Empty" => json!({ "type": "object", "additionalProperties": false }),
        "google.protobuf.Any" => json!({ "type": "object", "properties": { "@type": { "type": "string" } }, "required": ["@type"] }),
        "google.protobuf.DoubleValue" | "google.protobuf.FloatValue" => nullable(json!(["number", "null"])),
        "google.protobuf.Int64Value" | "google.protobuf.UInt64Value" => nullable(json!(["string", "integer", "null"])),
        "google.protobuf.Int32Value" | "google.protobuf.UInt32Value" => nullable(json!(["integer", "null"])),
        "google.protobuf.BoolValue" => nullable(json!(["boolean", "null"])),
        "google.protobuf.StringValue" | "google.protobuf.BytesValue" => nullable(json!(["string", "null"])),
        _ => return None,
    })
}

/// `string`, `repeated hello.Item`, `map<string, int64>`, `optional int32` ...
fn field_type_name(f: &FieldDescriptor) -> String {
    fn kind_name(k: &Kind) -> String {
        match k {
            Kind::Message(m) => m.full_name().to_string(),
            Kind::Enum(e) => e.full_name().to_string(),
            other => format!("{other:?}").to_ascii_lowercase(),
        }
    }
    if f.is_map() {
        let entry = f.kind().as_message().cloned().expect("map entry");
        return format!("map<{}, {}>", kind_name(&entry.map_entry_key_field().kind()), kind_name(&entry.map_entry_value_field().kind()));
    }
    let base = kind_name(&f.kind());
    if f.is_list() {
        format!("repeated {base}")
    } else if f.cardinality() == Cardinality::Required {
        format!("required {base}")
    } else if f.field_descriptor_proto().proto3_optional() {
        format!("optional {base}")
    } else {
        base
    }
}

fn field_json_name(f: &FieldDescriptor, opts: &JsonOptions) -> String {
    if opts.proto_field_names {
        f.name().to_string()
    } else {
        f.json_name().to_string()
    }
}

/// The comment in front of (or after) the element at `path`, when the file kept source info.
fn doc(file: &FileDescriptor, path: &[i32]) -> Option<String> {
    let info = file.file_descriptor_proto().source_code_info.as_ref()?;
    let loc = info.location.iter().find(|l| l.path == path)?;
    let text = loc.leading_comments.as_deref().filter(|s| !s.trim().is_empty()).or(loc.trailing_comments.as_deref())?;
    let text = text.lines().map(str::trim).collect::<Vec<_>>().join("\n").trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Recursion stops at this depth (and at a type already being expanded).
const EXAMPLE_DEPTH: usize = 6;

/// An example message of type `message`: every field with its default value (only the first
/// field of each oneof), one element in repeated fields and maps, nested messages expanded
/// until they recurse; `Any` fields are left out. It parses back as a valid message.
pub fn example_message(pool: &DescriptorPool, message: &str, opts: &JsonOptions) -> Result<Value> {
    let desc = message_by_name(pool, message)?;
    Ok(message_example(&desc, 0, &mut Vec::new(), opts).unwrap_or_else(|| json!({})))
}

fn message_example(m: &MessageDescriptor, depth: usize, stack: &mut Vec<String>, opts: &JsonOptions) -> Option<Value> {
    // An Any needs a real "@type"; leave it out rather than give one that does not parse.
    if m.full_name() == "google.protobuf.Any" {
        return None;
    }
    if let Some(v) = well_known_example(m.full_name()) {
        return Some(v);
    }
    if depth > EXAMPLE_DEPTH || stack.iter().any(|s| s == m.full_name()) {
        return None;
    }
    stack.push(m.full_name().to_string());
    let mut obj = Map::new();
    let mut oneofs_done = HashSet::new();
    for f in m.fields() {
        if let Some(o) = f.containing_oneof() {
            if !o.is_synthetic() && oneofs_done.contains(o.full_name()) {
                continue;
            }
        }
        let value = if f.is_map() {
            let entry = f.kind().as_message().cloned().expect("map entry");
            match kind_example(&entry.map_entry_value_field().kind(), depth + 1, stack, opts) {
                Some(v) => json!({ map_key_example(&entry.map_entry_key_field().kind()): v }),
                None => json!({}),
            }
        } else if f.is_list() {
            match kind_example(&f.kind(), depth + 1, stack, opts) {
                Some(v) => json!([v]),
                None => json!([]),
            }
        } else {
            match kind_example(&f.kind(), depth + 1, stack, opts) {
                Some(v) => v,
                None => continue,
            }
        };
        if let Some(o) = f.containing_oneof() {
            if !o.is_synthetic() {
                oneofs_done.insert(o.full_name().to_string());
            }
        }
        obj.insert(field_json_name(&f, opts), value);
    }
    stack.pop();
    Some(Value::Object(obj))
}

fn kind_example(kind: &Kind, depth: usize, stack: &mut Vec<String>, opts: &JsonOptions) -> Option<Value> {
    Some(match kind {
        Kind::Double | Kind::Float => json!(0.0),
        Kind::Int32 | Kind::Sint32 | Kind::Sfixed32 | Kind::Uint32 | Kind::Fixed32 => json!(0),
        Kind::Int64 | Kind::Sint64 | Kind::Sfixed64 | Kind::Uint64 | Kind::Fixed64 => json!("0"),
        Kind::Bool => json!(false),
        Kind::String | Kind::Bytes => json!(""),
        Kind::Enum(e) if e.full_name() == "google.protobuf.NullValue" => Value::Null,
        Kind::Enum(e) => json!(e.default_value().name()),
        Kind::Message(m) => return message_example(m, depth, stack, opts),
    })
}

fn map_key_example(kind: &Kind) -> &'static str {
    match kind {
        Kind::String => "key",
        Kind::Bool => "true",
        _ => "0",
    }
}

fn well_known_example(full_name: &str) -> Option<Value> {
    Some(match full_name {
        "google.protobuf.Timestamp" => json!("1970-01-01T00:00:00Z"),
        "google.protobuf.Duration" => json!("0s"),
        "google.protobuf.FieldMask" => json!(""),
        "google.protobuf.Struct" | "google.protobuf.Empty" => json!({}),
        "google.protobuf.Value" => Value::Null,
        "google.protobuf.ListValue" => json!([]),
        "google.protobuf.DoubleValue" | "google.protobuf.FloatValue" => json!(0.0),
        "google.protobuf.Int64Value" | "google.protobuf.UInt64Value" => json!("0"),
        "google.protobuf.Int32Value" | "google.protobuf.UInt32Value" => json!(0),
        "google.protobuf.BoolValue" => json!(false),
        "google.protobuf.StringValue" | "google.protobuf.BytesValue" => json!(""),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grpc::call::{message_from_json, message_to_json};
    use crate::grpc::protos::compile_sources;

    const SHAPES: &str = r#"
syntax = "proto3";
package shapes;
import "google/protobuf/timestamp.proto";
import "google/protobuf/duration.proto";
import "google/protobuf/struct.proto";
import "google/protobuf/wrappers.proto";
import "google/protobuf/any.proto";
import "google/protobuf/empty.proto";

// Draws shapes.
service Canvas {
  // Draws one shape.
  rpc Draw(Shape) returns (google.protobuf.Empty);
  rpc Watch(google.protobuf.Empty) returns (stream Shape);
  rpc Upload(stream Shape) returns (Summary);
  rpc Live(stream Shape) returns (stream Shape);
}

// The color of a shape.
enum Color {
  COLOR_UNSPECIFIED = 0;
  RED = 1;
  GREEN = 2;
}

message Point { double x = 1; double y = 2; }

// A shape.
message Shape {
  // Unique name.
  string name = 1;
  Color color = 2;
  repeated Point points = 3;
  map<string, int64> tags = 4;
  map<int32, Point> layers = 5;
  oneof kind {
    double radius = 6;
    Point corner = 7;
  }
  optional int32 z_index = 8;
  bytes thumbnail = 9;
  google.protobuf.Timestamp created_at = 10;
  google.protobuf.Duration ttl = 11;
  google.protobuf.Struct extra = 12;
  google.protobuf.Int64Value version = 13;
  google.protobuf.Any attachment = 14;
  repeated Shape children = 15;
  Shape parent = 16;
  uint64 big_id = 17;
  google.protobuf.Value anything = 18;
  repeated Color palette = 19;
}

message Summary { int32 count = 1; }
"#;

    fn pool() -> DescriptorPool {
        compile_sources(&[("shapes.proto", SHAPES)]).unwrap()
    }

    #[test]
    fn lists_services() {
        let services = list_services(&pool());
        assert_eq!(services.len(), 1);
        let s = &services[0];
        assert_eq!(s.name, "shapes.Canvas");
        assert_eq!(s.description.as_deref(), Some("Draws shapes."));
        let kinds: Vec<(String, MethodKind)> = s.methods.iter().map(|m| (m.name.clone(), m.kind)).collect();
        assert_eq!(
            kinds,
            vec![
                ("Draw".into(), MethodKind::Unary),
                ("Watch".into(), MethodKind::ServerStreaming),
                ("Upload".into(), MethodKind::ClientStreaming),
                ("Live".into(), MethodKind::BidiStreaming)
            ]
        );
        let draw = &s.methods[0];
        assert_eq!(draw.path, "/shapes.Canvas/Draw");
        assert_eq!(draw.full_name, "shapes.Canvas.Draw");
        assert_eq!(draw.input_type, "shapes.Shape");
        assert_eq!(draw.output_type, "google.protobuf.Empty");
        assert_eq!(draw.description.as_deref(), Some("Draws one shape."));
        assert_eq!(serde_json::to_value(draw.kind).unwrap(), "unary");
        assert_eq!(serde_json::to_value(MethodKind::BidiStreaming).unwrap(), "bidi-streaming");

        let p = pool();
        assert_eq!(find_method(&p, "/shapes.Canvas/Live").unwrap().name(), "Live");
        assert_eq!(find_method(&p, "shapes.Canvas.Upload").unwrap().name(), "Upload");
        assert!(find_method(&p, "/shapes.Canvas/Nope").unwrap_err().to_string().contains("Nope"));
        assert!(find_method(&p, "/shapes.Nope/Draw").unwrap_err().to_string().contains("shapes.Nope"));
    }

    #[test]
    fn schema_of_a_message() {
        let s = message_schema(&pool(), "shapes.Shape", &JsonOptions::default()).unwrap();
        assert_eq!(s["$schema"], "https://json-schema.org/draft/2020-12/schema");
        assert_eq!(s["title"], "shapes.Shape");
        assert_eq!(s["description"], "A shape.");
        assert_eq!(s["additionalProperties"], false);
        let p = &s["properties"];
        assert_eq!(p["name"]["type"], "string");
        assert!(p["name"]["description"].as_str().unwrap().starts_with("Unique name."));
        assert_eq!(p["color"]["$ref"], "#/$defs/shapes.Color");
        assert_eq!(s["$defs"]["shapes.Color"]["enum"], json!(["COLOR_UNSPECIFIED", "RED", "GREEN"]));
        assert_eq!(s["$defs"]["shapes.Color"]["description"], "The color of a shape.");
        assert_eq!(p["points"]["type"], "array");
        assert_eq!(p["points"]["items"]["$ref"], "#/$defs/shapes.Point");
        assert_eq!(p["points"]["x-proto-type"], "repeated shapes.Point");
        assert_eq!(p["tags"]["type"], "object");
        assert_eq!(p["tags"]["additionalProperties"]["type"], json!(["string", "integer"]));
        assert_eq!(p["tags"]["x-proto-type"], "map<string, int64>");
        assert_eq!(p["layers"]["propertyNames"]["pattern"], "^-?[0-9]+$");
        assert_eq!(p["radius"]["x-proto-oneof"], "kind");
        assert_eq!(s["x-proto-oneofs"]["kind"], json!(["radius", "corner"]));
        assert_eq!(p["z_index"]["x-proto-type"], "optional int32");
        assert!(p["z_index"].get("x-proto-oneof").is_none(), "synthetic oneofs are not oneofs");
        assert_eq!(p["thumbnail"]["contentEncoding"], "base64");
        assert_eq!(p["created_at"]["format"], "date-time");
        assert_eq!(p["ttl"]["type"], "string");
        assert_eq!(p["extra"]["type"], "object");
        assert_eq!(p["version"]["type"], json!(["string", "integer", "null"]));
        assert_eq!(p["attachment"]["required"], json!(["@type"]));
        // Recursion goes through $defs.
        assert_eq!(p["children"]["items"]["$ref"], "#/$defs/shapes.Shape");
        assert_eq!(p["parent"]["$ref"], "#/$defs/shapes.Shape");
        assert_eq!(s["$defs"]["shapes.Shape"]["title"], "shapes.Shape");
        assert_eq!(p["big_id"]["x-proto-number"], 17);
        assert_eq!(p["palette"]["items"]["$ref"], "#/$defs/shapes.Color");
        // No placeholders left behind.
        for (name, def) in s["$defs"].as_object().unwrap() {
            assert!(def.is_object(), "{name}");
        }

        let camel = message_schema(&pool(), "shapes.Shape", &JsonOptions { proto_field_names: false, emit_defaults: true }).unwrap();
        assert!(camel["properties"].get("createdAt").is_some());
        assert!(camel["properties"].get("created_at").is_none());

        // A well-known type as the root.
        let ts = message_schema(&pool(), "google.protobuf.Timestamp", &JsonOptions::default()).unwrap();
        assert_eq!(ts["format"], "date-time");
        assert!(message_schema(&pool(), "shapes.Nope", &JsonOptions::default()).is_err());
    }

    #[test]
    fn example_parses_back() {
        let p = pool();
        let opts = JsonOptions::default();
        let ex = example_message(&p, "shapes.Shape", &opts).unwrap();
        assert_eq!(ex["name"], "");
        assert_eq!(ex["color"], "COLOR_UNSPECIFIED");
        assert_eq!(ex["points"], json!([{ "x": 0.0, "y": 0.0 }]));
        assert_eq!(ex["tags"], json!({ "key": "0" }));
        assert_eq!(ex["layers"], json!({ "0": { "x": 0.0, "y": 0.0 } }));
        assert_eq!(ex["radius"], 0.0);
        assert!(ex.get("corner").is_none(), "one field per oneof");
        assert_eq!(ex["created_at"], "1970-01-01T00:00:00Z");
        assert_eq!(ex["ttl"], "0s");
        assert_eq!(ex["children"], json!([]), "recursion stops");
        assert!(ex.get("parent").is_none());
        assert_eq!(ex["big_id"], "0");
        assert_eq!(ex["palette"], json!(["COLOR_UNSPECIFIED"]));
        assert!(ex.get("attachment").is_none(), "an Any needs a type");

        let desc = p.get_message_by_name("shapes.Shape").unwrap();
        let msg = message_from_json(desc.clone(), &ex.to_string()).unwrap();
        let back = message_to_json(&msg, &opts).unwrap();
        assert_eq!(back["created_at"], "1970-01-01T00:00:00Z");

        let camel = JsonOptions { proto_field_names: false, emit_defaults: true };
        let ex = example_message(&p, "shapes.Shape", &camel).unwrap();
        assert!(ex.get("zIndex").is_some());
        message_from_json(desc, &ex.to_string()).unwrap();

        assert_eq!(example_message(&p, "google.protobuf.Empty", &opts).unwrap(), json!({}));
    }

    #[test]
    fn json_both_ways() {
        let p = pool();
        let desc = p.get_message_by_name("shapes.Shape").unwrap();
        let msg = message_from_json(
            desc.clone(),
            r#"{"name":"a","zIndex":3,"big_id":"18446744073709551615","color":"RED","tags":{"k":5},"createdAt":"2024-01-02T03:04:05Z","ttl":"1.5s"}"#,
        )
        .unwrap();
        let out = message_to_json(&msg, &JsonOptions::default()).unwrap();
        assert_eq!(out["z_index"], 3);
        assert_eq!(out["big_id"], "18446744073709551615");
        assert_eq!(out["tags"]["k"], "5");
        assert_eq!(out["color"], "RED");
        assert_eq!(out["ttl"], "1.500s");
        assert_eq!(out["points"], json!([]), "defaults included");
        let sparse = message_to_json(&msg, &JsonOptions { proto_field_names: false, emit_defaults: false }).unwrap();
        assert_eq!(sparse["zIndex"], 3);
        assert!(sparse.get("points").is_none());

        assert!(message_from_json(desc.clone(), "").is_ok(), "empty means {{}}");
        let e = message_from_json(desc.clone(), r#"{"nope": 1}"#).unwrap_err().to_string();
        assert!(e.contains("shapes.Shape") && e.contains("nope"), "{e}");
        let e = message_from_json(desc.clone(), r#"{"name": "#).unwrap_err().to_string();
        assert!(e.contains("JSON"), "{e}");
        let e = message_from_json(desc.clone(), r#"{} {}"#).unwrap_err().to_string();
        assert!(e.contains("JSON"), "{e}");
        assert!(message_from_json(desc, r#"{"radius": 1, "corner": {}}"#).is_err(), "two fields of one oneof");
    }
}
