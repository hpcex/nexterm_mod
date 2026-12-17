//! Serial and local-shell panes whose session goes through a remote node (`session.node`): the
//! port or the pseudo terminal is on the node's machine, opened with `NodeManager::open`. Output
//! goes through the same sink (ZMODEM, X/YMODEM, logs, local echo of serial ports) as on this
//! computer; only the byte stream differs.

use std::sync::Arc;
use std::time::Duration;

use nexterm_core::node::proto::{Ctrl, OpenRequest};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::manager::{AsyncChannels, RuntimeControl, TerminalSink};
use crate::models::{ProtocolType, SessionConfig};
use crate::pump::OutputPump;

const OPEN_TIMEOUT: Duration = Duration::from_secs(20);

/// What a pane through a node opens on the node.
pub fn open_request(session: &SessionConfig, cols: u16, rows: u16) -> Result<OpenRequest, String> {
    let pty = |name: &str, command: Option<String>| OpenRequest::Pty {
        shell: name.into(),
        command,
        cwd: session.working_dir.clone(),
        startup_command: session.startup_command.clone(),
        env: session.env.clone(),
        cols,
        rows,
        shell_integration: true,
    };
    let shell = |name: &str| pty(name, None);
    Ok(match session.protocol {
        ProtocolType::Serial => OpenRequest::Serial { port: session.host.trim().to_string(), serial: session.serial.clone().unwrap_or_default() },
        ProtocolType::Powershell => shell("powershell"),
        ProtocolType::Cmd => shell("cmd"),
        ProtocolType::Wsl => shell("wsl"),
        ProtocolType::GitBash => shell("gitbash"),
        // Without a command: the node's usual shell (PowerShell on Windows, the login shell on
        // Linux / macOS), which a controller cannot name without knowing the node's system.
        ProtocolType::Custom => match session.shell_command.clone().filter(|c| !c.trim().is_empty()) {
            Some(command) => pty("custom", Some(command)),
            None => shell("default"),
        },
        _ => return Err("该协议不能这样经节点连接".into()),
    })
}

fn describe(session: &SessionConfig) -> String {
    match session.protocol {
        ProtocolType::Serial => format!("串口 {}", session.host.trim()),
        _ => "远端 Shell".into(),
    }
}

pub fn spawn_node_session(instance_id: String, session: SessionConfig, cols: u16, rows: u16, sink: Arc<dyn TerminalSink>, files: crate::files::node::Slot) -> RuntimeControl {
    let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let (resize_tx, mut resize_rx) = mpsc::unbounded_channel::<(u16, u16)>();
    let (close_tx, mut close_rx) = mpsc::unbounded_channel::<()>();

    tauri::async_runtime::spawn(async move {
        sink.emit_state(&instance_id, "connecting", None);
        let node = session.node.clone().unwrap_or_default();
        let what = describe(&session);
        let req = match open_request(&session, cols, rows) {
            Ok(r) => r,
            Err(e) => return sink.emit_state(&instance_id, "error", Some(e)),
        };
        let opened = match crate::node_manager::route(&node) {
            Ok(m) => m.open(&node, req, OPEN_TIMEOUT, &what).await,
            Err(e) => Err(e),
        };
        let opened = match opened {
            Ok(o) => o,
            Err(e) => return sink.emit_state(&instance_id, "error", Some(format!("{e:#}"))),
        };
        // Only native Windows shells share the node's filesystem and path namespace.
        let _files_session = match session.protocol {
            ProtocolType::Powershell | ProtocolType::Cmd => opened.bind_files(&files),
            ProtocolType::Custom if session.shell_command.as_deref().unwrap_or("").trim().is_empty() => {
                opened.bind_files(&files)
            }
            _ => None,
        };
        let crate::node_manager::NodeOpened { stream, ctrl, mut ctrl_rx, .. } = opened;
        let (mut rd, mut wr) = tokio::io::split(stream);
        sink.emit_state(&instance_id, "connected", None);

        if session.protocol == ProtocolType::Serial {
            if let Some(startup) = session.startup_command.as_ref().filter(|s| !s.trim().is_empty()) {
                let mut line = startup.clone();
                line.push('\r');
                let _ = wr.write_all(line.as_bytes()).await;
            }
        }

        let mut exit_code: Option<i32> = None;
        let mut buf = vec![0u8; 64 * 1024];
        let mut pump = OutputPump::new(Arc::clone(&sink), instance_id.clone());
        loop {
            tokio::select! {
                read_res = rd.read(&mut buf), if !pump.is_behind() => {
                    match read_res {
                        Ok(0) => {
                            let msg = match (session.protocol == ProtocolType::Serial, exit_code) {
                                (true, _) => "节点上的串口已关闭".to_string(),
                                (false, Some(c)) => format!("进程已退出（{c}）"),
                                (false, None) => "进程已退出".to_string(),
                            };
                            pump.state("disconnected", Some(msg));
                            break;
                        }
                        Ok(n) => pump.output(&buf[..n]),
                        Err(e) => {
                            pump.state("disconnected", Some(format!("{what}：{e}")));
                            break;
                        }
                    }
                }
                _ = pump.flush(), if pump.is_behind() => {}
                Some(data) = write_rx.recv() => {
                    if let Err(e) = wr.write_all(&data).await {
                        pump.state("disconnected", Some(format!("{what}写入失败：{e}")));
                        break;
                    }
                }
                Some((c, r)) = resize_rx.recv() => {
                    if session.protocol != ProtocolType::Serial {
                        let _ = ctrl.resize(c, r);
                    }
                }
                msg = async { ctrl_rx.as_mut().unwrap().recv().await }, if ctrl_rx.is_some() => match msg {
                    Some(Ctrl::Exit { code }) => {
                        exit_code = Some(code);
                    }
                    Some(_) => {}
                    None => ctrl_rx = None,
                },
                Some(()) = close_rx.recv() => {
                    let _ = wr.shutdown().await;
                    pump.state("disconnected", Some("已断开连接".into()));
                    break;
                }
            }
        }
        pump.finish().await;
    });

    RuntimeControl::Async(AsyncChannels { write_tx, resize_tx, close_tx, exec_tx: None, tunnel_tx: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_by_protocol() {
        let mut s = SessionConfig { protocol: ProtocolType::Serial, host: " COM3 ".into(), ..Default::default() };
        assert!(matches!(open_request(&s, 80, 24), Ok(OpenRequest::Serial { ref port, .. }) if port == "COM3"));
        s.protocol = ProtocolType::Powershell;
        assert!(matches!(open_request(&s, 100, 30), Ok(OpenRequest::Pty { ref shell, cols: 100, rows: 30, .. }) if shell == "powershell"));
        s.protocol = ProtocolType::Custom;
        assert!(matches!(open_request(&s, 80, 24), Ok(OpenRequest::Pty { ref shell, command: None, .. }) if shell == "default"));
        s.shell_command = Some("  ".into());
        assert!(matches!(open_request(&s, 80, 24), Ok(OpenRequest::Pty { ref shell, .. }) if shell == "default"));
        s.shell_command = Some("bash -l".into());
        assert!(matches!(open_request(&s, 80, 24), Ok(OpenRequest::Pty { ref command, .. }) if command.as_deref() == Some("bash -l")));
        s.protocol = ProtocolType::Ssh;
        assert!(open_request(&s, 80, 24).is_err());
    }
}
