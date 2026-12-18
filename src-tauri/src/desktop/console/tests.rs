use super::*;

const CHANNEL: u32 = 7;

fn view(projection: &Projection) -> View {
    View { projection: projection.clone(), id: Uuid::new_v4() }
}

/// A host that opened the channel. Returns it with its start message.
fn host(projection: &Projection) -> (View, Wire) {
    let mut view = view(projection);
    let start = view.start(CHANNEL).unwrap();
    let wire = Wire::decode(std::str::from_utf8(&encode(start)).unwrap().trim_end()).unwrap();
    (view, wire)
}

fn encode(messages: Vec<DvcMessage>) -> Vec<u8> {
    let [message] = <[DvcMessage; 1]>::try_from(messages).ok().expect("one message");
    ironrdp_core::encode_vec(message.as_ref()).unwrap()
}

fn send(view: &mut View, wire: &Wire) {
    view.process(CHANNEL, &wire.encode()).unwrap();
}

fn output(view: &mut View, bytes: &[u8]) {
    send(view, &Wire::Output { d: BASE64.encode(bytes) });
}

fn drain(rx: &mut mpsc::Receiver<Event>) -> Vec<u8> {
    let mut out = Vec::new();
    while let Ok(event) = rx.try_recv() {
        if let Event::Output(data) = event {
            out.extend(data);
        }
    }
    out
}

/// What the RDP loop would send, decoded.
fn sent(p: &Projection, outbox: &mut mpsc::UnboundedReceiver<Pending>) -> Vec<Option<(u32, Wire)>> {
    std::iter::from_fn(|| outbox.try_recv().ok()).map(|m| p.resolve(m)).collect()
}

/// Hosts left over from earlier builds must not join: bump the name on both sides.
#[test]
fn the_host_script_opens_the_registered_channel() {
    let script = include_str!("../../../resources/rdp/nexterm-rdp-console.ps1");
    assert!(script.contains(NAME), "the host script must open {NAME}");
    let version = NAME.rsplit("::").next().unwrap();
    assert!(script.contains(&format!("Nexterm.RdpConPty.Host.{version}'")));
}

#[test]
fn runtime_is_per_host_and_never_treated_as_terminal_output() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut first, _) = host(&p);
    // Display text only: nothing long or with control characters.
    send(&mut first, &Wire::Runtime { pty: "x".repeat(65) });
    send(&mut first, &Wire::Runtime { pty: "bundled\u{1b}[2J".into() });
    assert_eq!(p.pty(), None);
    first.process(CHANNEL, b"{\"t\":\"pty\",\"pty\":\"bundled 1.25.1\"}\n").unwrap();
    assert_eq!(p.pty().as_deref(), Some("bundled 1.25.1"));
    assert!(!p.ready());
    let mut rx = p.subscribe(first.id).unwrap();
    output(&mut first, b"PS> ");
    assert_eq!(drain(&mut rx), b"PS> ");
    p.stop();
    assert_eq!(p.pty(), None);
    p.share().unwrap();
    let (mut next, _) = host(&p);
    send(&mut first, &Wire::Runtime { pty: "system (load)".into() });
    assert_eq!(p.pty(), None);
    next.process(CHANNEL, b"{\"t\":\"pty\",\"pty\":\"system (create)\"}\n").unwrap();
    assert_eq!(p.pty().as_deref(), Some("system (create)"));
    next.close(CHANNEL);
    assert_eq!(p.pty(), None);
}

#[test]
fn only_an_armed_console_accepts_one_host() {
    let p = Projection::default();
    assert!(view(&p).start(CHANNEL).is_err(), "not armed");
    p.share().unwrap();
    assert_eq!(p.phase(), "waiting");
    let (mut first, _) = host(&p);
    assert_eq!(p.phase(), "starting");
    assert!(view(&p).start(CHANNEL).is_err(), "busy");
    output(&mut first, b"PS> ");
    assert_eq!(p.phase(), "ready");
    assert!(p.ready());
    assert_eq!(p.instance().unwrap(), first.id);
    assert!(p.share().is_err());
}

#[test]
fn start_carries_the_terminal_size_and_the_shell_integration() {
    let p = Projection::default();
    p.share().unwrap();
    let (_, start) = host(&p);
    let Wire::Start { c, r, d } = start else { panic!("start") };
    assert_eq!((c, r), (120, 30), "default before a tab exists");
    let utf16: Vec<u16> = BASE64.decode(d).unwrap().chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
    assert_eq!(String::from_utf16(&utf16).unwrap(), include_str!("../../../crates/nexterm-core/shell-integration/powershell.ps1"));

    // A tab's size is clamped and kept for the next host.
    let id = p.instance().unwrap();
    p.resize(id, 1, 0);
    p.stop();
    p.share().unwrap();
    assert!(matches!(host(&p).1, Wire::Start { c: 10, r: 2, .. }));
}

#[test]
fn exit_reaches_the_tab_once_and_stop_clears_everything() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut view, _) = host(&p);
    let mut rx = p.subscribe(view.id).unwrap();
    output(&mut view, b"hi");
    send(&mut view, &Wire::Exit { c: 7 });
    send(&mut view, &Wire::Error { m: "late".into() });
    assert!(matches!(rx.try_recv(), Ok(Event::Output(data)) if data == b"hi"));
    assert!(matches!(rx.try_recv(), Ok(Event::Exit(7))));
    assert!(rx.try_recv().is_err(), "only the first end counts");
    assert_eq!(p.phase(), "off");
    assert!(!p.ready());
    assert!(p.subscribe(view.id).is_err());
    p.stop();
    assert!(matches!(rx.try_recv(), Err(mpsc::error::TryRecvError::Disconnected)));
    assert!(!p.attached());
}

#[test]
fn a_closed_channel_ends_the_tab_but_allows_a_new_mount() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut view, _) = host(&p);
    output(&mut view, b"hello");
    let mut rx = p.subscribe(view.id).unwrap();
    assert!(p.attached());
    assert!(p.subscribe(view.id).is_err(), "one tab at a time");
    view.close(CHANNEL);
    assert_eq!(drain(&mut rx), b"hello");
    assert!(!p.attached());
    assert_eq!(p.phase(), "off");
    assert!(!p.awaiting_host());
    p.share().unwrap();
}

#[test]
fn failures_stay_visible_until_a_retry_or_stop() {
    let p = Projection::default();
    p.share().unwrap();
    // Closed before PowerShell printed anything.
    host(&p).0.close(CHANNEL);
    assert_eq!(p.phase(), "error");
    p.share().unwrap();
    assert_eq!(p.phase(), "waiting");
    let (mut second, _) = host(&p);
    output(&mut second, b"ok");
    send(&mut second, &Wire::Error { m: "closed\x07".into() });
    assert_eq!(p.phase(), "error");
    second.close(CHANNEL);
    assert_eq!(p.phase(), "error");
    p.stop();
    assert_eq!(p.phase(), "off");
}

#[test]
fn a_stalled_host_is_dropped_and_told_to_stop() {
    let p = Projection::default();
    let mut outbox = p.new_outbox();
    p.share().unwrap();
    let (old, _) = host(&p);
    lock(&p.state).peer.as_mut().unwrap().seen = Instant::now() - FRESH - Duration::from_secs(1);
    // Input still goes out while the heartbeat is late.
    assert!(p.queue_input(old.id, b"a"));
    p.expire();
    assert_eq!(p.phase(), "error");
    assert!(!p.queue_input(old.id, b"stale"));
    assert_eq!(sent(&p, &mut outbox), [None, Some((CHANNEL, Wire::Stop))]);
    p.share().unwrap();
    assert_eq!(p.phase(), "waiting");
}

#[test]
fn malformed_messages_are_ignored() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut view, _) = host(&p);
    for line in [&b"not json\n"[..], b"{\"t\":\"d\",\"d\":\"AAAA\"}\n", b"{\"t\":\"o\",\"d\":\"%%%\"}\n", b""] {
        view.process(CHANNEL, line).unwrap();
    }
    assert_eq!(p.phase(), "starting");
}

#[test]
fn output_is_kept_for_the_next_tab() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut view, _) = host(&p);
    output(&mut view, b"before ");
    let mut first = p.subscribe(view.id).unwrap();
    output(&mut view, b"one ");
    // The tab closes but PowerShell keeps running.
    p.detach(view.id);
    assert!(!p.attached());
    assert!(p.ready());
    output(&mut view, b"two ");
    let mut second = p.subscribe(view.id).unwrap();
    output(&mut view, b"three");
    assert_eq!(drain(&mut first), b"before one ");
    assert_eq!(drain(&mut second), b"two three");
}

#[test]
fn a_launch_that_never_connects_asks_for_a_manual_start() {
    let p = Projection::default();
    p.share().unwrap();
    // The server accepted the drive.
    {
        let mut s = lock(&p.state);
        s.drive = drive::Status::Mounted;
        s.launch_pending = true;
    }
    assert!(p.take_launch());
    assert!(!p.take_launch());
    assert_eq!(p.phase(), "waiting");
    assert!(lock(&p.state).launched.is_none(), "typing must not use the host's startup timeout");
    p.launch_finished();
    assert!(lock(&p.state).launched.is_some());
    lock(&p.state).launched = Some(Instant::now() - LAUNCH_TIMEOUT - Duration::from_secs(1));
    assert_eq!(p.phase(), "manual");
    // Mounting again types the command again on the same drive.
    p.share().unwrap();
    assert_eq!(p.phase(), "waiting");
    assert_eq!(p.drive_phase(), "mounted");
    assert!(p.take_launch());
    // A host started by hand ends the launch and unmounts the drive.
    let (mut view, _) = host(&p);
    assert!(!p.awaiting_host());
    assert_eq!(p.drive_phase(), "off");
    p.launch_finished();
    assert!(lock(&p.state).launched.is_none(), "a late launch completion cannot revive an old timer");
    output(&mut view, b"PS> ");
    assert_eq!(p.phase(), "ready");
}

#[test]
fn restarting_during_typing_discards_the_old_input_and_timeout() {
    let p = Projection::default();
    p.share().unwrap();
    {
        let mut s = lock(&p.state);
        s.drive = drive::Status::Mounted;
        s.launch_pending = true;
    }
    assert!(p.take_launch());
    assert!(p.awaiting_host());
    p.stop();
    p.share().unwrap();
    assert!(!p.awaiting_host(), "the next drive has not been accepted");
    p.launch_finished();
    assert!(lock(&p.state).launched.is_none());
    {
        let mut s = lock(&p.state);
        s.drive = drive::Status::Mounted;
        s.launch_pending = true;
    }
    assert!(!p.awaiting_host(), "only a fresh Win+R may start the next launch");
    p.launch_finished();
    assert!(lock(&p.state).launched.is_none());
    assert!(p.take_launch());
    assert!(p.awaiting_host());
}

#[test]
fn input_is_chunked_and_only_reaches_its_own_host() {
    let p = Projection::default();
    let mut outbox = p.new_outbox();
    p.share().unwrap();
    let (old, _) = host(&p);
    let text = "A中文🦀".repeat(900);
    assert!(p.queue_input(old.id, text.as_bytes()));
    let mut received = Vec::new();
    for message in sent(&p, &mut outbox) {
        let Some((CHANNEL, wire @ Wire::Data { .. })) = message else { panic!("input") };
        assert!(wire.encode().len() < 1600);
        let Wire::Data { d } = wire else { unreachable!() };
        received.extend(BASE64.decode(d).unwrap());
    }
    assert_eq!(received, text.as_bytes());

    // Queued for the old host, then a new one gets the same channel number.
    p.queue_input(old.id, b"a");
    p.stop();
    p.share().unwrap();
    let (new, _) = host(&p);
    assert!(!p.queue_input(old.id, b"b"));
    p.queue_input(new.id, b"c");
    let c = Wire::Data { d: BASE64.encode(b"c") };
    assert_eq!(sent(&p, &mut outbox), [None, None, Some((CHANNEL, c))], "old key, old stop, new key");

    // Nothing carries over to a new login.
    p.queue_input(new.id, b"d");
    assert!(p.new_outbox().try_recv().is_err());
    drop(outbox);
    assert!(!p.queue_input(new.id, b"e"), "the old login's queue is gone");
}

#[test]
fn stop_reaches_the_dropped_host() {
    let p = Projection::default();
    let mut outbox = p.new_outbox();
    p.share().unwrap();
    host(&p);
    p.stop();
    assert_eq!(sent(&p, &mut outbox), [Some((CHANNEL, Wire::Stop))]);
    p.stop();
    assert!(outbox.try_recv().is_err());
}

#[test]
fn host_messages_split_or_batched_across_writes_are_reassembled() {
    let p = Projection::default();
    p.share().unwrap();
    let (mut view, _) = host(&p);
    let mut rx = p.subscribe(view.id).unwrap();
    let message = b"{\"t\":\"o\",\"d\":\"aGVsbG8=\"}\n";
    view.process(CHANNEL, &message[..7]).unwrap();
    view.process(CHANNEL, &message[7..20]).unwrap();
    assert!(rx.try_recv().is_err(), "nothing until the newline");
    view.process(CHANNEL, &message[20..]).unwrap();
    assert_eq!(drain(&mut rx), b"hello");

    view.process(CHANNEL, b"{\"t\":\"o\",\"d\":\"YQ==\"}\r\ninvalid\n{\"t\":\"o\",\"d\":\"Yg==\"}\n{\"t\":\"o\"").unwrap();
    assert_eq!(drain(&mut rx), b"ab");
    view.process(CHANNEL, b",\"d\":\"Yw==\"}\n").unwrap();
    assert_eq!(drain(&mut rx), b"c");
}

#[tokio::test]
async fn terminal_writes_reach_ironrdp_in_exact_order_under_output_and_resizes() {
    use crate::desktop::RdpTerminalLink;
    use crate::manager::ConnectionManager;
    use crate::models::{ProtocolType, SessionConfig};
    use ironrdp_dvc::pdu::{DrdynvcClientPdu, DrdynvcDataPdu};

    struct Sink;
    impl TerminalSink for Sink {
        fn emit_output(&self, _: &str, _: &[u8]) {}
        fn emit_state(&self, _: &str, _: &str, _: Option<String>) {}
    }
    let p = Projection::default();
    let mut outbox = p.new_outbox();
    p.share().unwrap();
    let (mut v, _) = host(&p);
    output(&mut v, b"PS> ");
    let (_login, closed) = tokio::sync::watch::channel(());
    let link = RdpTerminalLink { pane: "desktop".into(), connection: Uuid::new_v4(), console: v.id };
    let cfg = SessionConfig { id: link.session_id(), protocol: ProtocolType::Powershell, ..Default::default() };
    let parent = RdpParent { link, closed, projection: p.clone() };
    let manager = ConnectionManager::new();
    let pane = Uuid::new_v4().to_string();
    manager.connect_with_parent(pane.clone(), cfg, 90, 24, Arc::new(Sink), None, Some(parent)).unwrap();
    let expected = b"abcdefghijklmnopqrstuvwxyz".repeat(100);
    for (i, &key) in expected.iter().enumerate() {
        if i % 70 == 0 {
            manager.resize(&pane, 80 + (i % 3) as u16, 24).unwrap();
        }
        manager.write(&pane, &[key]).unwrap();
        output(&mut v, b"screen update");
    }
    // Also detects extra keys at the end of the burst.
    manager.write(&pane, b"!").unwrap();
    let mut actual = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while actual.last() != Some(&b'!') {
            let (channel, wire) = p.resolve(outbox.recv().await.unwrap()).unwrap();
            let messages = ironrdp_dvc::encode_dvc_messages(
                channel,
                vec![Box::new(RawMessage(wire.encode()))],
                ChannelFlags::empty(),
            )
            .unwrap();
            assert_eq!(messages.len(), 1);
            let packet = messages[0].encode_unframed_pdu().unwrap();
            let DrdynvcClientPdu::Data(data) = ironrdp_core::decode(&packet).unwrap() else { panic!("expected data") };
            assert_eq!(data.channel_id(), CHANNEL);
            let DrdynvcDataPdu::Data(chunk) = data else { panic!("unexpected split") };
            let line = std::str::from_utf8(chunk.data()).unwrap().strip_suffix('\n').unwrap();
            match Wire::decode(line).unwrap() {
                Wire::Data { d } => actual.extend(BASE64.decode(d).unwrap()),
                Wire::Resize { .. } => {}
                other => panic!("unexpected {other:?}"),
            }
        }
    })
    .await
    .expect("input did not drain");
    manager.disconnect(&pane);
    assert_eq!(actual.pop(), Some(b'!'));
    assert_eq!(actual, expected);
}
