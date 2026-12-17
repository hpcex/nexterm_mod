//! MCP tools for remote desktop panes (RDP / VNC): screenshots of the remote screen and
//! keyboard / mouse actions.
//!
//! Screenshots come straight from the session's framebuffer in the backend (`FrameOut`),
//! never from the page: a minimized WebView2 is throttled, and the framebuffer is current
//! whether or not the pane drew it. VNC is asked for the whole picture first (it only
//! requests updates while the pane keeps up).
//!
//! The agent's coordinates are those of its latest full screenshot of the pane
//! ([`ShotView`]); a `region` screenshot magnifies part of it and leaves that mapping alone.
//! While the agent holds the pane the remote desktop keeps its size (`lib.rs` holds the
//! pane's resizes back), so the mapping stays valid until the agent gives the pane back.
//!
//! Actions follow the computer-use action set (left_click, type, key, scroll …). Input goes
//! to `DesktopManager::input` directly (the user's input is blocked at the Tauri commands),
//! in steps with short pauses where remote UIs need them (drag, double click). Before each
//! step the agent must still hold the pane; if it lost it, everything is released. Apart from
//! `left_mouse_down`, nothing stays pressed after a call.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::desktop::frame::FrameOut;
use crate::desktop::mcp_keys::{self, Combo};
use crate::desktop::mcp_view::{self, ShotView, DEFAULT_MAX_SIDE, MAX_MAX_SIDE, MIN_MAX_SIDE};
use crate::desktop::InputEvent;

pub const TOOL_NAMES: &[&str] = &["desktop_screenshot", "desktop_action"];

const ACTIONS: &[&str] = &[
    "left_click",
    "right_click",
    "middle_click",
    "double_click",
    "triple_click",
    "mouse_move",
    "left_click_drag",
    "left_mouse_down",
    "left_mouse_up",
    "scroll",
    "type",
    "key",
    "hold_key",
    "wait",
];

/// Longest wait for VNC's answer to a full refresh.
const REFRESH_WAIT: Duration = Duration::from_millis(1500);
/// A picture this long unchanged after the refresh started arriving counts as complete.
const REFRESH_QUIET: Duration = Duration::from_millis(80);
/// Encoded image size the model is sent at most (base64 characters).
const IMAGE_BUDGET: usize = 1_500_000;
/// After an action: the screen counts as settled once unchanged this long (default) …
const SETTLE_DEFAULT: u64 = 400;
/// … but the screenshot is taken after this at the latest.
const SETTLE_MAX: Duration = Duration::from_secs(5);
/// A left button pressed with left_mouse_down and never released is let go after this.
const HELD_MAX: Duration = Duration::from_secs(30);
const TYPE_MAX: usize = 4000;
const DURATION_MAX: f64 = 10.0;

/// What a tool call returns: plain text, or MCP content items (text + image).
pub enum ToolOutput {
    Text(String),
    Content(Vec<Value>),
}

impl From<String> for ToolOutput {
    fn from(text: String) -> Self {
        ToolOutput::Text(text)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct PaneState {
    /// The latest full screenshot (what the agent's coordinates mean).
    view: Option<ShotView>,
    /// Where the agent last put the mouse (remote pixels); none = never moved.
    pointer: Option<(u16, u16)>,
    /// left_mouse_down without left_mouse_up yet.
    held_since: Option<Instant>,
}

fn panes() -> &'static Mutex<HashMap<String, PaneState>> {
    static P: OnceLock<Mutex<HashMap<String, PaneState>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

fn with_pane<R>(pane: &str, f: impl FnOnce(&mut PaneState) -> R) -> R {
    f(lock(panes()).entry(pane.to_string()).or_default())
}

/// The pane was closed.
pub fn forget(pane: &str) {
    lock(panes()).remove(pane);
}

/// The agent no longer holds the pane (`DesktopManager::agent_left` released everything).
pub fn released(pane: &str) {
    if let Some(p) = lock(panes()).get_mut(pane) {
        p.held_since = None;
    }
}

pub fn tool_defs(pane: &Value) -> Vec<Value> {
    let point = json!({ "type": "array", "items": { "type": "number" }, "minItems": 2, "maxItems": 2 });
    vec![
        json!({
            "name": "desktop_screenshot",
            "description": "截取远程桌面窗格（RDP / VNC）的当前画面，返回 PNG 图片。全屏截图默认长边缩到 1280 像素；之后 desktop_action 一律使用最近一次全屏截图的坐标。region 只截取全屏截图中的一块区域并按远端原始像素输出（用来看清小字），不改变坐标基准。截图里画出的箭头是 AI 自己的鼠标位置。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "max_side": { "type": "integer", "minimum": MIN_MAX_SIDE, "maximum": MAX_MAX_SIDE, "description": "图片长边的最大像素数，默认 1280" },
                    "region": {
                        "type": "object",
                        "description": "可选：全屏截图坐标中的一块区域（局部放大）。需要先有一张全屏截图。",
                        "properties": {
                            "x": { "type": "number" },
                            "y": { "type": "number" },
                            "w": { "type": "number" },
                            "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"]
                    }
                },
                "required": ["pane"]
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "desktop_action",
            "description": "在远程桌面窗格（RDP / VNC）上操作鼠标和键盘，坐标使用最近一次全屏 desktop_screenshot 的坐标。默认在动作后等画面稳定并附一张新的全屏截图（screenshot: false 关闭）。\
动作：left_click / right_click / middle_click / double_click / triple_click（coordinate，可用 text 按住修饰键如 \"ctrl\"、\"shift\"）；mouse_move；left_click_drag（start_coordinate → coordinate）；\
left_mouse_down / left_mouse_up（按下后会一直保持，必须配对 left_mouse_up）；scroll（scroll_direction、scroll_amount）；\
type（text 为要输入的文字，换行按 Enter、制表符按 Tab 发送；VNC 下非 Latin-1 字符依赖服务器支持 Unicode keysym）；\
key（text 为 xdotool 风格的按键组合，如 \"Return\"、\"ctrl+c\"、\"super+r\"、\"alt+F4\"、\"ctrl+alt+Delete\"，多个组合用空格分隔依次按下）；\
hold_key（按住 text 中的组合 duration 秒后松开）；wait（等待 duration 秒）。没有给 coordinate 的鼠标动作使用当前鼠标位置。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "action": { "type": "string", "enum": ACTIONS },
                    "coordinate": point,
                    "start_coordinate": point,
                    "text": { "type": "string" },
                    "scroll_direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                    "scroll_amount": { "type": "integer", "minimum": 1, "maximum": 20, "description": "滚动档数，默认 3" },
                    "duration": { "type": "number", "minimum": 0, "maximum": DURATION_MAX, "description": "秒，hold_key / wait 使用" },
                    "screenshot": { "type": "boolean", "description": "动作后附带全屏截图，默认 true" },
                    "settle_ms": { "type": "integer", "minimum": 100, "maximum": 5000, "description": "画面静止多久算稳定，默认 400" },
                    "max_side": { "type": "integer", "minimum": MIN_MAX_SIDE, "maximum": MAX_MAX_SIDE }
                },
                "required": ["pane", "action"]
            }
        }),
    ]
}

fn short(text: &str, max: usize) -> String {
    let one_line = text.replace(['\r', '\n'], "⏎");
    let mut s: String = one_line.chars().take(max).collect();
    if one_line.chars().count() > max {
        s.push('…');
    }
    s
}

/// What the pane banner shows while the call runs.
pub fn activity(name: &str, args: &Value) -> String {
    if name == "desktop_screenshot" {
        return if args.get("region").is_some_and(|r| r.is_object()) { "📷 局部截图".into() } else { "📷 截图".into() };
    }
    let text = args.get("text").and_then(Value::as_str).unwrap_or("");
    let at = args
        .get("coordinate")
        .and_then(Value::as_array)
        .and_then(|a| Some(format!(" ({}, {})", a.first()?.as_f64()?.round(), a.get(1)?.as_f64()?.round())))
        .unwrap_or_default();
    match args.get("action").and_then(Value::as_str).unwrap_or("") {
        "left_click" => format!("🖱 点击{at}"),
        "right_click" => format!("🖱 右键点击{at}"),
        "middle_click" => format!("🖱 中键点击{at}"),
        "double_click" => format!("🖱 双击{at}"),
        "triple_click" => format!("🖱 三击{at}"),
        "mouse_move" => format!("🖱 移动{at}"),
        "left_click_drag" => format!("🖱 拖拽到{at}"),
        "left_mouse_down" => format!("🖱 按下左键{at}"),
        "left_mouse_up" => format!("🖱 松开左键{at}"),
        "scroll" => format!("🖱 滚动{at}"),
        "type" => format!("⌨ 输入 “{}”", short(text, 30)),
        "key" | "hold_key" => format!("⌨ {}", short(text, 40)),
        "wait" => "⏳ 等待".into(),
        _ => "🖱 操作远程桌面".into(),
    }
}

pub fn call(app: &AppHandle, name: &str, pane: &str, args: &Value) -> Result<ToolOutput, String> {
    let state = app.try_state::<crate::AppContext>().ok_or("Nexterm 尚未初始化")?;
    let ctx: &crate::AppContext = &state;
    let status = ctx.desktops.status(pane).ok_or("该窗格没有活动的远程桌面连接")?;
    match status.status.as_str() {
        "connected" => {}
        "error" => return Err(format!("远程桌面连接失败：{}", status.error.unwrap_or_default())),
        "disconnected" => return Err("远程桌面已断开。".into()),
        _ => return Err("远程桌面还没有连接上，稍后用 list_panes 查看 status。".into()),
    }
    let frames = ctx.desktops.frames(pane).ok_or("该窗格没有活动的远程桌面连接")?;
    let vnc = status.protocol == "vnc";
    let max_side = args
        .get("max_side")
        .and_then(Value::as_u64)
        .map(|v| (v as u32).clamp(MIN_MAX_SIDE, MAX_MAX_SIDE))
        .unwrap_or(DEFAULT_MAX_SIDE);

    // A button left pressed too long (the agent forgot left_mouse_up): let go first.
    let mut notes = Vec::new();
    if with_pane(pane, |p| p.held_since.is_some_and(|t| t.elapsed() > HELD_MAX) && p.held_since.take().is_some()) {
        ctx.desktops.input(pane, vec![InputEvent::ReleaseAll]);
        notes.push("左键按下超过 30 秒没有 left_mouse_up，已自动松开。".to_string());
    }

    match name {
        "desktop_screenshot" => {
            let shot = match args.get("region").filter(|r| r.is_object()) {
                Some(region) => {
                    let fresh = refresh(ctx, pane, &frames, vnc);
                    region_shot(pane, &frames, region, max_side, fresh)?
                }
                None => screenshot(ctx, pane, &frames, vnc, max_side)?,
            };
            notes.push(shot.text);
            Ok(image_output(notes.join("\n"), shot.png_base64))
        }
        "desktop_action" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("");
            if !ACTIONS.contains(&action) {
                return Err(format!("未知的 action「{action}」，可用：{}", ACTIONS.join("、")));
            }
            if status.view_only && action != "wait" {
                return Err("这个 VNC 会话是只读模式，不能发送键盘和鼠标操作（只能截图）。".into());
            }
            let driver = Driver { app, ctx, pane, frames: &frames };
            let summary = match driver.run(action, args) {
                Ok(s) => s,
                Err(e) => {
                    // Whatever got pressed before the failure is let go.
                    ctx.desktops.input(pane, vec![InputEvent::ReleaseAll]);
                    with_pane(pane, |p| p.held_since = None);
                    return Err(e);
                }
            };
            notes.push(summary);
            if !args.get("screenshot").and_then(Value::as_bool).unwrap_or(true) {
                return Ok(ToolOutput::Text(notes.join("\n")));
            }
            let settle_ms = args.get("settle_ms").and_then(Value::as_u64).unwrap_or(SETTLE_DEFAULT).clamp(100, 5000);
            settle(ctx, pane, &frames, vnc, Duration::from_millis(settle_ms), Instant::now());
            let shot = screenshot(ctx, pane, &frames, vnc, max_side)?;
            notes.push(shot.text);
            Ok(image_output(notes.join("\n"), shot.png_base64))
        }
        _ => Err(format!("未知工具 {name}")),
    }
}

fn image_output(text: String, png_base64: String) -> ToolOutput {
    ToolOutput::Content(vec![
        json!({ "type": "text", "text": text }),
        json!({ "type": "image", "mimeType": "image/png", "data": png_base64 }),
    ])
}

/// VNC: ask for the whole picture and wait for it. False when it did not come in time.
fn refresh(ctx: &crate::AppContext, pane: &str, frames: &FrameOut, vnc: bool) -> bool {
    if !vnc {
        return true;
    }
    let v0 = frames.version();
    ctx.desktops.refresh(pane, true);
    wait_refresh(frames, v0, REFRESH_WAIT)
}

/// Wait for the refreshed picture: pixels newer than `v0`, then a short quiet spell (the
/// refresh arrives in several updates). False on timeout.
fn wait_refresh(frames: &FrameOut, v0: u64, timeout: Duration) -> bool {
    let start = Instant::now();
    let mut seen = false;
    while start.elapsed() < timeout {
        if !seen && frames.version() != v0 {
            seen = true;
        }
        if seen && frames.quiet_for() >= REFRESH_QUIET {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    seen
}

/// After an action: wait until the picture has not changed for `quiet` (counting from the
/// action at the earliest, so the remote side gets time to react), at most [`SETTLE_MAX`].
/// VNC keeps asking for updates meanwhile (the pane may be hidden and not pacing them).
fn settle(ctx: &crate::AppContext, pane: &str, frames: &FrameOut, vnc: bool, quiet: Duration, since: Instant) {
    let mut asked: Option<Instant> = None;
    loop {
        let quiet_for = frames.quiet_for().min(since.elapsed());
        if quiet_for >= quiet || since.elapsed() >= SETTLE_MAX {
            return;
        }
        if vnc && asked.map_or(true, |t| t.elapsed() >= Duration::from_millis(200)) {
            ctx.desktops.refresh(pane, false);
            asked = Some(Instant::now());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

struct Shot {
    text: String,
    png_base64: String,
}

/// Shrink to at most `max_side`, draw the agent's pointer (source pixel coordinates), and
/// encode; smaller again while over the size budget.
fn encode(rgba: &[u8], w: u32, h: u32, max_side: u32, pointer: Option<(u32, u32)>) -> Result<(String, u32, u32), String> {
    let mut side = max_side;
    loop {
        let (sw, sh) = mcp_view::fit_size(w, h, side);
        let mut rgb = mcp_view::shrink_to_rgb(rgba, w, h, sw, sh);
        if let Some((px, py)) = pointer {
            let x = (u64::from(px) * u64::from(sw) / u64::from(w.max(1))) as u32;
            let y = (u64::from(py) * u64::from(sh) / u64::from(h.max(1))) as u32;
            mcp_view::draw_pointer(&mut rgb, sw, sh, x, y);
        }
        let png = mcp_view::encode_png(&rgb, sw, sh)?;
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        if data.len() <= IMAGE_BUDGET || side <= MIN_MAX_SIDE {
            return Ok((data, sw, sh));
        }
        side = (side * 3 / 4).max(MIN_MAX_SIDE);
    }
}

/// A full screenshot (VNC refreshed first); it becomes the pane's coordinate reference.
fn screenshot(ctx: &crate::AppContext, pane: &str, frames: &FrameOut, vnc: bool, max_side: u32) -> Result<Shot, String> {
    let fresh = refresh(ctx, pane, frames, vnc);
    let generation = frames.generation();
    let snap = frames.snapshot(None).ok_or("远程桌面还没有画面，稍后再试。")?;
    if frames.generation() != generation {
        return Err("远程桌面的分辨率正在变化，请重新截图。".into());
    }
    let pointer = with_pane(pane, |p| p.pointer).map(|(x, y)| (u32::from(x), u32::from(y)));
    let pointer = pointer.filter(|&(x, y)| x < snap.width && y < snap.height);
    let (data, shot_w, shot_h) = encode(&snap.rgba, snap.width, snap.height, max_side, pointer)?;
    let view = ShotView { generation, remote_w: snap.width, remote_h: snap.height, shot_w, shot_h };
    with_pane(pane, |p| p.view = Some(view));
    let mut text = if (shot_w, shot_h) == (snap.width, snap.height) {
        format!("远程桌面截图 {shot_w}x{shot_h}（与远端分辨率相同）。之后操作远程桌面时使用这张截图的坐标。")
    } else {
        format!(
            "远程桌面截图 {shot_w}x{shot_h}（远端分辨率 {}x{}，已缩小）。之后操作远程桌面时使用这张截图的坐标。",
            snap.width, snap.height
        )
    };
    if let Some((x, y)) = pointer {
        let (sx, sy) = mcp_view::to_shot(&view, x as u16, y as u16);
        text.push_str(&format!("鼠标在 ({sx}, {sy})。"));
    }
    if !fresh {
        text.push_str("\n（远程桌面没有及时回应刷新请求，这可能不是最新画面。）");
    }
    Ok(Shot { text, png_base64: data })
}

/// The pane's coordinate reference, if it still matches the desktop.
fn current_view(pane: &str, frames: &FrameOut) -> Result<ShotView, String> {
    let view = with_pane(pane, |p| p.view);
    match view {
        Some(v) if v.generation == frames.generation() && (v.remote_w, v.remote_h) == frames.size() => Ok(v),
        Some(_) => Err("远程桌面的分辨率变了，之前的截图坐标已失效。先调用 desktop_screenshot 重新截图，再用新截图的坐标。".into()),
        None => Err("还没有这个窗格的全屏截图。先调用 desktop_screenshot，再使用那张截图的坐标。".into()),
    }
}

fn region_shot(pane: &str, frames: &FrameOut, region: &Value, max_side: u32, fresh: bool) -> Result<Shot, String> {
    let num = |k: &str| region.get(k).and_then(Value::as_f64).ok_or(format!("region 缺少数值 {k}"));
    let (x, y, w, h) = (num("x")?, num("y")?, num("w")?, num("h")?);
    let view = current_view(pane, frames)?;
    let rect = mcp_view::region_to_remote(&view, x, y, w, h).ok_or("region 不在画面范围内")?;
    let snap = frames.snapshot(Some(rect)).ok_or("region 不在画面范围内")?;
    let pointer = with_pane(pane, |p| p.pointer)
        .map(|(px, py)| (u32::from(px), u32::from(py)))
        .filter(|&(px, py)| px >= rect.x && py >= rect.y && px < rect.x + snap.width && py < rect.y + snap.height)
        .map(|(px, py)| (px - rect.x, py - rect.y));
    let (data, out_w, out_h) = encode(&snap.rgba, snap.width, snap.height, max_side, pointer)?;
    let mut text = format!(
        "局部放大图 {out_w}x{out_h}，对应全屏截图中 x={x} y={y} w={w} h={h} 的区域（远端像素 {}x{}）。这张图只用于查看细节，之后操作时仍使用全屏截图的坐标。",
        snap.width, snap.height
    );
    if !fresh {
        text.push_str("\n（远程桌面没有及时回应刷新请求，这可能不是最新画面。）");
    }
    Ok(Shot { text, png_base64: data })
}

/// Sends one action's input to the pane, step by step.
struct Driver<'a> {
    app: &'a AppHandle,
    ctx: &'a crate::AppContext,
    pane: &'a str,
    frames: &'a FrameOut,
}

fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn button_name(button: u8) -> &'static str {
    match button {
        1 => "middle",
        2 => "right",
        _ => "left",
    }
}

impl Driver<'_> {
    /// One step of input, if the agent still holds the pane.
    fn send(&self, events: Vec<InputEvent>) -> Result<(), String> {
        if let Some(e) = crate::mcp::control_error(self.pane) {
            return Err(e);
        }
        if !events.is_empty() {
            self.ctx.desktops.input(self.pane, events);
        }
        Ok(())
    }

    /// Show where the agent's mouse is (and what it does) on the pane.
    fn pointer(&self, (x, y): (u16, u16), click: Option<&str>) {
        with_pane(self.pane, |p| p.pointer = Some((x, y)));
        let _ = self.app.emit("mcp-desktop-pointer", json!({ "instanceId": self.pane, "x": x, "y": y, "click": click }));
    }

    /// `coordinate` / `start_coordinate` in remote pixels; `None` when not given.
    fn point(&self, args: &Value, key: &str) -> Result<Option<(u16, u16)>, String> {
        let Some(v) = args.get(key).filter(|v| !v.is_null()) else {
            return Ok(None);
        };
        let pair = v.as_array().filter(|a| a.len() == 2).and_then(|a| Some((a[0].as_f64()?, a[1].as_f64()?)));
        let (x, y) = pair.ok_or(format!("{key} 应为 [x, y] 两个数字"))?;
        let view = current_view(self.pane, self.frames)?;
        Ok(Some(mcp_view::to_remote(&view, x, y)))
    }

    /// The given point, or where the mouse is now.
    fn point_or_current(&self, args: &Value, key: &str) -> Result<(u16, u16), String> {
        if let Some(p) = self.point(args, key)? {
            return Ok(p);
        }
        let current = with_pane(self.pane, |p| p.pointer);
        let (w, h) = self.frames.size();
        current
            .filter(|&(x, y)| u32::from(x) < w && u32::from(y) < h)
            .ok_or_else(|| format!("缺少 {key}（AI 还没有移动过鼠标，没有当前位置）"))
    }

    fn shot_point(&self, (x, y): (u16, u16)) -> String {
        match with_pane(self.pane, |p| p.view) {
            Some(v) => {
                let (sx, sy) = mcp_view::to_shot(&v, x, y);
                format!("({sx}, {sy})")
            }
            None => format!("(远端 {x}, {y})"),
        }
    }

    fn run(&self, action: &str, args: &Value) -> Result<String, String> {
        let text = args.get("text").and_then(Value::as_str).unwrap_or("");
        let duration = args.get("duration").and_then(Value::as_f64).filter(|d| d.is_finite()).map(|d| d.clamp(0.0, DURATION_MAX));
        match action {
            "mouse_move" => {
                let p = self.point(args, "coordinate")?.ok_or("mouse_move 需要 coordinate")?;
                self.send(vec![InputEvent::Move { x: p.0, y: p.1 }])?;
                self.pointer(p, None);
                Ok(format!("鼠标已移到 {}。", self.shot_point(p)))
            }
            "left_click" | "right_click" | "middle_click" | "double_click" | "triple_click" => {
                let button = match action {
                    "right_click" => 2,
                    "middle_click" => 1,
                    _ => 0,
                };
                let times = match action {
                    "double_click" => 2,
                    "triple_click" => 3,
                    _ => 1,
                };
                let mods = mcp_keys::parse_modifiers(text)?;
                let p = self.point_or_current(args, "coordinate")?;
                self.send(vec![InputEvent::Move { x: p.0, y: p.1 }])?;
                self.pointer(p, None);
                self.send(mcp_keys::press(&mods))?;
                for i in 0..times {
                    if i > 0 {
                        pause(40);
                    }
                    self.send(vec![InputEvent::Button { x: p.0, y: p.1, button, down: true }])?;
                    pause(20);
                    self.send(vec![InputEvent::Button { x: p.0, y: p.1, button, down: false }])?;
                }
                self.send(mcp_keys::release(&mods))?;
                let click = if times > 1 { "double" } else { button_name(button) };
                self.pointer(p, Some(click));
                let what = match action {
                    "right_click" => "右键点击",
                    "middle_click" => "中键点击",
                    "double_click" => "双击",
                    "triple_click" => "三击",
                    _ => "点击",
                };
                let with = if mods.is_empty() { String::new() } else { format!("（按住 {}）", text.trim()) };
                Ok(format!("已{what} {}{with}。", self.shot_point(p)))
            }
            "left_click_drag" => {
                let end = self.point(args, "coordinate")?.ok_or("left_click_drag 需要 coordinate（终点）")?;
                let start = self.point_or_current(args, "start_coordinate")?;
                self.send(vec![InputEvent::Move { x: start.0, y: start.1 }])?;
                self.pointer(start, None);
                pause(30);
                self.send(vec![InputEvent::Button { x: start.0, y: start.1, button: 0, down: true }])?;
                pause(50);
                const STEPS: i32 = 10;
                for i in 1..STEPS {
                    let lerp = |a: u16, b: u16| (i32::from(a) + (i32::from(b) - i32::from(a)) * i / STEPS) as u16;
                    let p = (lerp(start.0, end.0), lerp(start.1, end.1));
                    self.send(vec![InputEvent::Move { x: p.0, y: p.1 }])?;
                    if i % 3 == 0 {
                        self.pointer(p, Some("drag"));
                    }
                    pause(15);
                }
                self.send(vec![InputEvent::Move { x: end.0, y: end.1 }])?;
                pause(50);
                self.send(vec![InputEvent::Button { x: end.0, y: end.1, button: 0, down: false }])?;
                self.pointer(end, None);
                Ok(format!("已从 {} 拖拽到 {}。", self.shot_point(start), self.shot_point(end)))
            }
            "left_mouse_down" => {
                let p = self.point_or_current(args, "coordinate")?;
                self.send(vec![InputEvent::Button { x: p.0, y: p.1, button: 0, down: true }])?;
                self.pointer(p, Some("down"));
                with_pane(self.pane, |s| s.held_since = Some(Instant::now()));
                Ok(format!("已在 {} 按下左键（保持按下，之后请用 left_mouse_up 松开）。", self.shot_point(p)))
            }
            "left_mouse_up" => {
                let p = self.point_or_current(args, "coordinate")?;
                self.send(vec![InputEvent::Button { x: p.0, y: p.1, button: 0, down: false }])?;
                self.pointer(p, None);
                with_pane(self.pane, |s| s.held_since = None);
                Ok(format!("已在 {} 松开左键。", self.shot_point(p)))
            }
            "scroll" => {
                let dir = args.get("scroll_direction").and_then(Value::as_str).unwrap_or("");
                let (dx, dy): (i16, i16) = match dir {
                    "up" => (0, 120),
                    "down" => (0, -120),
                    "left" => (-120, 0),
                    "right" => (120, 0),
                    _ => return Err("scroll 需要 scroll_direction：up / down / left / right".into()),
                };
                let amount = args.get("scroll_amount").and_then(Value::as_u64).unwrap_or(3).clamp(1, 20);
                let mods = mcp_keys::parse_modifiers(text)?;
                let p = self.point_or_current(args, "coordinate")?;
                self.send(vec![InputEvent::Move { x: p.0, y: p.1 }])?;
                self.pointer(p, None);
                self.send(mcp_keys::press(&mods))?;
                for _ in 0..amount {
                    self.send(vec![InputEvent::Wheel { x: p.0, y: p.1, dx, dy }])?;
                    pause(10);
                }
                self.send(mcp_keys::release(&mods))?;
                Ok(format!("已在 {} 向{}滚动 {amount} 档。", self.shot_point(p), match dir {
                    "up" => "上",
                    "down" => "下",
                    "left" => "左",
                    _ => "右",
                }))
            }
            "type" => {
                if text.is_empty() {
                    return Err("type 需要 text".into());
                }
                if text.chars().count() > TYPE_MAX {
                    return Err(format!("text 太长（最多 {TYPE_MAX} 个字符），请分几次输入"));
                }
                let (parts, dropped) = mcp_keys::split_typed_text(text);
                for (i, part) in parts.iter().enumerate() {
                    if i > 0 {
                        pause(20);
                    }
                    self.send(part.events())?;
                }
                let mut out = format!("已输入 {} 个字符。", text.chars().count() - dropped);
                if dropped > 0 {
                    out.push_str(&format!("（忽略了 {dropped} 个控制字符）"));
                }
                Ok(out)
            }
            "key" => {
                let combos = mcp_keys::parse_keys(text)?;
                for (i, combo) in combos.iter().enumerate() {
                    if i > 0 {
                        pause(30);
                    }
                    self.send(mcp_keys::combo_events(combo))?;
                }
                Ok(format!("已按下 {}。", text.trim()))
            }
            "hold_key" => {
                let keys = match mcp_keys::parse_combo(text)? {
                    Combo::Keys(keys) => keys,
                    Combo::CtrlAltDel => return Err("Ctrl+Alt+Del 不能按住，用 key 动作发送".into()),
                };
                let secs = duration.unwrap_or(0.5);
                self.send(mcp_keys::press(&keys))?;
                let until = Instant::now() + Duration::from_secs_f64(secs);
                let mut held = Ok(());
                while Instant::now() < until {
                    pause(50);
                    if let Some(e) = crate::mcp::control_error(self.pane) {
                        held = Err(e);
                        break;
                    }
                }
                // Always lifted within this call (the pane may already be back with the user,
                // whose hand-back released everything).
                self.ctx.desktops.input(self.pane, mcp_keys::release(&keys));
                held?;
                Ok(format!("已按住 {} {secs:.1} 秒后松开。", text.trim()))
            }
            "wait" => {
                let secs = duration.unwrap_or(1.0);
                let until = Instant::now() + Duration::from_secs_f64(secs);
                while Instant::now() < until {
                    pause(50);
                    if let Some(e) = crate::mcp::control_error(self.pane) {
                        return Err(e);
                    }
                }
                Ok(format!("已等待 {secs:.1} 秒。"))
            }
            _ => Err(format!("未知的 action「{action}」")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_describes_actions() {
        assert_eq!(activity("desktop_screenshot", &json!({})), "📷 截图");
        assert_eq!(activity("desktop_action", &json!({"action": "left_click", "coordinate": [10.4, 20]})), "🖱 点击 (10, 20)");
        assert_eq!(activity("desktop_action", &json!({"action": "type", "text": "notepad\n"})), "⌨ 输入 “notepad⏎”");
        assert_eq!(activity("desktop_action", &json!({"action": "key", "text": "ctrl+c"})), "⌨ ctrl+c");
    }

    #[test]
    fn held_button_and_pointer_are_per_pane_and_forgotten() {
        with_pane("t-desk", |p| {
            p.pointer = Some((1, 2));
            p.held_since = Some(Instant::now());
        });
        released("t-desk");
        assert!(with_pane("t-desk", |p| p.held_since.is_none() && p.pointer == Some((1, 2))));
        forget("t-desk");
        assert!(with_pane("t-desk", |p| p.pointer.is_none()));
        forget("t-desk");
    }

    #[test]
    fn tool_schemas_list_every_action() {
        let defs = tool_defs(&json!({"type": "string"}));
        assert_eq!(defs.len(), TOOL_NAMES.len());
        let actions = defs[1]["inputSchema"]["properties"]["action"]["enum"].as_array().unwrap().len();
        assert_eq!(actions, ACTIONS.len());
    }
}
