// Zero-crate `.env` loader matching Bun 1.5.0 semantics (fnetai/cli#655).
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
    for (k, _) in env::vars_os() {
        if let Ok(s) = k.into_string() {
            present_keys.insert(norm_key(&s));
        }
    }

    for name in existing {
        let path = Path::new(&name);
        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        let text = String::from_utf8_lossy(&bytes);
        let entries = parse_dotenv(&text);
        if entries.is_empty() {
            continue;
        }

        // First-insertion order (matching Bun's ordered map) with last-wins raw value per key.
        let mut order: Vec<String> = Vec::new();
        let mut raw_keys: HashMap<String, String> = HashMap::new();
        let mut file_map: HashMap<String, String> = HashMap::new();
        for (k, v) in entries {
            let nk = norm_key(&k);
            if !file_map.contains_key(&nk) {
                order.push(nk.clone());
            }
            raw_keys.insert(nk.clone(), k);
            file_map.insert(nk, v);
        }

        // Expand `$` references in insertion order, updating `file_map` in place after each key
        // so later entries see expanded values and earlier entries see raw values (matching Bun 1.5.0).
        for nk in &order {
            let orig_key = match raw_keys.get(nk) {
                Some(k) => k,
                None => continue,
            };
            if present_keys.contains(nk) || env::var_os(orig_key).is_some() {
                continue;
            }
            let raw = match file_map.get(nk) {
                Some(v) => v.clone(),
                None => continue,
            };
            let expanded = expand_value(&raw, &file_map, 0);
            file_map.insert(nk.clone(), expanded);
        }

        for nk in order {
            let orig_key = match raw_keys.get(&nk) {
                Some(k) => k,
                None => continue,
            };
            let val = match file_map.get(&nk) {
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
            if present_keys.contains(&nk) || env::var_os(orig_key).is_some() {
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

fn is_valid_key(k: &str) -> bool {
    !k.is_empty()
        && k.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn parse_dotenv(input: &str) -> Vec<(String, String)> {
    let without_bom = input.strip_prefix('\u{feff}').unwrap_or(input);
    let normalized = without_bom.replace("\r\n", "\n");
    let bytes = normalized.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut out: Vec<(String, String)> = Vec::new();

    while i < len {
        // Skip horizontal whitespace at start of line.
        while i < len && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i >= len {
            break;
        }
        if bytes[i] == b'\n' {
            i += 1;
            continue;
        }
        if bytes[i] == b'#' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            if i < len {
                i += 1;
            }
            continue;
        }

        // Optional `export ` prefix.
        if bytes[i..].starts_with(b"export")
            && i + 6 < len
            && (bytes[i + 6] == b' ' || bytes[i + 6] == b'\t')
        {
            i += 6;
            while i < len && (bytes[i] == b' ' || bytes[i] == b'\t') {
                i += 1;
            }
        }

        // Parse key up to `=`, `:`, or end of line.
        let key_start = i;
        while i < len && bytes[i] != b'=' && bytes[i] != b':' && bytes[i] != b'\n' {
            i += 1;
        }
        if i >= len || bytes[i] == b'\n' {
            if i < len {
                i += 1;
            }
            continue;
        }
        let key = normalized[key_start..i].trim_end_matches(|c| c == ' ' || c == '\t');
        i += 1; // skip `=` or `:`

        if !is_valid_key(key) {
            // Skip invalid entry line.
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            if i < len {
                i += 1;
            }
            continue;
        }

        // Skip horizontal whitespace after separator.
        while i < len && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }

        let value = if i < len && (bytes[i] == b'"' || bytes[i] == b'\'' || bytes[i] == b'`') {
            let quote = bytes[i];
            let start_after = i + 1;
            // Find matching closing quote anywhere later in the file.
            // For double quotes, `\"` stays escaped (does not close the string).
            let mut j = start_after;
            let mut found_close = None;
            while j < len {
                if quote == b'"' && bytes[j] == b'\\' && j + 1 < len && bytes[j + 1] == b'"' {
                    j += 2;
                    continue;
                }
                if bytes[j] == quote {
                    found_close = Some(j);
                    break;
                }
                j += 1;
            }
            if let Some(close_idx) = found_close {
                let raw_inner = &normalized[start_after..close_idx];
                // Skip past closing quote and ignore any trailing text on the same line.
                i = close_idx + 1;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
                if quote == b'"' {
                    unescape_double_quoted(raw_inner)
                } else {
                    raw_inner.to_string()
                }
            } else {
                // No closing quote anywhere later in the file: fall back to unquoted parsing
                // for this line (stop at first `#`, trim trailing spaces/tabs).
                parse_unquoted_line(&normalized, bytes, &mut i)
            }
        } else {
            parse_unquoted_line(&normalized, bytes, &mut i)
        };

        out.push((key.to_string(), value));
    }

    out
}

fn parse_unquoted_line(normalized: &str, bytes: &[u8], i: &mut usize) -> String {
    let len = bytes.len();
    let val_start = *i;
    let mut end = *i;
    let mut stop_at_hash = false;
    while *i < len && bytes[*i] != b'\n' {
        if bytes[*i] == b'#' && !stop_at_hash {
            end = *i;
            stop_at_hash = true;
        }
        *i += 1;
    }
    if !stop_at_hash {
        end = *i;
    }
    let raw_val = normalized[val_start..end].trim_end_matches(|c| c == ' ' || c == '\t');
    if *i < len {
        *i += 1;
    }
    raw_val.to_string()
}

fn unescape_double_quoted(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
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
                    // Keep backslash and following char literally (matches Bun 1.5.0 for \t, \", etc.).
                    out.push('\\');
                    i += 1;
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

fn lookup_var(name: &str, file_map: &HashMap<String, String>) -> Option<String> {
    if let Some(v) = env::var_os(name) {
        return Some(v.to_string_lossy().into_owned());
    }
    file_map.get(&norm_key(name)).cloned()
}

fn expand_value(raw: &str, file_map: &HashMap<String, String>, depth: usize) -> String {
    if depth > 16 || !raw.contains('$') {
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
        // Handle `${...}`
        if i + 1 < len && bytes[i + 1] == b'{' {
            let inner_start = i + 2;
            let mut j = inner_start;
            let mut brace_depth = 1usize;
            while j < len && brace_depth > 0 {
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
            if brace_depth == 0 {
                let inner = &raw[inner_start..j];
                if let Some(sep) = inner.find(":-") {
                    let var_name = &inner[..sep];
                    let default_expr = &inner[sep + 2..];
                    // Bun 1.5.0 treats present-but-empty values as set (does not fall back to default).
                    match lookup_var(var_name, file_map) {
                        Some(v) => out.push_str(&v),
                        None => out.push_str(&expand_value(default_expr, file_map, depth + 1)),
                    }
                } else if inner.contains('-') {
                    // `${B-C}` / `${NONE-x}` stay as written on Bun 1.5.0.
                    out.push_str(&raw[i..=j]);
                } else if !inner.is_empty() {
                    if let Some(v) = lookup_var(inner, file_map) {
                        out.push_str(&v);
                    }
                } else {
                    out.push_str(&raw[i..=j]);
                }
                i = j + 1;
                continue;
            }
        }
        // Handle bare `$1` / `$NAME`
        if i + 1 < len && bytes[i + 1].is_ascii_digit() {
            let mut j = i + 1;
            while j < len && is_ident_cont(bytes[j]) {
                j += 1;
            }
            // Bun expands `$1` to empty string.
            i = j;
            continue;
        }
        if i + 1 < len && is_ident_start(bytes[i + 1]) {
            let start = i + 1;
            let mut j = start + 1;
            while j < len && is_ident_cont(bytes[j]) {
                j += 1;
            }
            let var_name = &raw[start..j];
            if let Some(v) = lookup_var(var_name, file_map) {
                out.push_str(&v);
            }
            i = j;
            continue;
        }
        out.push('$');
        i += 1;
    }

    out
}
