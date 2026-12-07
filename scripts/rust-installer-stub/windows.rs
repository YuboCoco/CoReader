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
    fn GetModuleHandleW(name: *const u16) -> Handle;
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

pub fn wait_process(pid: u32, timeout: Duration) -> io::Result<bool> {
    let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) };
    if handle.is_null() {
        let error = io::Error::last_os_error();
        return if error.raw_os_error() == Some(87) { Ok(true) } else { Err(error) };
    }
    let handle = OwnedHandle(handle);
    match unsafe { WaitForSingleObject(handle.0, timeout.as_millis() as u32) } {
        0 => Ok(true),
        258 => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::os::windows::process::CommandExt;
use std::sync::mpsc::{self, Receiver};
use std::{env, ptr};

type Word = *mut c_void;

#[link(name = "user32")]
extern "system" {
    fn DialogBoxIndirectParamW(module: Handle, template: *const u32, owner: Handle,
        handler: extern "system" fn(Handle, u32, usize, isize) -> isize, data: isize) -> isize;
    fn EndDialog(window: Handle, result: isize) -> i32;
    fn SetWindowLongPtrW(window: Handle, index: i32, value: isize) -> isize;
    fn GetWindowLongPtrW(window: Handle, index: i32) -> isize;
    fn GetDlgItem(window: Handle, id: i32) -> Handle;
    fn GetDlgItemTextW(window: Handle, id: i32, text: *mut u16, max: i32) -> u32;
    fn SetDlgItemTextW(window: Handle, id: i32, text: *const u16) -> i32;
    fn MessageBoxW(window: Handle, text: *const u16, caption: *const u16, style: u32) -> i32;
    fn IsDlgButtonChecked(window: Handle, id: i32) -> u32;
    fn CheckDlgButton(window: Handle, id: i32, state: u32) -> i32;
    fn EnableWindow(window: Handle, enabled: i32) -> i32;
    fn SendMessageW(window: Handle, message: u32, w: usize, l: isize) -> isize;
    fn SetTimer(window: Handle, id: usize, delay: u32, callback: Word) -> usize;
    fn KillTimer(window: Handle, id: usize) -> i32;
    fn SetProcessDpiAwarenessContext(context: isize) -> i32;
}

#[link(name = "comctl32")]
extern "system" { fn InitCommonControls(); }

#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(reserved: Word, flags: u32) -> i32;
    fn CoUninitialize();
    fn CoTaskMemFree(value: Word);
}

#[repr(C)]
struct BrowseInfo {
    owner: Handle, root: Word, display: *mut u16, title: *const u16,
    flags: u32, callback: Word, data: isize, image: i32,
}

#[link(name = "shell32")]
extern "system" {
    fn SHBrowseForFolderW(info: *mut BrowseInfo) -> Word;
    fn SHGetPathFromIDListEx(pidl: Word, path: *mut u16, capacity: u32, flags: u32) -> i32;
}

pub fn wide(text: impl AsRef<OsStr>) -> Vec<u16> { text.as_ref().encode_wide().chain([0]).collect() }

fn message(owner: Handle, body: &str, kind: u32) -> i32 {
    unsafe { MessageBoxW(owner, wide(body).as_ptr(), wide("CoReader").as_ptr(), kind) }
}

pub fn show_error(body: &str) { message(ptr::null_mut(), body, 0x10); }

pub fn confirm_uninstall() -> bool {
    message(ptr::null_mut(), "卸载 CoReader？这会移除程序文件和快捷方式。论文库、笔记和 %APPDATA%\\CoReader 中的用户数据将保留。", 0x24 | 0x100) == 6
}

fn folder_picker(owner: Handle) -> Option<OsString> {
    let title = wide("选择 CoReader 的安装文件夹");
    let mut display = [0u16; 260];
    let mut info = BrowseInfo { owner, root: ptr::null_mut(), display: display.as_mut_ptr(),
        title: title.as_ptr(), flags: 0x51, callback: ptr::null_mut(), data: 0, image: 0 };
    let id = unsafe { SHBrowseForFolderW(&mut info) };
    if id.is_null() { return None; }
    let mut name = [0u16; 32768];
    let result = unsafe { SHGetPathFromIDListEx(id, name.as_mut_ptr(), name.len() as u32, 0) };
    unsafe { CoTaskMemFree(id); }
    (result != 0).then(|| OsString::from_wide(&name[..name.iter().position(|n| *n == 0).unwrap_or(name.len())]))
}

const INSTALL: i32 = 1;
const CANCEL: i32 = 2;
const PATH: i32 = 101;
const BROWSE: i32 = 102;
const DESKTOP: i32 = 103;
const START_MENU: i32 = 104;
const PROGRESS: i32 = 105;
const STATUS: i32 = 106;
const DIALOG_USER: i32 = (2 * std::mem::size_of::<isize>()) as i32;

enum ControlClass { System(u16), Custom(&'static str) }

fn install_dialog(title: &str) -> Vec<u32> {
    use ControlClass::{System, Custom};
    const CHILD: u32 = 0x5000_0000;
    const TAB: u32 = 0x0001_0000;
    let mut words = vec![0x00c8, 0x80c8, 0, 0, 9, 0, 0, 303, 132, 0, 0];
    words.extend(wide(title));
    words.push(9);
    words.extend(wide("Microsoft YaHei UI"));
    let mut item = |id: i32, style: u32, rect: [u16;4], class: ControlClass, text: &str| {
        if words.len() % 2 != 0 { words.push(0); }
        let style = CHILD | style;
        words.extend([style as u16, (style >> 16) as u16, 0, 0]);
        words.extend(rect);
        words.push(id as u16);
        match class { System(atom) => words.extend([0xffff, atom]), Custom(name) => words.extend(wide(name)) }
        words.extend(wide(text));
        words.push(0);
    };
    item(-1, 0, [12, 11, 275, 10], System(0x82), "安装位置");
    item(PATH, TAB | 0x0080_0080, [12, 24, 219, 15], System(0x81), "");
    item(BROWSE, TAB, [238, 23, 53, 16], System(0x80), "浏览…");
    item(DESKTOP, TAB | 3, [12, 47, 130, 12], System(0x80), "创建桌面快捷方式");
    item(START_MENU, TAB | 3, [151, 47, 140, 12], System(0x80), "创建开始菜单快捷方式");
    item(PROGRESS, 0, [12, 67, 279, 10], Custom("msctls_progress32"), "");
    item(STATUS, 0, [12, 82, 279, 13], System(0x82), "请选择安装位置。");
    item(INSTALL, TAB | 1, [178, 106, 53, 16], System(0x80), "安装");
    item(CANCEL, TAB, [238, 106, 53, 16], System(0x80), "取消");
    if words.len() % 2 != 0 { words.push(0); }
    words.chunks_exact(2).map(|pair| pair[0] as u32 | (pair[1] as u32) << 16).collect()
}

type InstallWork = Box<dyn FnOnce(PathBuf, bool, bool, Box<dyn Fn(usize)>) -> Result<(), String> + Send>;
enum InstallMessage { Progress(usize), Finished(Result<(), String>) }
struct InstallDialog {
    target: PathBuf,
    work: Option<InstallWork>,
    receiver: Option<Receiver<InstallMessage>>,
    error: Option<String>,
}

extern "system" fn install_events(window: Handle, message_id: u32, wparam: usize, lparam: isize) -> isize {
    if message_id == 0x110 {
        let state = unsafe { &*(lparam as *const InstallDialog) };
        unsafe {
            SetWindowLongPtrW(window, DIALOG_USER, lparam);
            SetDlgItemTextW(window, PATH, wide(&state.target).as_ptr());
            CheckDlgButton(window, DESKTOP, 1);
            CheckDlgButton(window, START_MENU, 1);
        }
        return 1;
    }
    let data = unsafe { GetWindowLongPtrW(window, DIALOG_USER) };
    if data == 0 { return 0; }
    let state = unsafe { &mut *(data as *mut InstallDialog) };
    match message_id {
        0x111 if state.receiver.is_none() => match (wparam & 0xffff) as i32 {
            CANCEL => { unsafe { EndDialog(window, 0); } 1 }
            BROWSE => {
                if let Some(path) = folder_picker(window) { unsafe { SetDlgItemTextW(window, PATH, wide(path).as_ptr()); } }
                1
            }
            INSTALL => {
                let mut path = vec![0u16; 32768];
                let len = unsafe { GetDlgItemTextW(window, PATH, path.as_mut_ptr(), path.len() as i32) } as usize;
                let target = PathBuf::from(OsString::from_wide(&path[..len]));
                if !target.is_absolute() {
                    message(window, "请选择一个完整的安装路径。", 0x30);
                    return 1;
                }
                let Some(work) = state.work.take() else { return 1; };
                let desktop = unsafe { IsDlgButtonChecked(window, DESKTOP) } == 1;
                let menu = unsafe { IsDlgButtonChecked(window, START_MENU) } == 1;
                for id in [PATH, BROWSE, DESKTOP, START_MENU, INSTALL, CANCEL] {
                    unsafe { EnableWindow(GetDlgItem(window, id), 0); }
                }
                unsafe { SetDlgItemTextW(window, STATUS, wide("正在安装 CoReader…").as_ptr()); }
                let (sender, receiver) = mpsc::channel();
                let progress = sender.clone();
                state.receiver = Some(receiver);
                std::thread::spawn(move || {
                    let result = work(target, desktop, menu, Box::new(move |percent| { let _ = progress.send(InstallMessage::Progress(percent)); }));
                    let _ = sender.send(InstallMessage::Finished(result));
                });
                unsafe { SetTimer(window, 1, 40, ptr::null_mut()); }
                1
            }
            _ => 0,
        },
        0x113 => {
            if let Some(receiver) = &state.receiver {
                for event in receiver.try_iter() {
                    match event {
                        InstallMessage::Progress(percent) => unsafe { SendMessageW(GetDlgItem(window, PROGRESS), 0x402, percent, 0); },
                        InstallMessage::Finished(result) => {
                            state.error = result.err();
                            unsafe {
                                KillTimer(window, 1);
                                EndDialog(window, 1);
                            }
                            break;
                        }
                    }
                }
            }
            1
        }
        0x10 if state.receiver.is_some() => 1,
        _ => 0,
    }
}

pub fn interactive_install(target: PathBuf, version: &str, work: InstallWork) -> Result<(), String> {
    let template = install_dialog(&format!("CoReader v{version}"));
    let mut state = InstallDialog { target, work: Some(work), receiver: None, error: None };
    let code = unsafe {
        SetProcessDpiAwarenessContext(-4);
        InitCommonControls();
        let com = CoInitializeEx(ptr::null_mut(), 2);
        let code = DialogBoxIndirectParamW(GetModuleHandleW(ptr::null()), template.as_ptr(), ptr::null_mut(), install_events,
            &mut state as *mut InstallDialog as isize);
        if com >= 0 { CoUninitialize(); }
        code
    };
    if code == -1 { return Err(format!("无法打开安装窗口：{}", io::Error::last_os_error())); }
    state.error.map_or(Ok(()), Err)
}

fn test_key() -> Option<String> {
    env::var("COREADER_INSTALLER_TEST_KEY").ok().filter(|key|
        key.starts_with("CoReader-Test-") && key.bytes().all(|unit| unit.is_ascii_alphanumeric() || unit == b'-'))
}

fn uninstall_parent() -> String {
    test_key().map_or_else(
        || r"Software\Microsoft\Windows\CurrentVersion\Uninstall".to_owned(),
        |key| format!(r"Software\{key}\Uninstall"),
    )
}

const HKCU: Handle = 0x8000_0001u32 as i32 as isize as Handle;
const KEY_QUERY_VALUE: u32 = 0x0001;
const KEY_SET_VALUE: u32 = 0x0002;
const KEY_ENUMERATE_SUB_KEYS: u32 = 0x0008;
const DELETE: u32 = 0x0001_0000;

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(key: Handle, sub_key: *const u16, options: u32, access: u32, out: *mut Handle) -> i32;
    fn RegCreateKeyExW(key: Handle, sub_key: *const u16, reserved: u32, class: *mut u16, options: u32,
        access: u32, security: Word, out: *mut Handle, disposition: *mut u32) -> i32;
    fn RegSetValueExW(key: Handle, name: *const u16, reserved: u32, kind: u32, data: *const u8, size: u32) -> i32;
    fn RegDeleteTreeW(key: Handle, name: *const u16) -> i32;
    fn RegCloseKey(key: Handle) -> i32;
}

fn registration_value(name: &str) -> Option<OsString> {
    let mut value = vec![0u16; 32768];
    let mut size = (value.len() * 2) as u32;
    let status = unsafe { RegGetValueW(HKCU, wide(format!(r"{}\CoReader", uninstall_parent())).as_ptr(), wide(name).as_ptr(),
        2, ptr::null_mut(), value.as_mut_ptr().cast(), &mut size) };
    if status != 0 { return None; }
    Some(OsString::from_wide(&value[..value.iter().position(|n| *n == 0)?]))
}

fn registered_dir() -> Option<PathBuf> {
    let path = PathBuf::from(registration_value("InstallLocation")?);
    path.is_absolute().then_some(path)
}

pub fn registration() -> Option<(PathBuf, String)> {
    Some((registered_dir()?, registration_value("DisplayVersion")?.into_string().ok()?))
}

pub fn installed_dir() -> Option<PathBuf> {
    registered_dir().filter(|path| path.join("CoReader-Rust-Test.exe").is_file())
}

pub fn register_uninstall(target: &Path, version: &str) -> Result<(), String> {
    let parent_path = wide(uninstall_parent());
    let mut parent = ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(HKCU, parent_path.as_ptr(), 0, 0x0004, &mut parent) };
    let status = if status == 2 {
        unsafe { RegCreateKeyExW(HKCU, parent_path.as_ptr(), 0, ptr::null_mut(), 0, 0x0004,
            ptr::null_mut(), &mut parent, ptr::null_mut()) }
    } else { status };
    if status != 0 { return Err(format!("无法打开 Windows 卸载注册表目录（{status}）。")); }
    let mut key = ptr::null_mut();
    let open = unsafe {
        let result = RegCreateKeyExW(parent, wide("CoReader").as_ptr(), 0, ptr::null_mut(), 0, 0x0002,
            ptr::null_mut(), &mut key, ptr::null_mut());
        RegCloseKey(parent);
        result
    };
    if open != 0 { return Err(format!("无法登记 Windows 卸载项（{open}）。")); }
    let put = |name: &str, kind, data: &[u8]| {
        let result = unsafe { RegSetValueExW(key, wide(name).as_ptr(), 0, kind, data.as_ptr(), data.len() as u32) };
        if result == 0 { Ok(()) } else { Err(format!("无法登记 {name}（{result}）。")) }
    };
    let set_text = |name, value: &OsStr| {
        let encoded = wide(value);
        let bytes = unsafe { std::slice::from_raw_parts(encoded.as_ptr().cast::<u8>(), encoded.len() * 2) };
        put(name, 1, bytes)
    };
    let result = (|| {
        let mut uninstall = OsString::from("\"");
        uninstall.push(target.join("Uninstall.exe"));
        uninstall.push("\"");
        set_text("DisplayName", OsStr::new("CoReader"))?;
        set_text("DisplayVersion", OsStr::new(version))?;
        set_text("InstallLocation", target.as_os_str())?;
        set_text("DisplayIcon", target.join("CoReader-Rust-Test.exe").as_os_str())?;
        set_text("UninstallString", &uninstall)?;
        for name in ["NoModify", "NoRepair"] { put(name, 4, &1u32.to_le_bytes())?; }
        Ok(())
    })();
    unsafe { RegCloseKey(key); }
    result
}

pub fn remove_registration(target: &Path) -> Result<(), String> {
    if !registered_dir().is_some_and(|installed| installed == target) { return Ok(()); }
    let mut parent = ptr::null_mut();
    let access = DELETE | KEY_ENUMERATE_SUB_KEYS | KEY_QUERY_VALUE | KEY_SET_VALUE;
    let open = unsafe { RegOpenKeyExW(HKCU, wide(uninstall_parent()).as_ptr(), 0, access, &mut parent) };
    if open != 0 { return Err(format!("无法读取 Windows 卸载注册表目录（{open}）。")); }
    let code = unsafe {
        let result = RegDeleteTreeW(parent, wide("CoReader").as_ptr());
        RegCloseKey(parent);
        result
    };
    if code == 0 || code == 2 { Ok(()) } else { Err(format!("无法移除 Windows 卸载项（{code}）。")) }
}

fn powershell() -> Command {
    let root = PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()));
    let mut command = Command::new(root.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
    command.args(["-NoProfile", "-NonInteractive", "-Command"]).creation_flags(0x0800_0000);
    command
}

pub fn shortcuts(target: &Path, desktop: bool, menu: bool, remove: bool) -> Result<(), String> {
    if test_key().is_some() { return Ok(()); }
    let result = powershell().arg(r#"
$ErrorActionPreference = 'Stop'
$ws = New-Object -ComObject WScript.Shell
$exe = Join-Path $env:COREADER_LINK_TARGET 'CoReader-Rust-Test.exe'
foreach ($entry in @(@('Desktop',$env:COREADER_LINK_DESKTOP),@('Programs',$env:COREADER_LINK_MENU))) {
  $folder = [Environment]::GetFolderPath($entry[0])
  if (!$folder) { continue }
  $path = Join-Path $folder 'CoReader.lnk'
  if ($env:COREADER_LINK_REMOVE -eq '1' -or $entry[1] -ne '1') {
    if ((Test-Path -LiteralPath $path) -and $ws.CreateShortcut($path).TargetPath -eq $exe) { Remove-Item -LiteralPath $path }
    continue
  }
  $link = $ws.CreateShortcut($path)
  $link.TargetPath = $exe
  $link.WorkingDirectory = $env:COREADER_LINK_TARGET
  $link.Save()
}
"#).env("COREADER_LINK_TARGET", target).env("COREADER_LINK_DESKTOP", if desktop {"1"} else {"0"})
        .env("COREADER_LINK_MENU", if menu {"1"} else {"0"}).env("COREADER_LINK_REMOVE", if remove {"1"} else {"0"})
        .output().map_err(|error| error.to_string())?;
    if result.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&result.stderr).trim().into()) }
}

pub fn remove_uninstaller_after_exit(exe: &Path) -> Result<(), String> {
    powershell().arg(r#"
Wait-Process -Id ([int]$env:COREADER_UNINSTALL_PID) -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $env:COREADER_UNINSTALL_EXE -ErrorAction SilentlyContinue
$dir = [IO.Path]::GetDirectoryName($env:COREADER_UNINSTALL_EXE)
try { [IO.Directory]::Delete($dir, $false) } catch {}
"#).env("COREADER_UNINSTALL_PID", std::process::id().to_string())
        .env("COREADER_UNINSTALL_EXE", exe).current_dir(env::temp_dir())
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()
        .map(|_| ()).map_err(|error| error.to_string())
}
