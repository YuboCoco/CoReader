use serde_json::{json, Map, Value};
use std::collections::HashSet;

const INVALID: &str = "笔记内容或格式无效。";
const BLOCKS: &[&str] = &[
    "paragraph",
    "heading",
    "horizontalRule",
    "codeBlock",
    "bulletList",
    "orderedList",
    "noteImage",
];
const MARKS: &[&str] = &[
    "bold",
    "italic",
    "underline",
    "subscript",
    "superscript",
    "textStyle",
    "code",
    "link",
];
const COLORS: &[&str] = &["#b43b43", "#965019", "#167747", "#2568b9", "#7752ab"];
const BACKGROUNDS: &[&str] = &["#fff1a8", "#ffdcb8", "#ccefd6", "#d3e8ff", "#eadcff"];
const SIZES: &[&str] = &["12px", "14px", "16px", "18px", "20px", "24px", "28px"];
const ALIGNMENTS: &[&str] = &["left", "center", "right", "justify"];
const LINE_HEIGHTS: &[&str] = &["1", "1.15", "1.5", "2", "2.5", "3"];
const NUMBERING: &[&str] = &["1", "a", "A", "i", "I"];

pub fn whitespace(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}

pub fn clip(value: &str, units: usize) -> &str {
    let mut remaining = units;
    for (index, character) in value.char_indices() {
        let Some(next) = remaining.checked_sub(character.len_utf16()) else {
            return &value[..index];
        };
        remaining = next;
    }
    value
}

pub fn image_id(id: &str) -> bool {
    id.split_once('.').is_some_and(|(digest, ext)| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            && matches!(ext, "png" | "jpg" | "webp" | "gif")
    })
}

pub fn image_ids(body: &Value) -> HashSet<&str> {
    fn visit<'a>(value: &'a Value, ids: &mut HashSet<&'a str>) {
        if value["type"] == "noteImage" {
            if let Some(id) = value["attrs"]["id"].as_str().filter(|id| image_id(id)) {
                ids.insert(id);
            }
        }
        if let Some(children) = value["content"].as_array() {
            for child in children { visit(child, ids); }
        }
    }
    let mut ids = HashSet::new();
    visit(body, &mut ids);
    ids
}

pub fn validate(document: &Value) -> Result<(Value, String), &'static str> {
    if document.to_string().encode_utf16().count() > 512_000 {
        return Err(INVALID);
    }
    let mut validator = Validator {
        count: 0,
        preview: String::new(),
    };
    let body = validator.node(document, &["doc"], 0, "")?;
    let preview = validator
        .preview
        .split(whitespace)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    Ok((body, clip(&preview, 160).to_owned()))
}

fn string_attr(value: &Value, options: &[&str]) -> Result<Value, &'static str> {
    if value.is_null() || value.as_str().is_some_and(|value| options.contains(&value)) {
        Ok(value.clone())
    } else {
        Err(INVALID)
    }
}

fn int_attr(value: &Value, default: u64, lower: u64, upper: u64) -> Result<u64, &'static str> {
    if value.is_null() {
        return Ok(default);
    }
    value
        .as_u64()
        .filter(|value| (lower..=upper).contains(value))
        .ok_or(INVALID)
}

struct Validator {
    count: usize,
    preview: String,
}

impl Validator {
    fn node(
        &mut self,
        value: &Value,
        allowed: &[&str],
        depth: u8,
        parent: &str,
    ) -> Result<Value, &'static str> {
        self.count += 1;
        let kind = value["type"]
            .as_str()
            .filter(|kind| allowed.contains(kind))
            .ok_or(INVALID)?;
        if depth > 16 || self.count > 8_000 {
            return Err(INVALID);
        }
        if kind == "text" {
            return self.text(value, parent);
        }
        let mut result = json!({ "type": kind });
        let attrs = Self::attrs(kind, &value["attrs"])?;
        if !attrs.is_empty() {
            result["attrs"] = Value::Object(attrs);
        }
        if kind == "noteImage" {
            self.preview.push(' ');
            self.preview.push_str(result["attrs"]["alt"].as_str().filter(|alt| !alt.is_empty()).unwrap_or("图片"));
            self.preview.push(' ');
        }
        if let Some(content) = value.get("content") {
            let allowed: &[&str] = match kind {
                "doc" | "listItem" => BLOCKS,
                "paragraph" | "heading" => &["text", "hardBreak", "noteImage"],
                "codeBlock" => &["text"],
                "bulletList" | "orderedList" => &["listItem"],
                _ => return Err(INVALID),
            };
            let clean = content
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .map(|child| self.node(child, allowed, depth + 1, kind))
                .collect::<Result<Vec<_>, _>>()?;
            result["content"] = Value::Array(clean);
        }
        if matches!(kind, "doc" | "bulletList" | "orderedList" | "listItem")
            && result["content"].as_array().is_none_or(Vec::is_empty)
        {
            return Err(INVALID);
        }
        if kind == "listItem" && result["content"][0]["type"] != "paragraph" {
            return Err(INVALID);
        }
        if matches!(
            kind,
            "paragraph" | "heading" | "horizontalRule" | "codeBlock" | "hardBreak"
        ) {
            self.preview.push(' ');
        }
        Ok(result)
    }

    fn text(&mut self, value: &Value, parent: &str) -> Result<Value, &'static str> {
        let text = value["text"]
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or(INVALID)?;
        self.preview.push_str(text);
        let mut result = json!({ "type": "text", "text": text });
        if let Some(marks) = value.get("marks") {
            let marks = marks
                .as_array()
                .filter(|marks| marks.len() <= MARKS.len())
                .ok_or(INVALID)?;
            if parent == "codeBlock" && !marks.is_empty() {
                return Err(INVALID);
            }
            let mut seen = HashSet::new();
            let mut clean = Vec::with_capacity(marks.len());
            for mark in marks {
                let kind = mark["type"]
                    .as_str()
                    .filter(|kind| MARKS.contains(kind) && seen.insert(*kind))
                    .ok_or(INVALID)?;
                let mut result = json!({ "type": kind });
                if kind == "link" {
                    let href = mark["attrs"]["href"].as_str()
                        .filter(|href| href.encode_utf16().count() <= 2048 && !href.chars().any(char::is_control))
                        .and_then(|href| url::Url::parse(href).ok())
                        .filter(|href| matches!(href.scheme(), "http" | "https")
                            && href.username().is_empty() && href.password().is_none())
                        .ok_or(INVALID)?;
                    result["attrs"] = json!({ "href": href.as_str() });
                }
                if kind == "textStyle" {
                    let attrs = &mark["attrs"];
                    let size = if attrs["fontSize"] == "" {
                        &Value::Null
                    } else {
                        &attrs["fontSize"]
                    };
                    result["attrs"] = json!({
                        "color": string_attr(&attrs["color"], COLORS)?,
                        "fontSize": string_attr(size, SIZES)?,
                    });
                    if !attrs["backgroundColor"].is_null() {
                        result["attrs"]["backgroundColor"] =
                            string_attr(&attrs["backgroundColor"], BACKGROUNDS)?;
                    }
                }
                clean.push(result);
            }
            if seen.contains("subscript") && seen.contains("superscript") {
                return Err(INVALID);
            }
            result["marks"] = Value::Array(clean);
        }
        Ok(result)
    }

    fn attrs(kind: &str, source: &Value) -> Result<Map<String, Value>, &'static str> {
        let mut attrs = Map::new();
        if kind == "noteImage" {
            let id = source["id"].as_str().filter(|id| image_id(id)).ok_or(INVALID)?;
            let alt = if source["alt"].is_null() { "" } else { source["alt"].as_str().ok_or(INVALID)? };
            attrs.insert("id".into(), id.into());
            attrs.insert("alt".into(), clip(alt, 200).into());
            if !source["width"].is_null() {
                attrs.insert("width".into(), int_attr(&source["width"], 320, 32, 4096)?.into());
            }
        }
        if matches!(kind, "paragraph" | "heading") {
            if kind == "heading" {
                attrs.insert("level".into(), int_attr(&source["level"], 1, 1, 6)?.into());
            }
            for (key, choices) in [("textAlign", ALIGNMENTS), ("lineHeight", LINE_HEIGHTS)] {
                if !source[key].is_null() {
                    attrs.insert(key.into(), string_attr(&source[key], choices)?);
                }
            }
            let indent = int_attr(&source["indent"], 0, 0, 6)?;
            if indent > 0 {
                attrs.insert("indent".into(), indent.into());
            }
        }
        if kind == "codeBlock" {
            if let Some(language) = source["language"].as_str().filter(|language| {
                (1..=40).contains(&language.len())
                    && language
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_+.#-".contains(&byte))
            }) {
                attrs.insert("language".into(), language.into());
            }
        }
        if kind == "orderedList" {
            attrs.insert(
                "start".into(),
                int_attr(&source["start"], 1, 1, 100_000)?.into(),
            );
            if !source["type"].is_null() && source["type"] != "1" {
                attrs.insert("type".into(), string_attr(&source["type"], NUMBERING)?);
            }
        }
        Ok(attrs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_inline_image_width_and_text() {
        let mut doc = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"前"},
            {"type":"noteImage","attrs":{"id":format!("{}.png", "a".repeat(64)),"alt":"图","width":210}},
            {"type":"text","text":"后"}
        ]}]});
        let (clean, preview) = validate(&doc).unwrap();
        assert_eq!(clean["content"][0]["content"][1]["attrs"]["width"], 210);
        assert_eq!(preview, "前 图 后");
        doc["content"][0]["content"][1]["attrs"]["width"] = json!(4097);
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn validates_existing_attributes_and_rejects_unsupported_content() {
        let note = json!({"type":"doc","content":[
            {"type":"heading","attrs":{"level":2,"indent":0},"content":[{"type":"text","text":"研究","marks":[
                {"type":"textStyle","attrs":{"color":"#2568b9","fontSize":"","backgroundColor":"#fff1a8"}}
            ]}]},
            {"type":"orderedList","attrs":{"start":3,"type":"i"},"content":[{"type":"listItem","content":[
                {"type":"paragraph","attrs":{"lineHeight":"1.5","textAlign":"center","indent":1},"content":[{"type":"text","text":"结论"}]}
            ]}]}
        ]});
        let (clean, preview) = validate(&note).unwrap();
        assert_eq!(preview, "研究 结论");
        assert_eq!(clean["content"][0]["attrs"], json!({"level":2}));
        assert_eq!(
            clean["content"][0]["content"][0]["marks"][0]["attrs"],
            json!({"color":"#2568b9","fontSize":null,"backgroundColor":"#fff1a8"})
        );
        assert_eq!(clean["content"][1]["attrs"], json!({"start":3,"type":"i"}));
        let invalid = json!({"type":"doc","content":[{"type":"script"}]});
        assert!(validate(&invalid).is_err());
        let invalid = json!({"type":"doc","content":[{"type":"paragraph","attrs":{"indent":7}}]});
        assert!(validate(&invalid).is_err());
    }
}
