use serde::Deserialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

const MAX_PIXELS: u32 = 4096 * 4096;
const MAX_BYTES: usize = MAX_PIXELS as usize * 4;
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bounds {
    page: u32,
    full_width: u32,
    full_height: u32,
    rotation: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Bounds {
    fn bytes(&self) -> Result<usize, String> {
        let pixels = self.width.checked_mul(self.height).unwrap_or(0);
        if self.page > i32::MAX as u32
            || self.rotation > 3
            || self.full_width > 8192
            || self.full_height > 8192
            || !(1..=MAX_PIXELS).contains(&pixels)
            || self
                .x
                .checked_add(self.width)
                .is_none_or(|end| end > self.full_width)
            || self
                .y
                .checked_add(self.height)
                .is_none_or(|end| end > self.full_height)
        {
            return Err("PDFium 页面尺寸无效".into());
        }
        Ok(pixels as usize * 4)
    }
}

struct Worker {
    child: Child,
    input: ChildStdin,
    output: mpsc::Receiver<Vec<u8>>,
}

impl Worker {
    fn start(executable: &Path, library: &Path, paper: &Path) -> Result<Self, String> {
        let mut command = Command::new(executable);
        command
            .arg(library)
            .arg(paper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command.spawn().map_err(|_| "无法启动 PDFium 工作进程")?;
        let input = child.stdin.take().expect("piped stdin");
        let mut reader = child.stdout.take().expect("piped stdout");
        let (tx, output) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut header = [0; 4];
            if reader.read_exact(&mut header).is_err()
                || &header != b"PDF1"
                || tx.send(Vec::new()).is_err()
            {
                return;
            }
            while reader.read_exact(&mut header).is_ok() {
                let length = u32::from_le_bytes(header) as usize;
                if length > MAX_BYTES {
                    return;
                }
                let mut bytes = vec![0; length];
                if reader.read_exact(&mut bytes).is_err() || tx.send(bytes).is_err() {
                    return;
                }
            }
        });
        let worker = Self {
            child,
            input,
            output,
        };
        worker
            .output
            .recv_timeout(TIMEOUT)
            .map_err(|_| "PDFium 工作进程初始化失败")?;
        Ok(worker)
    }

    fn render(&mut self, bounds: &Bounds, expected: usize) -> Result<Vec<u8>, String> {
        writeln!(
            self.input,
            "{} {} {} {} {} {} {} {}",
            bounds.page,
            bounds.full_width,
            bounds.full_height,
            bounds.rotation,
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height
        )
        .map_err(|_| "PDFium 工作进程已退出")?;
        let result = self
            .output
            .recv_timeout(TIMEOUT)
            .map_err(|_| "PDFium 工作进程无响应")?;
        if !result.is_empty() && result.len() != expected {
            return Err("PDFium 未生成有效位图".into());
        }
        Ok(result)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Session {
    token: String,
    workers: Vec<Mutex<Option<Worker>>>,
    requests: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    closed: AtomicBool,
}

impl Session {
    fn shut_down(&self) {
        self.closed.store(true, Ordering::Release);
        for slot in &self.workers {
            if let Ok(mut worker) = slot.lock() {
                worker.take();
            }
        }
    }
}

#[derive(Default)]
pub struct Pdfium {
    next_token: AtomicU64,
    session: Mutex<Option<Arc<Session>>>,
}

impl Pdfium {
    fn active(&self, token: &str) -> Result<Arc<Session>, String> {
        self.session
            .lock()
            .map_err(|_| "PDFium 会话不可用")?
            .as_ref()
            .filter(|session| session.token == token)
            .cloned()
            .ok_or_else(|| "PDFium 会话已关闭".into())
    }

    pub fn open(&self, paper: PathBuf, worker_count: usize) -> Result<String, String> {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf));
        let executable = std::env::var_os("COREADER_PDFIUM_WORKER")
            .map(PathBuf::from)
            .or_else(|| {
                exe_dir
                    .as_ref()
                    .map(|d| d.join("runtime").join("pdfium").join("coreader-pdf.exe"))
                    .filter(|p| p.is_file())
            })
            .or_else(|| {
                exe_dir
                    .as_ref()
                    .map(|d| d.join("coreader-pdf.exe"))
                    .filter(|p| p.is_file())
            })
            .ok_or("找不到 PDFium 工作进程")?;
        let library = std::env::var_os("COREADER_PDFIUM_LIBRARY")
            .map(PathBuf::from)
            .or_else(|| {
                exe_dir
                    .as_ref()
                    .map(|d| d.join("runtime").join("pdfium").join("pdfium.dll"))
                    .filter(|p| p.is_file())
            })
            .or_else(|| {
                exe_dir
                    .as_ref()
                    .map(|d| d.join("pdfium.dll"))
                    .filter(|p| p.is_file())
            })
            .ok_or("找不到 PDFium 原生库")?;
        let mut active = self.session.lock().map_err(|_| "PDFium 会话不可用")?;
        if let Some(previous) = active.take() {
            previous.shut_down();
        }
        let workers = (0..worker_count)
            .map(|_| {
                Worker::start(&executable, &library, &paper).map(|worker| Mutex::new(Some(worker)))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let token = self.next_token.fetch_add(1, Ordering::Relaxed).to_string();
        *active = Some(Arc::new(Session {
            token: token.clone(),
            workers,
            requests: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        }));
        Ok(token)
    }

    pub fn render(
        &self,
        token: &str,
        request_id: u64,
        bounds: Bounds,
        slot: usize,
    ) -> Result<Vec<u8>, String> {
        let size = bounds.bytes()?;
        let session = self.active(token)?;
        let slot = session.workers.get(slot).ok_or("PDFium 工作进程编号无效")?;
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut requests = session.requests.lock().map_err(|_| "PDFium 队列不可用")?;
            if requests.contains_key(&request_id) {
                return Err("PDFium 队列不可用".into());
            }
            if requests.len() >= 8 {
                return Err("PDFium 队列已满".into());
            }
            requests.insert(request_id, cancelled.clone());
        }
        let result = (|| {
            let mut worker = slot.lock().map_err(|_| "PDFium 进程不可用")?;
            if cancelled.load(Ordering::Acquire) || session.closed.load(Ordering::Acquire) {
                return Err("PDFium 请求已取消".into());
            }
            let frame = worker
                .as_mut()
                .ok_or("PDFium 进程已关闭")?
                .render(&bounds, size);
            if frame.is_err() {
                *worker = None;
            }
            frame.and_then(|bytes| {
                if bytes.is_empty() {
                    Err("PDFium 无法绘制此页".into())
                } else {
                    Ok(bytes)
                }
            })
        })();
        if let Ok(mut requests) = session.requests.lock() {
            requests.remove(&request_id);
        }
        result
    }

    pub fn cancel(&self, token: &str, request_id: u64) {
        if let Ok(session) = self.active(token) {
            if let Ok(requests) = session.requests.lock() {
                if let Some(request) = requests.get(&request_id) {
                    request.store(true, Ordering::Release);
                }
            }
        }
    }

    pub fn close(&self, token: &str) {
        if let Ok(mut active) = self.session.lock() {
            if active
                .as_ref()
                .is_some_and(|session| session.token == token)
            {
                if let Some(session) = active.take() {
                    session.shut_down();
                }
            }
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut active) = self.session.lock() {
            if let Some(session) = active.take() {
                session.shut_down();
            }
        }
    }
}
