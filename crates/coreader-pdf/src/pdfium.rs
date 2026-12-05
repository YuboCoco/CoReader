use crate::Render;
use std::ffi::{c_char, c_int, c_ulong, c_void, CStr};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::ptr;

type Handle = *mut c_void;
type Init = unsafe extern "system" fn();
type LoadCustom = unsafe extern "system" fn(*mut FileAccess, *const c_char) -> Handle;
type Close = unsafe extern "system" fn(Handle);
type LoadPage = unsafe extern "system" fn(Handle, c_int) -> Handle;
type CreateBitmap = unsafe extern "system" fn(c_int, c_int, c_int, Handle, c_int) -> Handle;
type FillBitmap = unsafe extern "system" fn(Handle, c_int, c_int, c_int, c_int, u32) -> c_int;
type RenderBitmap =
    unsafe extern "system" fn(Handle, Handle, c_int, c_int, c_int, c_int, c_int, c_int);

const BITMAP_BGRA: c_int = 4;
const RENDER_FLAGS: c_int = 0x01 | 0x10; // Annotations and RGBA byte order.

#[repr(C)]
struct FileAccess {
    length: c_ulong,
    read: unsafe extern "C" fn(Handle, c_ulong, *mut u8, c_ulong) -> c_int,
    parameter: Handle,
}

struct Source {
    file: File,
    size: u64,
}

unsafe extern "C" fn read_block(
    parameter: Handle,
    offset: c_ulong,
    buffer: *mut u8,
    size: c_ulong,
) -> c_int {
    let source = &mut *parameter.cast::<Source>();
    let offset = offset as u64;
    let length = size as usize;
    if buffer.is_null()
        || length == 0
        || length > isize::MAX as usize
        || offset
            .checked_add(length as u64)
            .is_none_or(|end| end > source.size)
    {
        return 0;
    }
    if source.file.seek(SeekFrom::Start(offset)).is_err() {
        return 0;
    }
    let mut chunk = [0u8; 64 * 1024];
    let mut read = 0;
    while read < length {
        let count = chunk.len().min(length - read);
        if source.file.read_exact(&mut chunk[..count]).is_err() {
            return 0;
        }
        ptr::copy_nonoverlapping(chunk.as_ptr(), buffer.add(read), count);
        read += count;
    }
    1
}

pub struct Pdfium {
    _library: Library,
    destroy: Init,
    load_custom: LoadCustom,
    close_document: Close,
    load_page: LoadPage,
    close_page: Close,
    create_bitmap: CreateBitmap,
    fill_bitmap: FillBitmap,
    render_bitmap: RenderBitmap,
    destroy_bitmap: Close,
}

impl Pdfium {
    pub fn open(path: &Path) -> Result<Self, &'static str> {
        let library = Library::open(path)?;
        // Each symbol is paired with the public PDFium header signature. The library
        // remains loaded until after every document and the SDK have been closed.
        macro_rules! symbol {
            ($name:literal, $signature:ty) => {{
                let name = CStr::from_bytes_with_nul(concat!($name, "\0").as_bytes()).unwrap();
                let address = library
                    .symbol(name)
                    .ok_or(concat!("missing PDFium symbol ", $name))?;
                unsafe { std::mem::transmute::<Handle, $signature>(address) }
            }};
        }
        let init = symbol!("FPDF_InitLibrary", Init);
        let api = Self {
            destroy: symbol!("FPDF_DestroyLibrary", Init),
            load_custom: symbol!("FPDF_LoadCustomDocument", LoadCustom),
            close_document: symbol!("FPDF_CloseDocument", Close),
            load_page: symbol!("FPDF_LoadPage", LoadPage),
            close_page: symbol!("FPDF_ClosePage", Close),
            create_bitmap: symbol!("FPDFBitmap_CreateEx", CreateBitmap),
            fill_bitmap: symbol!("FPDFBitmap_FillRect", FillBitmap),
            render_bitmap: symbol!("FPDF_RenderPageBitmap", RenderBitmap),
            destroy_bitmap: symbol!("FPDFBitmap_Destroy", Close),
            _library: library,
        };
        unsafe { init() };
        Ok(api)
    }

    pub fn load(&self, path: &Path) -> Result<Document<'_>, Box<dyn std::error::Error>> {
        let file = File::open(path)?;
        let size = file.metadata()?.len();
        let mut source = Box::new(Source { file, size });
        let mut access = Box::new(FileAccess {
            length: c_ulong::try_from(size)?,
            read: read_block,
            parameter: std::ptr::from_mut(source.as_mut()).cast(),
        });
        let handle = unsafe { (self.load_custom)(access.as_mut(), ptr::null()) };
        if handle.is_null() {
            return Err("cannot open PDF".into());
        }
        Ok(Document {
            api: self,
            handle,
            _access: access,
            _source: source,
        })
    }
}

impl Drop for Pdfium {
    fn drop(&mut self) {
        unsafe { (self.destroy)() };
    }
}

pub struct Document<'a> {
    api: &'a Pdfium,
    handle: Handle,
    _access: Box<FileAccess>,
    _source: Box<Source>,
}

impl Document<'_> {
    pub fn render(&self, request: &Render) -> Option<Vec<u8>> {
        let api = self.api;
        let width = request.width as c_int;
        let height = request.height as c_int;
        let page = unsafe { (api.load_page)(self.handle, request.page as c_int) };
        if page.is_null() {
            return None;
        }
        let mut pixels = vec![0; (width * height * 4) as usize];
        unsafe {
            let bitmap = (api.create_bitmap)(
                width,
                height,
                BITMAP_BGRA,
                pixels.as_mut_ptr().cast(),
                width * 4,
            );
            let mut rendered = false;
            if !bitmap.is_null() {
                if (api.fill_bitmap)(bitmap, 0, 0, width, height, 0xFFFFFFFF) != 0 {
                    (api.render_bitmap)(
                        bitmap,
                        page,
                        -(request.x as c_int),
                        -(request.y as c_int),
                        request.full_width as c_int,
                        request.full_height as c_int,
                        request.rotation as c_int,
                        RENDER_FLAGS,
                    );
                    rendered = true;
                }
                (api.destroy_bitmap)(bitmap);
            }
            (api.close_page)(page);
            rendered.then_some(pixels)
        }
    }
}

impl Drop for Document<'_> {
    fn drop(&mut self) {
        unsafe { (self.api.close_document)(self.handle) };
    }
}

struct Library(Handle);

#[cfg(windows)]
mod loader {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(path: *const u16, file: Handle, flags: u32) -> Handle;
        fn GetProcAddress(library: Handle, symbol: *const c_char) -> Handle;
        fn FreeLibrary(library: Handle) -> c_int;
    }

    impl Library {
        pub fn open(path: &Path) -> Result<Self, &'static str> {
            let path = path
                .canonicalize()
                .map_err(|_| "PDFium library unavailable")?;
            let wide_path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
            let handle = unsafe { LoadLibraryExW(wide_path.as_ptr(), ptr::null_mut(), 0x1100) };
            (!handle.is_null())
                .then_some(Self(handle))
                .ok_or("cannot load PDFium library")
        }

        pub fn symbol(&self, name: &CStr) -> Option<Handle> {
            let address = unsafe { GetProcAddress(self.0, name.as_ptr()) };
            (!address.is_null()).then_some(address)
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FreeLibrary(self.0) };
            }
        }
    }
}

#[cfg(unix)]
mod loader {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    extern "C" {
        fn dlopen(path: *const c_char, flags: c_int) -> Handle;
        fn dlsym(library: Handle, symbol: *const c_char) -> Handle;
        fn dlclose(library: Handle) -> c_int;
    }

    impl Library {
        pub fn open(path: &Path) -> Result<Self, &'static str> {
            let path = path
                .canonicalize()
                .map_err(|_| "PDFium library unavailable")?;
            let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| "invalid path")?;
            let handle = unsafe { dlopen(path.as_ptr(), 2) };
            (!handle.is_null())
                .then_some(Self(handle))
                .ok_or("cannot load PDFium library")
        }

        pub fn symbol(&self, name: &CStr) -> Option<Handle> {
            let address = unsafe { dlsym(self.0, name.as_ptr()) };
            (!address.is_null()).then_some(address)
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { dlclose(self.0) };
            }
        }
    }
}
