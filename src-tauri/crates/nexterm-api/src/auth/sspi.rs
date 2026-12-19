//! NTLM messages from Windows (SSPI, the `NTLM` package with no explicit credentials): the
//! logged-on user signs in to the server without a password stored anywhere, the way browsers do
//! for intranet sites. One security context per handshake; a redirect starts a new one.

use std::ptr::{null, null_mut};

use anyhow::{bail, Result};
use windows_sys::Win32::Foundation::{SEC_E_OK, SEC_I_CONTINUE_NEEDED};
use windows_sys::Win32::Security::Authentication::Identity::{
    AcquireCredentialsHandleW, DeleteSecurityContext, FreeContextBuffer, FreeCredentialsHandle, InitializeSecurityContextW, SecBuffer, SecBufferDesc,
    ISC_REQ_ALLOCATE_MEMORY, ISC_REQ_CONNECTION, SECBUFFER_TOKEN, SECBUFFER_VERSION, SECPKG_CRED_OUTBOUND, SECURITY_NATIVE_DREP,
};
use windows_sys::Win32::Security::Credentials::SecHandle;

use super::ntlm::NtlmTokens;

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn failed(what: &str, status: i32) -> anyhow::Error {
    let hint = match status as u32 {
        0x8009_030E => "：没有可用的 Windows 登录凭据",
        0x8009_0311 => "：无法联系域控制器",
        0x8009_0308 => "：服务器的 NTLM 质询无效",
        _ => "",
    };
    anyhow::anyhow!("{what}失败（SSPI 0x{:08X}）{hint}", status as u32)
}

/// The logged-on user's NTLM credentials and the context of the current handshake.
pub(crate) struct SspiNtlm {
    cred: SecHandle,
    ctx: Option<SecHandle>,
    /// SPN of the handshake, NUL-terminated.
    target: Vec<u16>,
}

// The handles are plain numbers SSPI looks up; any thread may use them.
unsafe impl Send for SspiNtlm {}

impl SspiNtlm {
    pub fn new() -> Result<Self> {
        let package = wide("NTLM");
        let mut cred = SecHandle { dwLower: 0, dwUpper: 0 };
        let mut expiry = 0i64;
        // No principal and no auth data: the credentials of the user this process runs as.
        let status = unsafe { AcquireCredentialsHandleW(null(), package.as_ptr(), SECPKG_CRED_OUTBOUND, null(), null(), None, null(), &mut cred, &mut expiry) };
        if status != SEC_E_OK {
            return Err(failed("取得当前 Windows 账户的凭据", status));
        }
        Ok(Self { cred, ctx: None, target: Vec::new() })
    }

    fn drop_context(&mut self) {
        if let Some(ctx) = self.ctx.take() {
            unsafe {
                DeleteSecurityContext(&ctx);
            }
        }
    }

    /// One `InitializeSecurityContextW` step: no input starts a context, the server's challenge
    /// continues it.
    fn step(&mut self, input: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut in_buf = SecBuffer { cbBuffer: 0, BufferType: SECBUFFER_TOKEN, pvBuffer: null_mut() };
        if let Some(bytes) = input {
            in_buf.cbBuffer = bytes.len() as u32;
            in_buf.pvBuffer = bytes.as_ptr() as *mut _;
        }
        let in_desc = SecBufferDesc { ulVersion: SECBUFFER_VERSION, cBuffers: 1, pBuffers: &mut in_buf };
        let mut out_buf = SecBuffer { cbBuffer: 0, BufferType: SECBUFFER_TOKEN, pvBuffer: null_mut() };
        let mut out_desc = SecBufferDesc { ulVersion: SECBUFFER_VERSION, cBuffers: 1, pBuffers: &mut out_buf };
        let mut new_ctx = self.ctx.unwrap_or(SecHandle { dwLower: 0, dwUpper: 0 });
        let ctx_ptr = self.ctx.as_ref().map_or(null(), |c| c as *const SecHandle);
        let mut attrs = 0u32;
        let mut expiry = 0i64;
        let status = unsafe {
            InitializeSecurityContextW(
                &self.cred,
                ctx_ptr,
                self.target.as_ptr(),
                ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_CONNECTION,
                0,
                SECURITY_NATIVE_DREP,
                if input.is_some() { &in_desc } else { null() },
                0,
                &mut new_ctx,
                &mut out_desc,
                &mut attrs,
                &mut expiry,
            )
        };
        let token = if out_buf.pvBuffer.is_null() {
            Vec::new()
        } else {
            let t = unsafe { std::slice::from_raw_parts(out_buf.pvBuffer as *const u8, out_buf.cbBuffer as usize) }.to_vec();
            unsafe {
                FreeContextBuffer(out_buf.pvBuffer);
            }
            t
        };
        if status != SEC_E_OK && status != SEC_I_CONTINUE_NEEDED {
            return Err(failed(if input.is_some() { "回应 NTLM 质询" } else { "开始 NTLM 认证" }, status));
        }
        self.ctx = Some(new_ctx);
        if token.is_empty() {
            bail!("Windows 没有给出 NTLM 消息");
        }
        Ok(token)
    }
}

impl NtlmTokens for SspiNtlm {
    fn negotiate(&mut self, target: &str) -> Result<Vec<u8>> {
        self.drop_context();
        self.target = wide(target);
        self.step(None)
    }

    fn authenticate(&mut self, challenge: &[u8]) -> Result<Vec<u8>> {
        if self.ctx.is_none() {
            bail!("NTLM 认证还没有开始");
        }
        self.step(Some(challenge))
    }
}

impl Drop for SspiNtlm {
    fn drop(&mut self) {
        self.drop_context();
        unsafe {
            FreeCredentialsHandle(&self.cred);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::Authentication::Identity::{AcceptSecurityContext, ASC_REQ_ALLOCATE_MEMORY, ASC_REQ_CONNECTION, SECPKG_CRED_INBOUND};

    /// The server side of a handshake on this machine (SSPI's `AcceptSecurityContext`).
    struct Server {
        cred: SecHandle,
        ctx: Option<SecHandle>,
    }

    impl Server {
        fn new() -> Self {
            let package = wide("NTLM");
            let mut cred = SecHandle { dwLower: 0, dwUpper: 0 };
            let mut expiry = 0i64;
            let status = unsafe { AcquireCredentialsHandleW(null(), package.as_ptr(), SECPKG_CRED_INBOUND, null(), null(), None, null(), &mut cred, &mut expiry) };
            assert_eq!(status, SEC_E_OK, "server credentials");
            Server { cred, ctx: None }
        }

        /// Accepts a client message; returns the status and the answer.
        fn accept(&mut self, msg: &[u8]) -> (i32, Vec<u8>) {
            let mut in_buf = SecBuffer { cbBuffer: msg.len() as u32, BufferType: SECBUFFER_TOKEN, pvBuffer: msg.as_ptr() as *mut _ };
            let in_desc = SecBufferDesc { ulVersion: SECBUFFER_VERSION, cBuffers: 1, pBuffers: &mut in_buf };
            let mut out_buf = SecBuffer { cbBuffer: 0, BufferType: SECBUFFER_TOKEN, pvBuffer: null_mut() };
            let mut out_desc = SecBufferDesc { ulVersion: SECBUFFER_VERSION, cBuffers: 1, pBuffers: &mut out_buf };
            let mut new_ctx = self.ctx.unwrap_or(SecHandle { dwLower: 0, dwUpper: 0 });
            let ctx_ptr = self.ctx.as_ref().map_or(null(), |c| c as *const SecHandle);
            let (mut attrs, mut expiry) = (0u32, 0i64);
            let status = unsafe {
                AcceptSecurityContext(&self.cred, ctx_ptr, &in_desc, ASC_REQ_ALLOCATE_MEMORY | ASC_REQ_CONNECTION, SECURITY_NATIVE_DREP, &mut new_ctx, &mut out_desc, &mut attrs, &mut expiry)
            };
            self.ctx = Some(new_ctx);
            let out = if out_buf.pvBuffer.is_null() {
                Vec::new()
            } else {
                let t = unsafe { std::slice::from_raw_parts(out_buf.pvBuffer as *const u8, out_buf.cbBuffer as usize) }.to_vec();
                unsafe { FreeContextBuffer(out_buf.pvBuffer) };
                t
            };
            (status, out)
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            unsafe {
                if let Some(c) = self.ctx.take() {
                    DeleteSecurityContext(&c);
                }
                FreeCredentialsHandle(&self.cred);
            }
        }
    }

    /// A whole handshake with this machine as the server: Windows accepts the logged-on user's
    /// answer. Needs a Windows logon session (run with `--ignored`).
    #[test]
    #[ignore]
    fn sspi_handshake_with_local_server() {
        let mut client = SspiNtlm::new().expect("client credentials");
        let t1 = client.negotiate("HTTP/localhost").unwrap();
        assert_eq!(&t1[..8], b"NTLMSSP\0");
        assert_eq!(u32::from_le_bytes(t1[8..12].try_into().unwrap()), 1);
        let mut server = Server::new();
        let (status, t2) = server.accept(&t1);
        assert_eq!(status, SEC_I_CONTINUE_NEEDED);
        assert!(super::super::ntlm::parse_challenge(&t2).is_some());
        let t3 = client.authenticate(&t2).unwrap();
        // (On the same machine NTLM uses a "local call": the message may carry no user name.)
        assert!(super::super::ntlm::parse_authenticate(&t3).is_some());
        let (status, _) = server.accept(&t3);
        assert_eq!(status, SEC_E_OK, "the server accepts the logged-on user");
        // A redirect: a new context for another host.
        let again = client.negotiate("HTTP/other").unwrap();
        assert_eq!(u32::from_le_bytes(again[8..12].try_into().unwrap()), 1);
    }

    #[test]
    #[ignore]
    fn sspi_answer_needs_a_negotiation() {
        let mut client = SspiNtlm::new().unwrap();
        assert!(client.authenticate(b"NTLMSSP\0").is_err());
    }
}
