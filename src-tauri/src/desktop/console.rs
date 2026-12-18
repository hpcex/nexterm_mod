//! Remote PowerShell over an RDP dynamic virtual channel.
//!
//! The user mounts a temporary read-only drive from the RDP toolbar
//! ([`drive`]). The RDP loop then types a command into the remote Run dialog
//! while it hides the desktop ([`launch`]); the command runs
//! `nexterm-rdp-console.ps1` from the drive in a hidden console. That script
//! starts PowerShell in a ConPTY and opens this channel. Input, output,
//! resizes and the exit code travel as [`messages::Wire`] lines, independent
//! of desktop focus. A terminal tab joins with [`attach`].
use super::{lock, RdpParent};
use crate::manager::{AsyncChannels, RuntimeControl, TerminalSink};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ironrdp_core::{impl_as_any, Encode, EncodeResult, WriteCursor};
use ironrdp_dvc::{DrdynvcClient, DvcClientProcessor, DvcEncode, DvcMessage, DvcProcessor};
use ironrdp_pdu::PduResult;
use ironrdp_session::{ActiveStage, ActiveStageOutput};
use ironrdp_svc::{ChannelFlags, SvcProcessorMessages};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};
use uuid::Uuid;

mod drive;
mod launch;
mod messages;

pub(crate) use launch::command as launch_command;
pub(super) use launch::Launch;
use messages::Wire;

/// A v3 host can only use the system ConPTY. Never attach it to a v4 console.
const NAME: &str = "Nexterm::RdpConPty::4";
/// The host pings every 3 seconds.
const FRESH: Duration = Duration::from_secs(12);
/// After typing the command, how long to wait before asking for a manual start.
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(20);
/// Input bytes per message: stays below one 1600-byte channel chunk after base64.
const INPUT_CHUNK: usize = 1024;
/// A host message still waiting for its newline.
const INBOX_LIMIT: usize = 2 * 1024 * 1024;
/// Output kept while no terminal tab is attached.
const BUFFER_LIMIT: usize = 128 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum End {
    Exited,
    Failed,
}

#[derive(Debug)]
enum Event {
    Output(Vec<u8>),
    Exit(i32),
    Error(String),
}

/// The host on the other end of the channel.
struct Peer {
    /// New for every channel the host opens, so a later host never gets
    /// input or a stop that was meant for an earlier one.
    id: Uuid,
    seen: Instant,
    /// PowerShell has printed something.
    ready: bool,
    /// The host's ConPTY report, for display only.
    pty: Option<String>,
    end: Option<End>,
    /// The attached terminal tab.
    output: Option<mpsc::Sender<Event>>,
    /// Output while no tab is attached.
    buffered: Vec<u8>,
    /// Bytes of a host message still waiting for its newline.
    inbox: Vec<u8>,
}

impl Peer {
    fn new(id: Uuid) -> Self {
        Self {
            id,
            seen: Instant::now(),
            ready: false,
            pty: None,
            end: None,
            output: None,
            buffered: Vec::new(),
            inbox: Vec::new(),
        }
    }

    fn live(&self) -> bool {
        self.end.is_none() && self.seen.elapsed() <= FRESH
    }

    /// Late heartbeats do not stop input; only an exit or error does.
    fn accepts(&self, id: Uuid) -> bool {
        self.id == id && self.end.is_none()
    }

    fn emit(&mut self, event: Event) {
        if let Some(tx) = &self.output {
            if let Err(mpsc::error::TrySendError::Closed(_)) = tx.try_send(event) {
                self.output = None;
            }
        }
    }

    fn handle(&mut self, message: Wire) {
        match message {
            Wire::Runtime { pty }
                if self.pty.is_none()
                    && self.end.is_none()
                    && pty.len() <= 64
                    && pty.bytes().all(|b| b.is_ascii_graphic() || b == b' ') =>
            {
                self.pty = Some(pty);
            }
            Wire::Output { d } => {
                let Ok(data) = BASE64.decode(d) else { return };
                self.ready = true;
                if self.output.is_some() {
                    self.emit(Event::Output(data));
                } else {
                    let excess = (self.buffered.len() + data.len()).saturating_sub(BUFFER_LIMIT);
                    self.buffered.drain(..excess.min(self.buffered.len()));
                    self.buffered.extend_from_slice(&data);
                }
            }
            Wire::Exit { c } => self.finish(End::Exited, Event::Exit(c)),
            Wire::Error { m } => {
                let m = m.chars().filter(|c| !c.is_control() || matches!(c, '\r' | '\n' | '\t')).take(1000).collect();
                self.finish(End::Failed, Event::Error(m));
            }
            // Only a sign of life.
            _ => {}
        }
    }

    /// Only the first exit or error counts.
    fn finish(&mut self, end: End, event: Event) {
        if self.end.is_none() {
            self.emit(event);
            self.end = Some(end);
        }
    }

    /// The channel went away without an exit or error message.
    fn close_tab(self) {
        if let (None, Some(tx)) = (self.end, self.output) {
            let _ = tx.try_send(Event::Exit(-1));
        }
    }
}

struct State {
    /// The user asked for a console and has not stopped it.
    armed: bool,
    /// Keeps a failed start visible after the host closed the channel.
    failed: bool,
    peer: Option<Peer>,
    /// The peer's channel id. ironrdp does not index channels created by a
    /// factory by type (`get_dvc::<View>()` finds nothing), so outgoing
    /// messages use this id.
    channel: Option<u32>,
    drive: drive::Status,
    /// The drive was accepted: the RDP loop should type the command.
    launch_pending: bool,
    /// When the command was typed.
    launched: Option<Instant>,
    /// The attached terminal's size. The ConPTY must start at xterm's width,
    /// or PSReadLine redraws wrap and look like duplicated prompts.
    size: (u16, u16),
}

impl Default for State {
    fn default() -> Self {
        Self {
            armed: false,
            failed: false,
            peer: None,
            channel: None,
            drive: drive::Status::Off,
            launch_pending: false,
            launched: None,
            size: (120, 30),
        }
    }
}

impl State {
    /// A stop and a new mount may be coalesced into a single notification.
    /// Discard the previous launch until the new drive is ready and its launch taken.
    fn awaiting_host(&self) -> bool {
        self.armed && self.peer.is_none() && matches!(self.drive, drive::Status::Mounted) && !self.launch_pending
    }

    fn end_drive(&mut self, status: drive::Status) {
        self.drive = status;
        self.launched = None;
    }

    /// Forgets the console request. Returns the host and its channel.
    fn disarm(&mut self) -> (Option<Peer>, Option<u32>) {
        self.armed = false;
        self.launch_pending = false;
        self.end_drive(drive::Status::Off);
        (self.peer.take(), self.channel.take())
    }
}

/// A message for the RDP loop, which owns the connection ([`Projection::flush`]).
pub(super) struct Pending(Queued);

enum Queued {
    /// For this host only: dropped if the host changed in the meantime.
    Message(Uuid, Wire),
    /// Stops a host that has already been dropped.
    Stop(u32),
}

/// Console state shared by the RDP loop, the channel and the terminal tab.
#[derive(Clone, Default)]
pub(crate) struct Projection {
    state: Arc<Mutex<State>>,
    /// Wakes the RDP loop when the drive or the launch changed.
    changed: Arc<Notify>,
    /// Replaced on every login: input never carries over to a new one.
    outbox: Arc<Mutex<Option<mpsc::UnboundedSender<Pending>>>>,
}

struct RawMessage(Vec<u8>);

impl DvcEncode for RawMessage {}

impl Encode for RawMessage {
    fn name(&self) -> &'static str {
        NAME
    }

    fn size(&self) -> usize {
        self.0.len()
    }

    fn encode(&self, dst: &mut WriteCursor<'_>) -> EncodeResult<()> {
        ironrdp_core::ensure_size!(in: dst, size: self.0.len());
        dst.write_slice(&self.0);
        Ok(())
    }
}

/// The channel end of one host.
struct View {
    projection: Projection,
    id: Uuid,
}

impl_as_any!(View);
impl DvcClientProcessor for View {}

impl Projection {
    pub(super) fn register(&self, client: DrdynvcClient) -> DrdynvcClient {
        let projection = self.clone();
        client.with_dynamic_channel_factory(NAME, move || View { projection: projection.clone(), id: Uuid::new_v4() })
    }

    /// Mounts the startup drive. The RDP loop announces it and types the command.
    pub fn share(&self) -> Result<(), String> {
        let mut s = lock(&self.state);
        if s.peer.as_ref().is_some_and(Peer::live) {
            return Err("本次 RDP 已有控制台".into());
        }
        match s.drive {
            // The host never connected, so the typed keys may have been lost.
            // Type them again: the server rejects announcing the device twice.
            drive::Status::Mounted if !s.launch_pending => s.launch_pending = true,
            drive::Status::Mounting(_) | drive::Status::Mounted => return Err("本次 RDP 已有控制台或正在共享脚本".into()),
            _ => {
                s.armed = true;
                s.failed = false;
                s.drive = drive::Status::Mounting(Instant::now());
            }
        }
        s.peer = None;
        s.launched = None;
        drop(s);
        self.changed.notify_one();
        Ok(())
    }

    /// Ends the console. The host is told to stop; the tab closes at once.
    pub fn stop(&self) {
        let mut s = lock(&self.state);
        let (peer, channel) = s.disarm();
        s.failed = false;
        if let Some(peer) = peer {
            if let Some(channel) = channel {
                self.send(Queued::Stop(channel));
            }
            peer.close_tab();
        }
        drop(s);
        self.changed.notify_one();
    }

    /// Every few seconds: drops a host that stopped pinging and a drive the
    /// server never answered.
    pub(super) fn expire(&self) {
        let mut s = lock(&self.state);
        if s.peer.as_ref().is_some_and(|p| p.seen.elapsed() > FRESH) {
            let (peer, channel) = s.disarm();
            s.failed = peer.is_some_and(|p| p.end != Some(End::Exited));
            if let Some(channel) = channel {
                self.send(Queued::Stop(channel));
            }
        } else if s.drive.timed_out() {
            s.end_drive(drive::Status::Unavailable);
        } else {
            return;
        }
        drop(s);
        self.changed.notify_one();
    }

    fn host_closed(&self, id: Uuid) {
        let mut s = lock(&self.state);
        if !s.peer.as_ref().is_some_and(|p| p.id == id) {
            return;
        }
        if let (Some(peer), _) = s.disarm() {
            s.failed = peer.end == Some(End::Failed) || (!peer.ready && peer.end.is_none());
            peer.close_tab();
        }
        drop(s);
        self.changed.notify_one();
    }

    pub(super) async fn changed(&self) {
        self.changed.notified().await;
    }

    /// The drive was accepted and the command should be typed now.
    pub(super) fn take_launch(&self) -> bool {
        let mut s = lock(&self.state);
        if !s.launch_pending || s.peer.is_some() {
            return false;
        }
        s.launch_pending = false;
        true
    }

    /// Enter was written. Start the timeout even while the desktop is still held.
    pub(super) fn launch_finished(&self) {
        let mut s = lock(&self.state);
        if s.awaiting_host() {
            s.launched = Some(Instant::now());
        }
    }

    /// Typed keys still have a purpose: once a host connects (perhaps started
    /// by hand), the rest would land in its window.
    pub(super) fn awaiting_host(&self) -> bool {
        lock(&self.state).awaiting_host()
    }

    pub fn instance(&self) -> Result<Uuid, String> {
        lock(&self.state)
            .peer
            .as_ref()
            .filter(|p| p.live())
            .map(|p| p.id)
            .ok_or_else(|| "请先在 RDP 工具栏点击「启动终端通道」".into())
    }

    pub(crate) fn attached(&self) -> bool {
        lock(&self.state).peer.as_ref().is_some_and(|p| p.output.is_some())
    }

    pub fn ready(&self) -> bool {
        lock(&self.state).peer.as_ref().is_some_and(|p| p.ready && p.live())
    }

    pub(crate) fn pty(&self) -> Option<String> {
        lock(&self.state).peer.as_ref().filter(|p| p.live()).and_then(|p| p.pty.clone())
    }

    pub fn phase(&self) -> &'static str {
        let s = lock(&self.state);
        match &s.peer {
            Some(p) => match p.end {
                Some(End::Failed) => "error",
                Some(End::Exited) => "off",
                None if p.ready => "ready",
                None => "starting",
            },
            None if s.failed => "error",
            None if !s.armed => "off",
            // The keys probably did not arrive (locked screen, a dialog, UAC).
            // The drive stays mounted for a manual start.
            None if s.launched.is_some_and(|at| at.elapsed() > LAUNCH_TIMEOUT) => "manual",
            None => "waiting",
        }
    }

    /// Never carry input or a stop over to a new RDP login.
    pub(super) fn new_outbox(&self) -> mpsc::UnboundedReceiver<Pending> {
        let (tx, rx) = mpsc::unbounded_channel();
        *lock(&self.outbox) = Some(tx);
        rx
    }

    fn send(&self, message: Queued) -> bool {
        lock(&self.outbox).as_ref().is_some_and(|tx| tx.send(Pending(message)).is_ok())
    }

    fn queue_input(&self, id: Uuid, data: &[u8]) -> bool {
        let s = lock(&self.state);
        if !s.peer.as_ref().is_some_and(|p| p.accepts(id)) {
            return false;
        }
        data.chunks(INPUT_CHUNK)
            .all(|chunk| self.send(Queued::Message(id, Wire::Data { d: BASE64.encode(chunk) })))
    }

    /// Also remembered for the next host's start.
    fn resize(&self, id: Uuid, cols: u16, rows: u16) {
        let (c, r) = (cols.max(10), rows.max(2));
        lock(&self.state).size = (c, r);
        self.send(Queued::Message(id, Wire::Resize { c, r }));
    }

    /// Checked again when the RDP loop sends: a new host may have been given
    /// the same channel number, but never the same id.
    fn resolve(&self, Pending(message): Pending) -> Option<(u32, Wire)> {
        let s = lock(&self.state);
        match message {
            Queued::Message(id, wire) => {
                s.peer.as_ref().filter(|p| p.accepts(id))?;
                Some((s.channel?, wire))
            }
            Queued::Stop(channel) => (s.channel != Some(channel)).then_some((channel, Wire::Stop)),
        }
    }

    /// Encodes a queued message for the RDP loop to write.
    pub(super) fn flush(&self, stage: &mut ActiveStage, message: Pending) -> Vec<ActiveStageOutput> {
        let Some((channel, wire)) = self.resolve(message) else { return Vec::new() };
        let message: DvcMessage = Box::new(RawMessage(wire.encode()));
        let frame = ironrdp_dvc::encode_dvc_messages(channel, vec![message], ChannelFlags::empty())
            .map_err(|e| e.to_string())
            .and_then(|m| {
                stage
                    .process_svc_processor_messages::<DrdynvcClient>(SvcProcessorMessages::new(m))
                    .map_err(|e| e.to_string())
            });
        match frame {
            Ok(frame) => vec![ActiveStageOutput::ResponseFrame(frame)],
            Err(err) => {
                eprintln!("[rdp] console message: {err}");
                Vec::new()
            }
        }
    }

    fn subscribe(&self, id: Uuid) -> Result<mpsc::Receiver<Event>, String> {
        let mut s = lock(&self.state);
        let Some(peer) = s.peer.as_mut().filter(|p| p.id == id && p.live()) else {
            return Err("远端 PowerShell 尚未连接".into());
        };
        if peer.output.is_some() {
            return Err("此 RDP 已有关联的 PowerShell 标签页".into());
        }
        let (tx, rx) = mpsc::channel(4096);
        if !peer.buffered.is_empty() {
            let _ = tx.try_send(Event::Output(std::mem::take(&mut peer.buffered)));
        }
        peer.output = Some(tx);
        Ok(rx)
    }

    /// The tab closed. PowerShell keeps running and its output is buffered
    /// for the next tab.
    fn detach(&self, id: Uuid) {
        if let Some(peer) = lock(&self.state).peer.as_mut().filter(|p| p.id == id) {
            peer.output = None;
        }
    }
}

impl DvcProcessor for View {
    fn channel_name(&self) -> &str {
        NAME
    }

    /// The host opened the channel: start PowerShell at the terminal's size.
    fn start(&mut self, channel_id: u32) -> PduResult<Vec<DvcMessage>> {
        let mut s = lock(&self.projection.state);
        if !s.armed || s.peer.is_some() {
            return Err(ironrdp_pdu::pdu_other_err!("console not armed or busy"));
        }
        s.peer = Some(Peer::new(self.id));
        s.channel = Some(channel_id);
        s.launch_pending = false;
        // The host has staged the runtime (or selected the system one).
        s.end_drive(drive::Status::Off);
        let (c, r) = s.size;
        drop(s);
        self.projection.changed.notify_one();
        Ok(vec![Box::new(RawMessage(start(c, r).encode()))])
    }

    /// Host messages are newline-terminated and may span several writes.
    fn process(&mut self, _: u32, bytes: &[u8]) -> PduResult<Vec<DvcMessage>> {
        let mut s = lock(&self.projection.state);
        let Some(peer) = s.peer.as_mut().filter(|p| p.id == self.id) else {
            return Ok(vec![]);
        };
        if peer.inbox.len() + bytes.len() > INBOX_LIMIT {
            peer.finish(End::Failed, Event::Error("远端宿主消息过长".into()));
            return Ok(vec![]);
        }
        peer.inbox.extend_from_slice(bytes);
        let complete = peer.inbox.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        let lines: Vec<u8> = peer.inbox.drain(..complete).collect();
        for line in lines.split(|&b| b == b'\n') {
            let text = String::from_utf8_lossy(line);
            if let Some(message) = Wire::decode(text.trim_end_matches('\r')) {
                peer.seen = Instant::now();
                peer.handle(message);
            }
        }
        Ok(vec![])
    }

    fn close(&mut self, _: u32) {
        self.projection.host_closed(self.id);
    }
}

fn start(c: u16, r: u16) -> Wire {
    Wire::Start { c, r, d: crate::shell_integration::powershell_encoded() }
}

/// The terminal tab of an RDP pane: host output in, input and resizes out.
/// Ends with the RDP login, the host or the tab.
pub(crate) fn attach(
    parent: RdpParent,
    pane: String,
    sink: Arc<dyn TerminalSink>,
    cols: u16,
    rows: u16,
) -> Result<RuntimeControl, String> {
    let RdpParent { link, mut closed, projection } = parent;
    let console = link.console;
    let mut events = projection.subscribe(console)?;
    let (write_tx, mut input) = mpsc::unbounded_channel::<Vec<u8>>();
    let (resize_tx, mut resizes) = mpsc::unbounded_channel::<(u16, u16)>();
    let (close_tx, mut close) = mpsc::unbounded_channel();
    tauri::async_runtime::spawn(async move {
        sink.emit_state(&pane, "connected", None);
        // The host may have started at another size before this tab existed.
        projection.resize(console, cols, rows);
        let (status, message) = loop {
            tokio::select! {
                biased;
                _ = closed.changed() => break ("disconnected", None),
                _ = close.recv() => break ("disconnected", None),
                // Ahead of output: a command printing nonstop must not starve the keyboard.
                data = input.recv() => {
                    let Some(mut data) = data else { break ("disconnected", None) };
                    // Coalesce keys that already arrived; never wait for more.
                    while data.len() < INPUT_CHUNK {
                        let Ok(next) = input.try_recv() else { break };
                        data.extend_from_slice(&next);
                    }
                    projection.queue_input(console, &data);
                }
                Some((cols, rows)) = resizes.recv() => projection.resize(console, cols, rows),
                event = events.recv() => match event {
                    Some(Event::Output(bytes)) => sink.emit_output(&pane, &bytes),
                    Some(Event::Exit(code)) => {
                        let note = if code >= 0 {
                            format!("\r\n[PowerShell exited with code {code}]\r\n")
                        } else {
                            "\r\n[PowerShell exited]\r\n".into()
                        };
                        sink.emit_output(&pane, note.as_bytes());
                        break ("disconnected", Some(format!("远端 PowerShell 已退出（{code}）")));
                    }
                    Some(Event::Error(message)) => {
                        sink.emit_output(&pane, format!("\r\n[远端宿主错误] {message}\r\n").as_bytes());
                        break ("error", Some(message));
                    }
                    None => break ("disconnected", None),
                },
            }
        };
        projection.detach(console);
        sink.emit_state(&pane, status, message);
    });
    Ok(RuntimeControl::Async(AsyncChannels { write_tx, resize_tx, close_tx, exec_tx: None, tunnel_tx: None }))
}

#[cfg(test)]
mod tests;
