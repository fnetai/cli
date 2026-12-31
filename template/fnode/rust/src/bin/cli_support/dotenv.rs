// Zero-crate `.env` loader following Bun 1.5.0 `env_loader.rs` behavior (fnetai/cli#655).
// Called once at the very start of `fn main()`, before any thread exists.
// Never prints any file path, line, key, or value in logs or errors.

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::Path;

pub(crate) fn load_dotenv() {
    let mode = detect_mode();
    let mut files: Vec<String> = Vec::with_capacity(4);
    files.push(format!(".env.{mode}.local"));
    if mode != "test" {
        files.push(".env.local".to_string());
    }
    files.push(format!(".env.{mode}"));
    files.push(".env".to_string());

    let existing: Vec<String> = files
        .into_iter()
        .filter(|name| fs::metadata(Path::new(name)).map(|m| m.is_file()).unwrap_or(false))
        .collect();
    if existing.is_empty() {
        return;
    }

    // Snapshot keys already provided by the process before any file is applied
    // (first-wins precedence; case-insensitive on Windows).
    let mut present_keys: HashSet<String> = HashSet::new();
    let mut lookup_map: HashMap<String, String> = HashMap::new();
    for (k, v) in env::vars_os() {
        if let Ok(s) = k.into_string() {
            let nk = norm_key(&s);
            present_keys.insert(nk.clone());
            lookup_map.insert(nk, v.to_string_lossy().into_owned());
        }
    }

    for name in existing {
        let bytes = match fs::read(Path::new(&name)) {
            Ok(b) => b,
            Err(_) => continue,
        };
        let text = String::from_utf8_lossy(&bytes);
        let entries = parse_dotenv(&text);
        if entries.is_empty() {
            continue;
        }

        // Track first-insertion order and last-wins raw value per key for this file.
        let mut order: Vec<String> = Vec::new();
        let mut raw_keys: HashMap<String, String> = HashMap::new();
        let mut file_seen: HashSet<String> = HashSet::new();
        let mut file_raw: HashMap<String, String> = HashMap::new();
        for (k, v) in entries {
            let nk = norm_key(&k);
            if file_seen.insert(nk.clone()) {
                order.push(nk.clone());
            }
            raw_keys.insert(nk.clone(), k);
            file_raw.insert(nk, v);
        }

        // Make this file's raw values visible during same-file expansion without overriding
        // values already present from the process or stronger files.
        for nk in &order {
            if !present_keys.contains(nk) {
                if let Some(raw) = file_raw.get(nk) {
                    lookup_map.insert(nk.clone(), raw.clone());
                }
            }
        }

        // Expand values in first-insertion order, updating `lookup_map` in place so later keys
        // see expanded values while earlier keys saw raw values (matching Bun 1.5.0).
        for nk in &order {
            if present_keys.contains(nk) {
                continue;
            }
            let orig_key = match raw_keys.get(nk) {
                Some(k) => k,
                None => continue,
            };
            if env::var_os(orig_key).is_some() {
                present_keys.insert(nk.clone());
                continue;
            }
            let raw = match file_raw.get(nk) {
                Some(v) => v,
                None => continue,
            };
            let expanded = expand_value(raw, &lookup_map, 0);
            lookup_map.insert(nk.clone(), expanded);
        }

        for nk in order {
            if present_keys.contains(&nk) {
                continue;
            }
            let orig_key = match raw_keys.get(&nk) {
                Some(k) => k,
                None => continue,
            };
            let val = match lookup_map.get(&nk) {
                Some(v) => v,
                None => continue,
            };
            if orig_key.is_empty() || orig_key.contains('=') || orig_key.contains('\0') {
                continue;
            }
            if val.contains('\0') {
                // First-wins: block weaker files from supplying a key shadowed by a NUL value.
                present_keys.insert(nk);
                continue;
            }
            if env::var_os(orig_key).is_some() {
                present_keys.insert(nk);
                continue;
            }
            #[allow(unused_unsafe)]
            unsafe {
                env::set_var(orig_key, val);
            }
            present_keys.insert(nk);
        }
    }
}

fn norm_key(k: &str) -> String {
    if cfg!(windows) {
        k.to_ascii_uppercase()
    } else {
        k.to_string()
    }
}

fn detect_mode() -> &'static str {
    let raw = match env::var_os("BUN_ENV") {
        Some(v) => v,
        None => match env::var_os("NODE_ENV") {
            Some(v) => v,
            None => return "development",
        },
    };
    match raw.to_str() {
        Some("production") => "production",
        Some("test") => "test",
        _ => "development",
    }
}

fn is_blank(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\x0b' | b'\x0c' | b'\n' | b'\r')
}

fn is_hblank(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\x0b' | b'\x0c')
}

fn is_eol(b: u8) -> bool {
    b == b'\n' || b == b'\r'
}

fn is_valid_key(k: &str) -> bool {
    !k.is_empty()
        && k.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn skip_to_after_eol(bytes: &[u8], i: &mut usize) {
    let len = bytes.len();
    while *i < len && !is_eol(bytes[*i]) {
        *i += 1;
    }
    if *i < len {
        if bytes[*i] == b'\r' && *i + 1 < len && bytes[*i + 1] == b'\n' {
            *i += 2;
        } else {
            *i += 1;
        }
    }
}

fn parse_dotenv(input: &str) -> Vec<(String, String)> {
    let text = input.strip_prefix('\u{feff}').unwrap_or(input);
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut out: Vec<(String, String)> = Vec::new();

    while i < len {
        while i < len && is_blank(bytes[i]) {
            i += 1;
        }
        if i >= len {
            break;
        }
        if bytes[i] == b'#' {
            skip_to_after_eol(bytes, &mut i);
            continue;
        }

        // Optional `export` prefix followed by a blank; if the next token is a separator,
        // `export` itself is the key name.
        let mut line_start = i;
        if bytes[i..].starts_with(b"export") && i + 6 < len && is_blank(bytes[i + 6]) {
            let mut after_export = i + 6;
            while after_export < len && is_hblank(bytes[after_export]) {
                after_export += 1;
            }
            if after_export < len
                && !is_eol(bytes[after_export])
                && bytes[after_export] != b'='
                && !(bytes[after_export] == b':'
                    && after_export + 1 < len
                    && is_blank(bytes[after_export + 1]))
            {
                line_start = after_export;
            }
        }
        i = line_start;

        // Parse key up to `=`, `:`, CR, or LF.
        let key_start = i;
        while i < len && bytes[i] != b'=' && bytes[i] != b':' && !is_eol(bytes[i]) {
            i += 1;
        }
        if i >= len || is_eol(bytes[i]) {
            skip_to_after_eol(bytes, &mut i);
            continue;
        }
        let sep = bytes[i];
        let key = text[key_start..i].trim_end_matches(|c: char| matches!(c, ' ' | '\t' | '\x0b' | '\x0c'));
        if !is_valid_key(key) {
            skip_to_after_eol(bytes, &mut i);
            continue;
        }

        if sep == b':' {
            // `:` counts as a separator only when followed by a blank (including CR/LF),
            // and consumes that single blank.
            if i + 1 >= len || !is_blank(bytes[i + 1]) {
                skip_to_after_eol(bytes, &mut i);
                continue;
            }
            i += 2; // skip `:` and the following blank
        } else {
            i += 1; // skip `=`
        }

        let after_sep = i;
        // Skip all blanks (including CR/LF) only to check for an opening quote.
        let mut qpos = after_sep;
        while qpos < len && is_blank(bytes[qpos]) {
            qpos += 1;
        }

        let value = if qpos < len && matches!(bytes[qpos], b'"' | b'\'' | b'`') {
            let quote = bytes[qpos];
            if let Some(close_idx) = find_closing_quote(bytes, qpos + 1, quote) {
                let raw_inner = &text[qpos + 1..close_idx];
                i = close_idx + 1;
                skip_to_after_eol(bytes, &mut i);
                normalize_quoted_value(raw_inner, quote == b'"')
            } else {
                // No closing quote found: restart right behind the separator as unquoted.
                i = after_sep;
                parse_unquoted_value(text, bytes, &mut i)
            }
        } else {
            i = after_sep;
            parse_unquoted_value(text, bytes, &mut i)
        };

        out.push((key.to_string(), value));
    }

    out
}

fn find_closing_quote(bytes: &[u8], start: usize, quote: u8) -> Option<usize> {
    let len = bytes.len();
    let mut j = start;
    while j < len {
        // In all three quote kinds, `\` escapes the next byte as a pair while scanning.
        if bytes[j] == b'\\' && j + 1 < len {
            j += 2;
            continue;
        }
        if bytes[j] == quote {
            return Some(j);
        }
        j += 1;
    }
    None
}

fn normalize_quoted_value(s: &str, is_double: bool) -> String {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;
    while i < len {
        if bytes[i] == b'\r' {
            if i + 1 < len && bytes[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
            out.push('\n');
            continue;
        }
        if is_double && bytes[i] == b'\\' && i + 1 < len {
            match bytes[i + 1] {
                b'n' => {
                    out.push('\n');
                    i += 2;
                    continue;
                }
                b'r' => {
                    out.push('\r');
                    i += 2;
                    continue;
                }
                _ => {
                    // Preserve backslash + next char literally.
                    out.push('\\');
                    let ch = s[i + 1..].chars().next().unwrap();
                    out.push(ch);
                    i += 1 + ch.len_utf8();
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_unquoted_value(text: &str, bytes: &[u8], i: &mut usize) -> String {
    let len = bytes.len();
    while *i < len && is_hblank(bytes[*i]) {
        *i += 1;
    }
    let val_start = *i;
    let mut end = *i;
    let mut saw_hash = false;
    while *i < len && !is_eol(bytes[*i]) {
        if bytes[*i] == b'#' && !saw_hash {
            end = *i;
            saw_hash = true;
        }
        *i += 1;
    }
    if !saw_hash {
        end = *i;
    }
    let val = text[val_start..end]
        .trim_end_matches(|c: char| matches!(c, ' ' | '\t' | '\x0b' | '\x0c'))
        .to_string();
    skip_to_after_eol(bytes, i);
    val
}

fn expand_value(raw: &str, lookup_map: &HashMap<String, String>, depth: usize) -> String {
    if raw.len() <= 1 || !raw.contains('$') {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'\\' && i + 1 < len && bytes[i + 1] == b'$' {
            out.push('$');
            i += 2;
            continue;
        }
        if bytes[i] != b'$' {
            let ch = raw[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        // `${...}`
        if i + 1 < len && bytes[i + 1] == b'{' {
            let inner_start = i + 2;
            let mut j = inner_start;
            let mut brace_depth = 1usize;
            while j < len && brace_depth > 0 {
                if bytes[j] == b'\\' && j + 1 < len {
                    j += 2;
                    continue;
                }
                if bytes[j] == b'$' && j + 1 < len && bytes[j + 1] == b'{' {
                    brace_depth += 1;
                    j += 2;
                    continue;
                }
                if bytes[j] == b'}' {
                    brace_depth -= 1;
                    if brace_depth == 0 {
                        break;
                    }
                }
                j += 1;
            }
            if brace_depth != 0 {
                // No closing `}`: keep the remainder verbatim.
                out.push_str(&raw[i..]);
                break;
            }
            let inner = &raw[inner_start..j];
            let ib = inner.as_bytes();
            let mut n = 0;
            while n < ib.len() && is_ident_char(ib[n]) {
                n += 1;
            }
            let name = &inner[..n];
            let rest = &inner[n..];
            if rest.is_empty() {
                if !name.is_empty() {
                    if let Some(v) = lookup_map.get(&norm_key(name)) {
                        out.push_str(v);
                    }
                }
            } else if let Some(default_expr) = rest.strip_prefix(":-") {
                match lookup_map.get(&norm_key(name)) {
                    Some(v) => out.push_str(v),
                    None if depth < 200 => {
                        out.push_str(&expand_value(default_expr, lookup_map, depth + 1));
                    }
                    None => out.push_str(default_expr),
                }
            } else {
                out.push_str(&raw[i..=j]);
            }
            i = j + 1;
            continue;
        }
        // Bare `$NAME` (longest run of ASCII letters, digits, `_`).
        let start = i + 1;
        let mut j = start;
        while j < len && is_ident_char(bytes[j]) {
            j += 1;
        }
        if j > start {
            let name = &raw[start..j];
            if let Some(v) = lookup_map.get(&norm_key(name)) {
                out.push_str(v);
            }
            i = j;
            continue;
        }
        out.push('$');
        i += 1;
    }

    out
}
