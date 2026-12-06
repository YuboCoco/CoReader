use std::ffi::{c_void, OsString};
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;
use std::time::Duration;

type Handle = *mut c_void;
const INVALID_HANDLE: Handle = -1isize as Handle;

#[repr(C)]
struct ProcessEntry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
    fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
    fn WaitForSingleObject(handle: Handle, timeout: u32) -> u32;
    fn CloseHandle(handle: Handle) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegGetValueW(key: Handle, sub_key: *const u16, value: *const u16, flags: u32,
        kind: *mut u32, data: *mut c_void, size: *mut u32) -> i32;
}

pub fn inno_installations() -> impl Iterator<Item = PathBuf> {
    let uninstall_key: Vec<u16> = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{38B9F851-B695-4857-BB32-06F6F7D2168B}_is1"
        .encode_utf16().chain([0]).collect();
    let name: Vec<u16> = "Inno Setup: App Path".encode_utf16().chain([0]).collect();
    [0x8000_0001u32, 0x8000_0002].into_iter().flat_map(|key| {
        [0, 0x0001_0000, 0x0002_0000].into_iter().map(move |view| (key, view))
    }).filter_map(move |(key, view)| {
        let mut value = vec![0u16; 32_768];
        let mut size = (value.len() * 2) as u32;
        let status = unsafe { RegGetValueW(key as i32 as isize as Handle, uninstall_key.as_ptr(), name.as_ptr(),
            0x6 | view, std::ptr::null_mut(), value.as_mut_ptr().cast(), &mut size) };
        if status != 0 { return None; }
        let len = value.iter().position(|unit| *unit == 0)?;
        Some(PathBuf::from(OsString::from_wide(&value[..len])).join("CoReader.exe"))
    })
}

struct OwnedHandle(Handle);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn parent_id() -> Option<u32> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(0x0000_0002, 0) };
    if snapshot == INVALID_HANDLE {
        return None;
    }
    let snapshot = OwnedHandle(snapshot);
    let mut entry: ProcessEntry = unsafe { std::mem::zeroed() };
    entry.size = std::mem::size_of::<ProcessEntry>() as u32;
    let mut present = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while present != 0 {
        if entry.pid == std::process::id() {
            return Some(entry.parent);
        }
        present = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    None
}

pub struct ParentProcess {
    handle: OwnedHandle,
    pub exe: PathBuf,
}

impl ParentProcess {
    pub fn current() -> Option<Self> {
        let handle = unsafe { OpenProcess(0x0010_1000, 0, parent_id()?) };
        if handle.is_null() {
            return None;
        }
        let handle = OwnedHandle(handle);
        let mut name = vec![0u16; 32_768];
        let mut len = name.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle.0, 0, name.as_mut_ptr(), &mut len) } == 0 {
            return None;
        }
        let exe = PathBuf::from(OsString::from_wide(&name[..len as usize]));
        Some(Self { handle, exe })
    }

    pub fn wait(&self, timeout: Duration) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(self.handle.0, timeout.as_millis() as u32) } {
            0 => Ok(true),
            258 => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }
}
