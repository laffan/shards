//! Where the editor keeps its own files, and safe paths inside a project.
//!
//! The data directory holds `settings.json`, `projects.json` (the registry),
//! `usage.jsonl` (the AI spend ledger) and, by default, `projects/<slug>/`
//! for each project's git working tree. It never holds a secret: those are in
//! the OS keychain (`secrets.rs`).

use serde::{de::DeserializeOwned, Serialize};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Set once at start-up from Tauri's app data directory. `SHARDS_DATA_DIR`
/// overrides it (tests, and running two editors side by side).
pub fn init(dir: PathBuf) {
    let dir = std::env::var_os("SHARDS_DATA_DIR").map(PathBuf::from).unwrap_or(dir);
    let _ = std::fs::create_dir_all(&dir);
    let _ = DATA_DIR.set(dir);
}

pub fn data_dir() -> Result<PathBuf, String> {
    if let Some(d) = DATA_DIR.get() {
        return Ok(d.clone());
    }
    // Tests never call `init`; they set the variable instead.
    std::env::var_os("SHARDS_DATA_DIR").map(PathBuf::from).ok_or_else(|| "The data directory is not set".into())
}

pub fn read_json<T: DeserializeOwned + Default>(name: &str) -> Result<T, String> {
    let path = data_dir()?.join(name);
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{name} could not be read: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(format!("{name} could not be read: {e}")),
    }
}

pub fn write_json<T: Serialize>(name: &str, value: &T) -> Result<(), String> {
    let dir = data_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    write_atomic(&dir.join(name), text.as_bytes())
}

/// Write to a sibling temp file and rename, so a crash never leaves half a file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("{}.tmp", path.extension().and_then(|e| e.to_str()).unwrap_or("")));
    std::fs::write(&tmp, bytes).map_err(|e| format!("{}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

/// A path relative to a project root, checked: no absolute paths, no `..`, no
/// `.git`. Everything the webview asks to read or write goes through this.
pub fn safe_relative(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path.trim_start_matches("./"));
    if path.is_empty() || p.is_absolute() {
        return Err(format!("{path} is not a path inside the project"));
    }
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(part) => {
                if part == ".git" {
                    return Err("The .git folder is not editable".into());
                }
                out.push(part);
            }
            Component::CurDir => {}
            _ => return Err(format!("{path} is not a path inside the project")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("{path} is not a path inside the project"));
    }
    Ok(out)
}

/// A folder-safe slug from a project name: `My Shards!` → `my-shards`.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "project".into() } else { out.chars().take(48).collect() }
}

/// Milliseconds since the epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// A random hex string from the OS's randomness (via the std hasher's keys).
pub fn random_hex(bytes: usize) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    while out.len() < bytes * 2 {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out.truncate(bytes * 2);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_paths_stay_inside() {
        assert_eq!(safe_relative("shards/a/recipe.json").unwrap(), PathBuf::from("shards/a/recipe.json"));
        assert_eq!(safe_relative("./library/x.jpg").unwrap(), PathBuf::from("library/x.jpg"));
        for bad in ["", "/etc/passwd", "../x", "a/../../x", ".git/config", "a/.git/HEAD"] {
            assert!(safe_relative(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("My Shards!"), "my-shards");
        assert_eq!(slug("  ✶ "), "project");
        assert_eq!(slug("Été 1969 — Moon"), "t-1969-moon");
    }

    #[test]
    fn random_hex_is_hex_and_varies() {
        let a = random_hex(16);
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, random_hex(16));
    }
}
