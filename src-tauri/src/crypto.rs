use base64::{engine::general_purpose::STANDARD, Engine};

pub fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::fill(&mut buf).map_err(|_| "无法生成安全随机数。".to_string())?;
    Ok(buf)
}

pub fn random_hex(bytes_len: usize) -> Result<String, String> {
    let bytes = random_bytes(bytes_len)?;
    Ok(hex_encode(&bytes))
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(windows)]
pub fn protect_secret(plaintext: &str) -> Result<String, String> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let bytes = plaintext.as_bytes();
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            ptr::null(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("无法使用系统安全存储加密凭据。".into());
    }
    let encrypted = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let encoded = format!("dpapi:{}", STANDARD.encode(encrypted));
    unsafe {
        LocalFree(output.pbData as *mut _);
    }
    Ok(encoded)
}

#[cfg(windows)]
pub fn unprotect_secret(encoded: &str) -> Result<String, String> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let raw_b64 = encoded.strip_prefix("dpapi:").unwrap_or(encoded);
    let data = STANDARD
        .decode(raw_b64)
        .map_err(|_| "凭据格式无效，请重新填写。".to_string())?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("无法解密本机安全存储中的凭据，请重新填写或重新登录。".into());
    }
    let plain = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let result = String::from_utf8(plain.to_vec())
        .map_err(|_| "凭据编码无效。".to_string());
    unsafe {
        LocalFree(output.pbData as *mut _);
    }
    result
}

#[cfg(not(windows))]
pub fn protect_secret(plaintext: &str) -> Result<String, String> {
    Ok(format!("plain:{}", STANDARD.encode(plaintext.as_bytes())))
}

#[cfg(not(windows))]
pub fn unprotect_secret(encoded: &str) -> Result<String, String> {
    let raw = encoded.strip_prefix("plain:").unwrap_or(encoded);
    let bytes = STANDARD.decode(raw).map_err(|_| "凭据格式无效。".to_string())?;
    String::from_utf8(bytes).map_err(|_| "凭据编码无效。".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_and_constant_time_eq() {
        let secret = "sk-test-secret-12345-中文";
        let enc = protect_secret(secret).unwrap();
        assert_ne!(enc, secret);
        assert!(enc.starts_with("dpapi:") || enc.starts_with("plain:"));
        let dec = unprotect_secret(&enc).unwrap();
        assert_eq!(dec, secret);
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
    }
}
