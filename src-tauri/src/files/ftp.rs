//! FTP / FTPS file panes, a client of our own over the session's dialer (so proxies, SSH jump
//! hosts and remote nodes carry the data connections too).
//!
//! One control connection does one thing at a time, so the pane keeps a small pool: browsing
//! takes one, every transfer its own (at most [`MAX_CONNS`]). Passive mode (EPSV, then PASV)
//! connects to the control connection's host whatever address PASV reports, like curl's
//! `--ftp-skip-pasv-ip`: servers behind NAT often report a private one. Active mode (EPRT /
//! PORT) only works on direct connections. FTPS: explicit (AUTH TLS) or implicit, the data
//! connections protected too (PROT P). TLS is native-tls (SChannel).

use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use futures_util::future::BoxFuture;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::ftp_list::{self, Item};
use super::{normalize, Fut, Reader, RemoteFs, Writer};
use crate::charset::Codec;
use crate::db::transport::Dialer;
use crate::manager::TerminalSink;
use crate::models::{FilesConfig, SessionConfig};
use crate::net::BoxedStream;
use crate::sftp::RemoteEntry;
use crate::transfer::split_remote;

pub const MAX_CONNS: usize = 4;
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Control connections idle longer than this are checked with NOOP before use.
const IDLE_CHECK: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tls {
    None,
    Explicit,
    Implicit,
}

#[derive(Debug, Clone, Default)]
struct Feats {
    mlsd: bool,
    mlst: bool,
    mfmt: bool,
    epsv: bool,
    utf8: bool,
}

struct Opts {
    host: String,
    port: u16,
    user: String,
    pass: String,
    tls: Tls,
    insecure: bool,
    active: bool,
    charset: String,
}

struct Reply {
    code: u16,
    text: String,
}

impl Reply {
    fn ok(&self) -> bool {
        (200..400).contains(&self.code)
    }
}

/// An error that says what the server answered.
fn reply_error(what: &str, r: &Reply) -> anyhow::Error {
    let text = r.text.trim();
    let hint = if r.code == 522 || (r.code == 425 && text.to_ascii_lowercase().contains("ssl")) || text.to_ascii_lowercase().contains("session reuse") {
        "（服务器要求数据连接复用 TLS 会话，例如 vsftpd 的 require_ssl_reuse，请在服务器上关闭该选项）"
    } else {
        ""
    };
    anyhow::anyhow!("{what}: {text}{hint}")
}

/// One control connection.
struct Conn {
    ctrl: BufReader<BoxedStream>,
    codec: Codec,
    last_used: Instant,
    /// This machine's address on a direct connection (active mode listens there).
    local_ip: Option<IpAddr>,
}

impl Conn {
    async fn read_reply(&mut self) -> Result<Reply> {
        let work = async {
            let mut first: Option<u16> = None;
            let mut text = String::new();
            loop {
                let mut raw = Vec::new();
                let n = self.ctrl.read_until(b'\n', &mut raw).await.context("FTP 控制连接读取失败")?;
                if n == 0 {
                    bail!("FTP 服务器关闭了连接");
                }
                let line = String::from_utf8(self.codec.decode(&raw)).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
                let line = line.trim_end_matches(['\r', '\n']).to_string();
                let code = line.get(..3).and_then(|c| c.parse::<u16>().ok());
                let sep = line.as_bytes().get(3).copied();
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&line);
                match (first, code) {
                    (None, Some(c)) if sep == Some(b'-') => first = Some(c),
                    (None, Some(c)) => return Ok(Reply { code: c, text }),
                    (Some(f), Some(c)) if c == f && sep != Some(b'-') => return Ok(Reply { code: c, text }),
                    (None, None) => bail!("FTP 服务器的回复无法识别：{line}"),
                    _ => {}
                }
            }
        };
        tokio::time::timeout(REPLY_TIMEOUT, work).await.context("等待 FTP 服务器回复超时")?
    }

    async fn send(&mut self, cmd: &str) -> Result<()> {
        let mut bytes = self.codec.encode(cmd.as_bytes());
        bytes.extend_from_slice(b"\r\n");
        let w = self.ctrl.get_mut();
        w.write_all(&bytes).await.context("FTP 控制连接写入失败")?;
        w.flush().await.context("FTP 控制连接写入失败")?;
        self.last_used = Instant::now();
        Ok(())
    }

    async fn cmd(&mut self, cmd: &str) -> Result<Reply> {
        self.send(cmd).await?;
        self.read_reply().await
    }

    /// A command that must succeed.
    async fn expect(&mut self, cmd: &str, what: impl FnOnce() -> String) -> Result<Reply> {
        let r = self.cmd(cmd).await?;
        if r.ok() {
            Ok(r)
        } else {
            Err(reply_error(&what(), &r))
        }
    }
}

fn tls_connector(insecure: bool) -> Result<tokio_native_tls::TlsConnector> {
    let mut b = native_tls::TlsConnector::builder();
    if insecure {
        b.danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true);
    }
    Ok(tokio_native_tls::TlsConnector::from(b.build().context("无法初始化 TLS")?))
}

async fn tls_wrap(stream: BoxedStream, host: &str, insecure: bool) -> Result<BoxedStream> {
    let domain = host.trim_start_matches('[').trim_end_matches(']');
    let tls = tls_connector(insecure)?
        .connect(domain, stream)
        .await
        .with_context(|| format!("与 {host} 的 TLS 握手失败{}", if insecure { "" } else { "（自签名证书可在会话设置里勾选“忽略证书错误”）" }))?;
    Ok(Box::new(tls))
}

struct Inner {
    opts: Opts,
    dialer: Arc<Dialer>,
    /// Direct connections (no proxy, jump host or node): active mode is possible.
    direct: bool,
    idle: Mutex<Vec<Conn>>,
    slots: Arc<Semaphore>,
    feats: Mutex<Feats>,
    home: String,
    start: String,
}

/// A connection taken from the pool; it goes back on drop only when marked clean.
struct Lease {
    conn: Option<Conn>,
    clean: bool,
    inner: Arc<Inner>,
    _permit: OwnedSemaphorePermit,
}

impl Lease {
    fn conn(&mut self) -> &mut Conn {
        self.conn.as_mut().expect("leased connection")
    }

    fn done(mut self) {
        self.clean = true;
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let (true, Some(c)) = (self.clean, self.conn.take()) {
            let mut idle = self.inner.idle.lock().unwrap_or_else(|e| e.into_inner());
            idle.push(c);
        }
    }
}

impl Inner {
    /// The local address a direct control connection uses (active mode listens there).
    async fn dial(&self, host: &str, port: u16) -> Result<(BoxedStream, Option<IpAddr>)> {
        if self.direct {
            let tcp = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect((host, port)))
                .await
                .with_context(|| format!("连接超时 ({host}:{port})"))?
                .with_context(|| format!("无法连接到 {host}:{port}"))?;
            let _ = tcp.set_nodelay(true);
            let local = tcp.local_addr().ok().map(|a| a.ip());
            return Ok((Box::new(tcp), local));
        }
        Ok((self.dialer.dial(host, port).await?, None))
    }

    async fn open(&self) -> Result<Conn> {
        let o = &self.opts;
        let (mut stream, local_ip) = self.dial(&o.host, o.port).await?;
        if o.tls == Tls::Implicit {
            stream = tls_wrap(stream, &o.host, o.insecure).await?;
        }
        let mut c = Conn { ctrl: BufReader::new(stream), codec: Codec::new(&o.charset), last_used: Instant::now(), local_ip };
        let hello = c.read_reply().await?;
        if hello.code != 220 {
            return Err(reply_error("FTP 服务器拒绝连接", &hello));
        }
        if o.tls == Tls::Explicit {
            let r = c.cmd("AUTH TLS").await?;
            if r.code != 234 {
                return Err(reply_error("服务器不支持 FTPS（AUTH TLS）", &r));
            }
            let stream = c.ctrl.into_inner();
            c.ctrl = BufReader::new(tls_wrap(stream, &o.host, o.insecure).await?);
        }
        let user = if o.user.is_empty() { "anonymous" } else { o.user.as_str() };
        let r = c.cmd(&format!("USER {user}")).await?;
        let r = if r.code == 331 {
            let pass = if o.pass.is_empty() && o.user.is_empty() { "anonymous@" } else { o.pass.as_str() };
            c.cmd(&format!("PASS {pass}")).await?
        } else {
            r
        };
        if r.code != 230 && r.code != 202 {
            return Err(reply_error(if r.code == 530 { "登录失败（用户名或密码错误）" } else { "登录失败" }, &r));
        }
        if o.tls != Tls::None {
            let _ = c.cmd("PBSZ 0").await?;
            c.expect("PROT P", || "服务器不支持加密的数据连接（PROT P）".into()).await?;
        }
        c.expect("TYPE I", || "无法切换到二进制传输".into()).await?;
        Ok(c)
    }

    /// FEAT and UTF-8 (first connection only), then the login folder.
    async fn setup(&self, c: &mut Conn) -> Result<(Feats, String)> {
        let mut f = Feats::default();
        let r = c.cmd("FEAT").await?;
        if r.code == 211 {
            for line in r.text.lines().skip(1) {
                let l = line.trim().to_ascii_uppercase();
                f.mlsd |= l.starts_with("MLSD") || l.starts_with("MLST");
                f.mlst |= l.starts_with("MLST");
                f.mfmt |= l.starts_with("MFMT");
                f.epsv |= l.starts_with("EPSV");
                f.utf8 |= l.starts_with("UTF8");
            }
        }
        let charset = self.opts.charset.trim().to_ascii_uppercase();
        if charset.is_empty() || charset == "UTF-8" || charset == "UTF8" {
            // Some servers want it before they send UTF-8 names, harmless elsewhere.
            let _ = c.cmd("OPTS UTF8 ON").await;
        }
        let pwd = c.cmd("PWD").await?;
        let home = ftp_list::quoted_path(&pwd.text).filter(|p| p.starts_with('/')).unwrap_or_else(|| "/".into());
        Ok((f, home))
    }

    fn feats(&self) -> Feats {
        self.feats.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn no_epsv(&self) {
        self.feats.lock().unwrap_or_else(|e| e.into_inner()).epsv = false;
    }
}

pub struct FtpFs {
    inner: Arc<Inner>,
}

impl FtpFs {
    pub async fn connect(instance_id: &str, session: &SessionConfig, cfg: &FilesConfig, sink: Arc<dyn TerminalSink>) -> Result<Self> {
        if super::http::proxy_command(session) {
            bail!("文件会话不支持 ProxyCommand 代理，请改用 SOCKS / HTTP 代理或跳板机");
        }
        let tls = if cfg.backend == "ftps" {
            if cfg.ftps_mode == "implicit" {
                Tls::Implicit
            } else {
                Tls::Explicit
            }
        } else {
            Tls::None
        };
        let port = if session.port > 0 { session.port } else if tls == Tls::Implicit { 990 } else { 21 };
        let dialer = Dialer::new(instance_id, session, sink, CONNECT_TIMEOUT).await?;
        let direct = dialer.is_direct() && crate::node_manager::session_node(session).is_none();
        let active = cfg.ftp_mode == "active";
        if active && !direct {
            bail!("FTP 主动模式只能用于直接连接（经代理、跳板机或节点时请使用被动模式）");
        }
        let opts = Opts {
            host: session.host.trim().to_string(),
            port,
            user: session.username.trim().to_string(),
            pass: session.password.clone().unwrap_or_default(),
            tls,
            insecure: cfg.insecure,
            active,
            charset: session.charset.clone(),
        };
        let mut inner = Inner {
            opts,
            dialer,
            direct,
            idle: Mutex::new(Vec::new()),
            slots: Arc::new(Semaphore::new(MAX_CONNS)),
            feats: Mutex::new(Feats::default()),
            home: "/".into(),
            start: String::new(),
        };
        let mut c = inner.open().await?;
        let (feats, home) = inner.setup(&mut c).await?;
        inner.feats = Mutex::new(feats);
        inner.start = if cfg.path.trim().is_empty() { home.clone() } else { normalize(cfg.path.trim()) };
        inner.home = home;
        inner.idle.lock().unwrap_or_else(|e| e.into_inner()).push(c);
        Ok(Self { inner: Arc::new(inner) })
    }

    async fn lease(&self) -> Result<Lease> {
        let permit = Arc::clone(&self.inner.slots).acquire_owned().await.context("FTP 连接池已关闭")?;
        loop {
            let c = self.inner.idle.lock().unwrap_or_else(|e| e.into_inner()).pop();
            let Some(mut c) = c else { break };
            if c.last_used.elapsed() < IDLE_CHECK {
                return Ok(Lease { conn: Some(c), clean: false, inner: Arc::clone(&self.inner), _permit: permit });
            }
            // Servers drop idle logins (421 after a few minutes).
            if matches!(c.cmd("NOOP").await, Ok(r) if r.ok()) {
                return Ok(Lease { conn: Some(c), clean: false, inner: Arc::clone(&self.inner), _permit: permit });
            }
        }
        let c = self.inner.open().await?;
        Ok(Lease { conn: Some(c), clean: false, inner: Arc::clone(&self.inner), _permit: permit })
    }

    /// Open a data connection for `cmd` and send it; the preliminary reply (150 / 125) read.
    /// None: the server refused the command (`Reply` says why), the lease stays usable.
    async fn data(&self, lease: &mut Lease, cmd: &str) -> Result<std::result::Result<BoxedStream, Reply>> {
        let o = &self.inner.opts;
        let protect = o.tls != Tls::None;
        if o.active {
            let local = lease.conn().local_ip.context("无法确定本机地址（主动模式）")?;
            let listener = tokio::net::TcpListener::bind((local, 0)).await.context("无法监听本地端口（主动模式）")?;
            let port = listener.local_addr()?.port();
            let c = lease.conn();
            let r = match local {
                IpAddr::V4(v4) => {
                    let o = v4.octets();
                    c.cmd(&format!("PORT {},{},{},{},{},{}", o[0], o[1], o[2], o[3], port >> 8, port & 0xff)).await?
                }
                IpAddr::V6(v6) => c.cmd(&format!("EPRT |2|{v6}|{port}|")).await?,
            };
            if !r.ok() {
                return Err(reply_error("服务器拒绝了主动模式", &r));
            }
            let r = c.cmd(cmd).await?;
            if r.code != 150 && r.code != 125 {
                return Ok(Err(r));
            }
            let (sock, _) = tokio::time::timeout(CONNECT_TIMEOUT, listener.accept())
                .await
                .context("等待服务器建立数据连接超时（主动模式需要服务器能连到本机，可改用被动模式）")??;
            let stream: BoxedStream = Box::new(sock);
            let stream = if protect { tls_wrap(stream, &o.host, o.insecure).await? } else { stream };
            return Ok(Ok(stream));
        }
        let port = self.passive_port(lease).await?;
        let (stream, _) = self.inner.dial(&o.host, port).await.context("无法建立 FTP 数据连接")?;
        let c = lease.conn();
        c.send(cmd).await?;
        // TLS starts once the server accepted the command (it may refuse it first).
        let r = c.read_reply().await?;
        if r.code != 150 && r.code != 125 {
            return Ok(Err(r));
        }
        let stream = if protect { tls_wrap(stream, &o.host, o.insecure).await? } else { stream };
        Ok(Ok(stream))
    }

    async fn passive_port(&self, lease: &mut Lease) -> Result<u16> {
        let c = lease.conn();
        if self.inner.feats().epsv {
            let r = c.cmd("EPSV").await?;
            if r.code == 229 {
                if let Some(p) = ftp_list::epsv_port(&r.text) {
                    return Ok(p);
                }
            }
            self.inner.no_epsv();
        }
        let r = c.cmd("PASV").await?;
        if r.code != 227 {
            return Err(reply_error("服务器拒绝了被动模式（PASV）", &r));
        }
        ftp_list::pasv_addr(&r.text).map(|(_, p)| p).context("无法识别 PASV 回复")
    }

    /// The final reply of a transfer (226 / 250).
    async fn complete(lease: &mut Lease, what: &str) -> Result<()> {
        let r = lease.conn().read_reply().await?;
        if r.ok() {
            Ok(())
        } else {
            Err(reply_error(what, &r))
        }
    }

    /// Read a whole data transfer (listings).
    async fn read_data(&self, lease: &mut Lease, cmd: &str, what: &str) -> Result<std::result::Result<Vec<u8>, Reply>> {
        let mut stream = match self.data(lease, cmd).await? {
            Ok(s) => s,
            Err(r) => return Ok(Err(r)),
        };
        let mut out = Vec::new();
        tokio::time::timeout(REPLY_TIMEOUT, stream.read_to_end(&mut out)).await.context("读取 FTP 数据超时")?.with_context(|| what.to_string())?;
        drop(stream);
        Self::complete(lease, what).await?;
        Ok(Ok(out))
    }

    fn to_entry(&self, dir: &str, item: Item) -> RemoteEntry {
        let mut e = super::entry(dir, &item.name, item.kind, item.size, item.mtime);
        e.mode = item.mode;
        e.user = item.user;
        e.group = item.group;
        e.link_target = item.link_target;
        e
    }

    async fn list_in(&self, lease: &mut Lease, path: &str) -> Result<(String, Vec<RemoteEntry>)> {
        let c = lease.conn();
        let target = if path.trim().is_empty() { self.inner.home.clone() } else { path.to_string() };
        c.expect(&format!("CWD {target}"), || format!("无法打开 {target}")).await?;
        let pwd = c.cmd("PWD").await?;
        let dir = ftp_list::quoted_path(&pwd.text).filter(|p| p.starts_with('/')).map(|p| normalize(&p)).unwrap_or_else(|| normalize(&target));
        let charset = self.inner.opts.charset.clone();
        let decode = |raw: Vec<u8>| {
            let bytes = Codec::new(&charset).decode(&raw);
            String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
        };
        let mut entries = Vec::new();
        let mlsd = self.inner.feats().mlsd;
        let listed = if mlsd { self.read_data(lease, "MLSD", &format!("无法列出 {dir}")).await? } else { Err(Reply { code: 500, text: String::new() }) };
        match listed {
            Ok(raw) => {
                for line in decode(raw).lines() {
                    if let Some(item) = ftp_list::parse_mlsx(line) {
                        entries.push(self.to_entry(&dir, item));
                    }
                }
            }
            Err(r) => {
                if mlsd && r.code != 500 && r.code != 502 {
                    return Err(reply_error(&format!("无法列出 {dir}"), &r));
                }
                if mlsd {
                    self.inner.feats.lock().unwrap_or_else(|e| e.into_inner()).mlsd = false;
                }
                let now = chrono::Utc::now().naive_utc();
                // "-a" shows dot files on most servers; those that take it as a path fall back.
                let raw = match self.read_data(lease, "LIST -a", &format!("无法列出 {dir}")).await? {
                    Ok(raw) => raw,
                    Err(_) => self.read_data(lease, "LIST", &format!("无法列出 {dir}")).await?.map_err(|r| reply_error(&format!("无法列出 {dir}"), &r))?,
                };
                for line in decode(raw).lines() {
                    if let Some(item) = ftp_list::parse_list_line(line, now) {
                        entries.push(self.to_entry(&dir, item));
                    }
                }
            }
        }
        // Links: a folder when CWD into it works (a few of them only).
        let links: Vec<usize> = entries.iter().enumerate().filter(|(_, e)| e.kind == "link").map(|(i, _)| i).take(50).collect();
        if !links.is_empty() {
            let c = lease.conn();
            for i in links {
                let p = entries[i].path.clone();
                if c.cmd(&format!("CWD {p}")).await.is_ok_and(|r| r.ok()) {
                    entries[i].link_dir = true;
                }
            }
        }
        Ok((dir, entries))
    }

    async fn stat_in(&self, lease: &mut Lease, path: &str) -> Result<Option<RemoteEntry>> {
        let p = normalize(path);
        let (parent, name) = split_remote(&p);
        let c = lease.conn();
        if p == "/" {
            let mut root = super::entry("/", "", "dir", 0, None);
            root.path = "/".into();
            return Ok(Some(root));
        }
        if self.inner.feats().mlst {
            let r = c.cmd(&format!("MLST {p}")).await?;
            if r.code == 250 {
                if let Some(item) = r.text.lines().skip(1).find_map(|l| l.starts_with(' ').then(|| ftp_list::parse_mlsx(l)).flatten()) {
                    let mut e = self.to_entry(&parent, Item { name: name.clone(), ..item });
                    e.path = p.clone();
                    return Ok(Some(e));
                }
            } else if r.code == 550 || r.code == 450 {
                return Ok(None);
            }
        }
        // Without MLST: SIZE answers for files, CWD for folders.
        let size = c.cmd(&format!("SIZE {p}")).await?;
        if size.code == 213 {
            let n = size.text.get(4..).and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let mdtm = c.cmd(&format!("MDTM {p}")).await?;
            let mtime = (mdtm.code == 213).then(|| mdtm.text.get(4..).and_then(ftp_list::fact_time)).flatten();
            return Ok(Some(super::entry(&parent, &name, "file", n, mtime)));
        }
        if c.cmd(&format!("CWD {p}")).await?.ok() {
            return Ok(Some(super::entry(&parent, &name, "dir", 0, None)));
        }
        // SIZE refused for other reasons (ASCII-only servers): look in the parent listing.
        let (_, list) = self.list_in(lease, &parent).await?;
        Ok(list.into_iter().find(|e| e.name == name))
    }

    /// Commands on a leased connection; the lease returns to the pool when they succeed or the
    /// server refused one (the connection is fine), else it is dropped.
    async fn simple(&self, cmds: Vec<String>, what: String) -> Result<()> {
        let mut lease = self.lease().await?;
        for cmd in &cmds {
            let r = lease.conn().cmd(cmd).await?;
            if !r.ok() {
                lease.done();
                return Err(reply_error(&what, &r));
            }
        }
        lease.done();
        Ok(())
    }
}

impl RemoteFs for FtpFs {
    fn mode(&self) -> &'static str {
        "ftp"
    }

    fn route(&self) -> Option<crate::via::ViaRoute> {
        self.inner.dialer.via_route()
    }

    fn home(&self) -> Fut<'_, String> {
        Box::pin(async move { Ok(self.inner.start.clone()) })
    }

    fn list<'a>(&'a self, path: &'a str) -> Fut<'a, (String, Vec<RemoteEntry>)> {
        Box::pin(async move {
            let mut lease = self.lease().await?;
            let r = self.list_in(&mut lease, path).await;
            if r.is_ok() || !is_io(r.as_ref().err()) {
                lease.done();
            }
            r
        })
    }

    fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>> {
        Box::pin(async move {
            let mut lease = self.lease().await?;
            let r = self.stat_in(&mut lease, path).await;
            if r.is_ok() || !is_io(r.as_ref().err()) {
                lease.done();
            }
            r
        })
    }

    fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(self.simple(vec![format!("MKD {}", normalize(path))], format!("无法创建文件夹 {path}")))
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let mut lease = self.lease().await?;
            let c = lease.conn();
            let r = c.cmd(&format!("RNFR {}", normalize(from))).await?;
            if r.code != 350 {
                lease.done();
                return Err(reply_error(&format!("无法将 {from} 移动到 {to}"), &r));
            }
            let r = c.cmd(&format!("RNTO {}", normalize(to))).await?;
            lease.done();
            if r.ok() {
                Ok(())
            } else {
                Err(reply_error(&format!("无法将 {from} 移动到 {to}"), &r))
            }
        })
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(self.simple(vec![format!("DELE {}", normalize(path))], format!("无法删除 {path}")))
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(self.simple(vec![format!("RMD {}", normalize(path))], format!("无法删除文件夹 {path}")))
    }

    fn chmod<'a>(&'a self, path: &'a str, mode: u32) -> Fut<'a, ()> {
        Box::pin(self.simple(vec![format!("SITE CHMOD {:o} {}", mode & 0o7777, normalize(path))], format!("无法修改 {path} 的权限（服务器可能不支持 SITE CHMOD）")))
    }

    fn set_mtime<'a>(&'a self, path: &'a str, mtime: u64) -> Fut<'a, ()> {
        Box::pin(async move {
            if !self.inner.feats().mfmt {
                return Ok(());
            }
            self.simple(vec![format!("MFMT {} {}", ftp_list::fact_time_string(mtime), normalize(path))], format!("无法设置 {path} 的时间")).await
        })
    }

    fn open_read<'a>(&'a self, path: &'a str, offset: u64) -> Fut<'a, Box<dyn Reader>> {
        Box::pin(async move {
            let mut lease = self.lease().await?;
            let p = normalize(path);
            if offset > 0 {
                let r = lease.conn().cmd(&format!("REST {offset}")).await?;
                if r.code != 350 {
                    lease.done();
                    return Err(reply_error("服务器不支持断点续传（REST）", &r));
                }
            }
            match self.data(&mut lease, &format!("RETR {p}")).await? {
                Ok(stream) => Ok(Box::new(FtpReader { stream: Some(stream), lease: Some(lease), path: p }) as Box<dyn Reader>),
                Err(r) => {
                    lease.done();
                    Err(reply_error(&format!("无法读取 {p}"), &r))
                }
            }
        })
    }

    fn open_write<'a>(&'a self, path: &'a str, _size: u64) -> Fut<'a, Box<dyn Writer>> {
        Box::pin(async move {
            let mut lease = self.lease().await?;
            let p = normalize(path);
            match self.data(&mut lease, &format!("STOR {p}")).await? {
                Ok(stream) => Ok(Box::new(FtpWriter { stream: Some(stream), lease: Some(lease), path: p }) as Box<dyn Writer>),
                Err(r) => {
                    lease.done();
                    Err(reply_error(&format!("无法写入 {p}"), &r))
                }
            }
        })
    }
}

/// A failure of the connection itself (not a refusal): the lease is not reused.
fn is_io(e: Option<&anyhow::Error>) -> bool {
    e.is_some_and(|e| e.chain().any(|c| c.downcast_ref::<std::io::Error>().is_some()) || format!("{e:#}").contains("FTP 服务器关闭了连接") || format!("{e:#}").contains("超时"))
}

struct FtpReader {
    stream: Option<BoxedStream>,
    /// Dropped (not returned to the pool) when the reader is dropped before `finish`.
    lease: Option<Lease>,
    path: String,
}

impl Reader for FtpReader {
    fn read<'a>(&'a mut self, buf: &'a mut [u8]) -> Fut<'a, usize> {
        Box::pin(async move {
            let Some(s) = self.stream.as_mut() else { return Ok(0) };
            let n = tokio::time::timeout(REPLY_TIMEOUT, s.read(buf)).await.context("读取 FTP 数据超时")?.with_context(|| format!("读取 {} 失败", self.path))?;
            Ok(n)
        })
    }

    fn finish(mut self: Box<Self>) -> Fut<'static, ()> {
        Box::pin(async move {
            drop(self.stream.take());
            let mut lease = self.lease.take().context("已结束")?;
            FtpFs::complete(&mut lease, &format!("读取 {} 失败", self.path)).await?;
            lease.done();
            Ok(())
        })
    }
}

struct FtpWriter {
    stream: Option<BoxedStream>,
    lease: Option<Lease>,
    path: String,
}

impl Writer for FtpWriter {
    fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()> {
        Box::pin(async move {
            let s = self.stream.as_mut().context("写入已结束")?;
            tokio::time::timeout(REPLY_TIMEOUT, s.write_all(data)).await.context("写入 FTP 数据超时")?.with_context(|| format!("写入 {} 失败", self.path))?;
            Ok(())
        })
    }

    fn finish(mut self: Box<Self>) -> Fut<'static, ()> {
        Box::pin(async move {
            let what = format!("写入 {} 失败", self.path);
            let mut lease = self.lease.take().context("已结束")?;
            let Some(mut s) = self.stream.take() else {
                FtpFs::complete(&mut lease, &what).await?;
                lease.done();
                return Ok(());
            };
            // The end of the file is the end of the data connection (TLS: close_notify first).
            s.flush().await.with_context(|| what.clone())?;
            let _ = s.shutdown().await;
            // Keep reading until the server confirms: closing with unread data (a TLS session
            // ticket, the server's close_notify) resets the connection, and the server can lose
            // the end of the file.
            let result = {
                let done = FtpFs::complete(&mut lease, &what);
                tokio::pin!(done);
                let mut buf = [0u8; 4096];
                loop {
                    tokio::select! {
                        r = &mut done => break r,
                        n = s.read(&mut buf) => {
                            if !matches!(n, Ok(n) if n > 0) {
                                break done.await;
                            }
                        }
                    }
                }
            };
            drop(s);
            result?;
            lease.done();
            Ok(())
        })
    }

    fn abort(mut self: Box<Self>) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            // The control connection is mid-transfer: it is closed, not reused.
            drop(self.stream.take());
            drop(self.lease.take());
        })
    }
}
