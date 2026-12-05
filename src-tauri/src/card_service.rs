use serde_json::Value;
use std::{
    env,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::Duration,
};

pub fn call(input: Value) -> Result<Value, String> {
    let port = env::var("COREADER_CARD_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok());
    let token = env::var("COREADER_CARD_TOKEN")
        .ok()
        .filter(|value| value.len() == 48 && value.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let (Some(port), Some(token)) = (port, token) else {
        return Err("请从项目终端启动预览版以加载卡片服务。".into());
    };
    let bytes = serde_json::to_vec(&input).map_err(|_| "无法编码卡片请求。")?;
    const LIMIT: usize = 32 * 1024 * 1024;
    if bytes.len() > LIMIT {
        return Err("卡片请求超出大小限制。".into());
    }
    let network_error = "卡片服务暂不可用，请重试。";
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut socket =
        TcpStream::connect_timeout(&address, Duration::from_secs(3)).map_err(|_| network_error)?;
    socket
        .set_read_timeout(Some(Duration::from_secs(70)))
        .map_err(|_| network_error)?;
    socket
        .set_write_timeout(Some(Duration::from_secs(15)))
        .map_err(|_| network_error)?;
    write!(socket, "POST /card HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())
        .and_then(|()| socket.write_all(&bytes)).map_err(|_| network_error)?;
    let mut response = Vec::new();
    socket
        .take((LIMIT + 4096) as u64)
        .read_to_end(&mut response)
        .map_err(|_| network_error)?;
    let start = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .filter(|offset| *offset <= 4096)
        .ok_or(network_error)?;
    if !response.starts_with(b"HTTP/1.1 200 ") || response.len() - start - 4 > LIMIT {
        return Err(network_error.into());
    }
    let reply: Value = serde_json::from_slice(&response[start + 4..]).map_err(|_| network_error)?;
    if let Some(error) = reply.get("error").and_then(Value::as_str) {
        return Err(error.into());
    }
    Ok(reply.get("value").cloned().unwrap_or(Value::Null))
}
