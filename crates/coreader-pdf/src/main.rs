mod pdfium;

use std::io::{self, BufRead, Write};
use std::path::Path;

const MAX_PIXELS: u32 = 4096 * 4096;
const MAX_EDGE: u32 = 8192;

#[derive(Debug, PartialEq)]
pub struct Render {
    page: u32,
    full_width: u32,
    full_height: u32,
    rotation: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Render {
    fn parse(line: &str) -> Option<Self> {
        let mut fields = line.split_ascii_whitespace();
        let mut number = || fields.next()?.parse::<u32>().ok();
        let request = Self {
            page: number()?,
            full_width: number()?,
            full_height: number()?,
            rotation: number()?,
            x: number()?,
            y: number()?,
            width: number()?,
            height: number()?,
        };
        (fields.next().is_none()
            && request.page <= i32::MAX as u32
            && (1..=MAX_EDGE).contains(&request.full_width)
            && (1..=MAX_EDGE).contains(&request.full_height)
            && request.rotation <= 3
            && request.x.checked_add(request.width)? <= request.full_width
            && request.y.checked_add(request.height)? <= request.full_height
            && (1..=MAX_PIXELS).contains(&request.width.checked_mul(request.height)?))
        .then_some(request)
    }
}

fn run(library_path: &Path, document_path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let api = pdfium::Pdfium::open(library_path)?;
    let document = api.load(document_path)?;
    let mut output = io::BufWriter::new(io::stdout().lock());
    output.write_all(b"PDF1")?;
    output.flush()?;

    for line in io::stdin().lock().lines() {
        let line = line?;
        let pixels = Render::parse(&line).and_then(|request| document.render(&request));
        let size = pixels.as_ref().map_or(0, |image| image.len() as u32);
        output.write_all(&size.to_le_bytes())?;
        if let Some(image) = pixels {
            output.write_all(&image)?;
        }
        output.flush()?;
    }
    Ok(())
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let result = match args.as_slice() {
        [library, document] => run(Path::new(library), Path::new(document)),
        _ => Err("expected a PDFium library and a PDF path".into()),
    };
    if let Err(error) = result {
        eprintln!("PDFium worker: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::Render;

    #[test]
    fn validates_full_and_cropped_requests() {
        assert!(Render::parse("0 1200 1800 0 0 0 1200 1800").is_some());
        assert!(Render::parse("3 8000 8000 3 7990 7980 10 20").is_some());
        for invalid in [
            "0 8000 8000 0 0 0 8000 8000",
            "0 100 100 0 90 90 11 10",
            "0 100 100 4 0 0 100 100",
            "0 100 100 0 4294967295 0 20 20",
            "0 100 100 0 0 0 0 100",
            "0 100 100 0 0 0 100 100 extra",
        ] {
            assert!(Render::parse(invalid).is_none(), "{invalid}");
        }
    }
}
