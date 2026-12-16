//! Which code runs in which order (`mergeScripts` / `mergeVars` in
//! `bruno-electron/src/utils/collection.js`): pre-request scripts always run collection, folders
//! (outermost first), request; post-response scripts and tests run the other way round in the
//! default "sandwich" flow, and in the same order in the "sequential" flow
//! (`extensions.bruno.scripts.flow` of `opencollection.yml`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{ScriptLevel, ScriptOrigin};
use crate::model::{defaults_of, runtime_of, Action, Script};
use crate::prepare::ItemContext;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptFlow {
    #[default]
    Sandwich,
    Sequential,
}

impl ScriptFlow {
    /// From `opencollection.yml` (`extensions.bruno.scripts.flow`); anything else is sandwich.
    pub fn of_collection(root: &Value) -> Self {
        match root.pointer("/extensions/bruno/scripts/flow").and_then(Value::as_str) {
            Some("sequential") => ScriptFlow::Sequential,
            _ => ScriptFlow::Sandwich,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptPhase {
    BeforeRequest,
    AfterResponse,
    Tests,
}

impl ScriptPhase {
    /// The OpenCollection script `type`.
    pub fn kind(self) -> &'static str {
        match self {
            ScriptPhase::BeforeRequest => "before-request",
            ScriptPhase::AfterResponse => "after-response",
            ScriptPhase::Tests => "tests",
        }
    }
}

/// Puts per-level code (outermost first: collection, folders, request) in the order the phase runs
/// it. Blank code is dropped.
pub fn order_levels(levels: Vec<(ScriptOrigin, String)>, phase: ScriptPhase, flow: ScriptFlow) -> Vec<(ScriptOrigin, String)> {
    let mut blocks: Vec<(ScriptOrigin, String)> = levels.into_iter().filter(|(_, code)| !code.trim().is_empty()).collect();
    if phase != ScriptPhase::BeforeRequest && flow == ScriptFlow::Sandwich {
        blocks.reverse();
    }
    blocks
}

/// The code of one level for a phase: the last script of that type, like Bruno's reader.
fn code_of(scripts: &[Script], phase: ScriptPhase) -> Option<String> {
    scripts.iter().rev().find(|s| s.kind == phase.kind()).map(|s| s.code.clone())
}

/// The code blocks of a request for a phase, in Bruno's order. `request_path` is the request
/// file relative to the collection folder (`users/create-user.yml`); its folders are those of
/// `ctx.folders`, outermost first.
pub fn ordered_blocks(ctx: &ItemContext, request_path: &str, phase: ScriptPhase, flow: ScriptFlow) -> Vec<(ScriptOrigin, String)> {
    let request_path = request_path.replace('\\', "/");
    let dirs: Vec<&str> = request_path.split('/').collect();
    let dirs = &dirs[..dirs.len().saturating_sub(1)];
    let mut levels = Vec::new();
    if let Some(code) = code_of(&defaults_of(&ctx.root).scripts, phase) {
        levels.push((ScriptOrigin::collection(), code));
    }
    for (i, folder) in ctx.folders.iter().enumerate() {
        let Some(folder) = folder else { continue };
        if let Some(code) = code_of(&defaults_of(folder).scripts, phase) {
            let file = if dirs.len() == ctx.folders.len() { format!("{}/folder.yml", dirs[..=i].join("/")) } else { "folder.yml".to_string() };
            levels.push((ScriptOrigin { level: ScriptLevel::Folder, file }, code));
        }
    }
    if let Some(code) = code_of(&runtime_of(&ctx.item).scripts, phase) {
        levels.push((ScriptOrigin::request(request_path.clone()), code));
    }
    order_levels(levels, phase, flow)
}

/// The post-response variables of a request: collection, folders, request, a later level
/// replacing a variable of the same name in place (Bruno's `resVars` map). Disabled actions don't
/// replace anything; only `set-variable` actions of phase `after-response` count.
pub fn merged_actions(ctx: &ItemContext) -> Vec<Action> {
    let mut out: Vec<Action> = Vec::new();
    let mut add = |actions: Vec<Action>| {
        for a in actions {
            if a.disabled || a.kind != "set-variable" || a.phase.as_deref() != Some("after-response") {
                continue;
            }
            match out.iter_mut().find(|e| e.variable.name == a.variable.name) {
                Some(existing) => *existing = a,
                None => out.push(a),
            }
        }
    };
    add(defaults_of(&ctx.root).actions);
    for folder in ctx.folders.iter().flatten() {
        add(defaults_of(folder).actions);
    }
    add(runtime_of(&ctx.item).actions);
    out
}
