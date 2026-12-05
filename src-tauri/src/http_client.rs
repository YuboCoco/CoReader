use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use url::Url;

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.headers.get(&lower).map(String::as_str)
    }
}

pub struct HttpRequest<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub headers: Vec<(String, String)>,
    pub body: Option<&'a [u8]>,
    pub timeout: Duration,
    pub follow_redirects: bool,
    pub cancel: Option<&'a AtomicBool>,
}

impl<'a> HttpRequest<'a> {
    pub fn get(url: &'a str) -> Self {
        Self {
            method: "GET",
            url,
            headers: Vec::new(),
            body: None,
            timeout: Duration::from_secs(30),
            follow_redirects: true,
            cancel: None,
        }
    }

    pub fn post_json(url: &'a str, body: &'a [u8]) -> Self {
        Self {
            method: "POST",
            url,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Some(body),
            timeout: Duration::from_secs(120),
            follow_redirects: true,
            cancel: None,
        }
    }
}

#[cfg(windows)]
mod winhttp_impl {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;
    use windows_sys::Win32::Networking::WinHttp::*;

    struct HInternet(*mut c_void);
    impl Drop for HInternet {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn send_stream_with_headers<F, H>(
        req: &HttpRequest<'_>,
        mut on_headers: H,
        mut on_chunk: F,
    ) -> Result<HttpResponse, String>
    where
        H: FnMut(u16, &HashMap<String, String>),
        F: FnMut(&[u8]) -> Result<(), String>,
    {
        if req.cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err("请求已取消。".into());
        }
        let parsed = Url::parse(req.url).map_err(|_| "无效的网络地址。".to_string())?;
        let scheme = parsed.scheme();
        if scheme != "http" && scheme != "https" {
            return Err("仅支持 HTTP/HTTPS 地址。".into());
        }
        let is_https = scheme == "https";
        let host = parsed.host_str().ok_or("无效的主机名。")?;
        let port = parsed.port_or_known_default().unwrap_or(if is_https { 443 } else { 80 });
        let mut path_and_query = parsed.path().to_string();
        if path_and_query.is_empty() {
            path_and_query.push('/');
        }
        if let Some(q) = parsed.query() {
            path_and_query.push('?');
            path_and_query.push_str(q);
        }

        let agent = to_wide("CoReader/0.2.4");
        let is_loopback = host == "127.0.0.1" || host == "localhost" || host == "::1";
        let access_type = if is_loopback {
            WINHTTP_ACCESS_TYPE_NO_PROXY
        } else {
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY
        };
        let mut session_raw = unsafe {
            WinHttpOpen(
                agent.as_ptr(),
                access_type,
                ptr::null(),
                ptr::null(),
                0,
            )
        };
        if session_raw.is_null() && !is_loopback {
            session_raw = unsafe {
                WinHttpOpen(
                    agent.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    ptr::null(),
                    ptr::null(),
                    0,
                )
            };
        }
        if session_raw.is_null() {
            return Err("无法初始化系统网络会话。".into());
        }
        let session = HInternet(session_raw);

        let timeout_ms = req.timeout.as_millis().min(i32::MAX as u128) as i32;
        unsafe {
            WinHttpSetTimeouts(session.0, timeout_ms, timeout_ms, timeout_ms, timeout_ms);
        }

        let host_w = to_wide(host);
        let connect_raw = unsafe { WinHttpConnect(session.0, host_w.as_ptr(), port, 0) };
        if connect_raw.is_null() {
            return Err(format!("无法连接到 {host}。"));
        }
        let connect = HInternet(connect_raw);

        let method_w = to_wide(req.method);
        let path_w = to_wide(&path_and_query);
        let flags = if is_https { WINHTTP_FLAG_SECURE } else { 0 };
        let request_raw = unsafe {
            WinHttpOpenRequest(
                connect.0,
                method_w.as_ptr(),
                path_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                flags,
            )
        };
        if request_raw.is_null() {
            return Err("无法创建网络请求。".into());
        }
        let request = HInternet(request_raw);

        if !req.follow_redirects {
            let policy: u32 = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            unsafe {
                WinHttpSetOption(
                    request.0,
                    WINHTTP_OPTION_REDIRECT_POLICY,
                    &policy as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }

        let mut header_block = String::new();
        for (k, v) in &req.headers {
            if !k.contains('\r') && !k.contains('\n') && !v.contains('\r') && !v.contains('\n') {
                header_block.push_str(k);
                header_block.push_str(": ");
                header_block.push_str(v);
                header_block.push_str("\r\n");
            }
        }
        if !header_block.is_empty() {
            let hw = to_wide(&header_block);
            let ok = unsafe {
                WinHttpAddRequestHeaders(
                    request.0,
                    hw.as_ptr(),
                    (hw.len() - 1) as u32,
                    WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
                )
            };
            if ok == 0 {
                return Err("无法设置请求头。".into());
            }
        }

        let body_bytes = req.body.unwrap_or(&[]);
        let body_ptr = if body_bytes.is_empty() {
            ptr::null()
        } else {
            body_bytes.as_ptr() as *const c_void
        };
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                ptr::null(),
                0,
                body_ptr,
                body_bytes.len() as u32,
                body_bytes.len() as u32,
                0,
            )
        };
        if sent == 0 {
            return Err(format!("网络请求发送失败（{}）。", parsed.host_str().unwrap_or("")));
        }

        if req.cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err("请求已取消。".into());
        }

        let received = unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) };
        if received == 0 {
            return Err(format!("网络响应超时或连接中断（{}）。", parsed.host_str().unwrap_or("")));
        }

        let mut status: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        unsafe {
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                ptr::null(),
                &mut status as *mut u32 as *mut c_void,
                &mut status_len,
                ptr::null_mut(),
            );
        }

        let mut raw_headers_len: u32 = 0;
        unsafe {
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_RAW_HEADERS_CRLF,
                ptr::null(),
                ptr::null_mut(),
                &mut raw_headers_len,
                ptr::null_mut(),
            );
        }
        let mut headers = HashMap::new();
        if raw_headers_len > 0 {
            let mut buf = vec![0u16; (raw_headers_len as usize / 2) + 1];
            let ok = unsafe {
                WinHttpQueryHeaders(
                    request.0,
                    WINHTTP_QUERY_RAW_HEADERS_CRLF,
                    ptr::null(),
                    buf.as_mut_ptr() as *mut c_void,
                    &mut raw_headers_len,
                    ptr::null_mut(),
                )
            };
            if ok != 0 {
                let text = String::from_utf16_lossy(&buf[..(raw_headers_len as usize / 2)]);
                for line in text.split("\r\n").skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
            }
        }

        on_headers(status as u16, &headers);

        let mut buf = vec![0u8; 16384];
        loop {
            if req.cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Err("请求已取消。".into());
            }
            let mut read_len: u32 = 0;
            let ok = unsafe {
                WinHttpReadData(
                    request.0,
                    buf.as_mut_ptr() as *mut c_void,
                    buf.len() as u32,
                    &mut read_len,
                )
            };
            if ok == 0 {
                return Err("读取网络响应失败。".into());
            }
            if read_len == 0 {
                break;
            }
            on_chunk(&buf[..read_len as usize])?;
        }

        Ok(HttpResponse {
            status: status as u16,
            headers,
            body: Vec::new(),
        })
    }
}

pub fn send_stream_with_headers<F, H>(
    req: &HttpRequest<'_>,
    on_headers: H,
    on_chunk: F,
) -> Result<HttpResponse, String>
where
    H: FnMut(u16, &HashMap<String, String>),
    F: FnMut(&[u8]) -> Result<(), String>,
{
    #[cfg(windows)]
    {
        winhttp_impl::send_stream_with_headers(req, on_headers, on_chunk)
    }
    #[cfg(not(windows))]
    {
        let _ = (req, on_headers, on_chunk);
        Err("当前平台未实现 WinHTTP。".into())
    }
}

pub fn send_stream<F>(req: &HttpRequest<'_>, on_chunk: F) -> Result<HttpResponse, String>
where
    F: FnMut(&[u8]) -> Result<(), String>,
{
    send_stream_with_headers(req, |_, _| {}, on_chunk)
}

pub fn send(req: &HttpRequest<'_>) -> Result<HttpResponse, String> {
    let mut body = Vec::new();
    let mut resp = send_stream(req, |chunk| {
        if body.len() + chunk.len() > 64 * 1024 * 1024 {
            return Err("响应体积超出限制。".into());
        }
        body.extend_from_slice(chunk);
        Ok(())
    })?;
    resp.body = body;
    Ok(resp)
}
