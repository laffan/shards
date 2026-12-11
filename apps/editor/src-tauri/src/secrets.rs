//! The GitHub token and the AI keys, in the OS keychain.
//!
//! macOS Keychain, Windows Credential Manager, or the kernel keyring on Linux
//! (which lasts for the login session only; a Secret Service backend is the
//! better choice there and is a feature flag away). One entry per secret,
//! service `app.shards.editor`.
//!
//! **No secret ever crosses the IPC boundary.** The webview learns whether
//! each one is set, and for GitHub whose it is; every call that needs one is
//! made from Rust. Values read once are cached in memory so the keychain is
//! not asked again on every request (macOS may prompt on each read of an
//! item made by a differently signed build).
//!
//! `SHARDS_SECRETS=memory` keeps secrets in memory only, for tests and for
//! machines without a keychain.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

const SERVICE: &str = "app.shards.editor";

/// Every secret the editor holds.
pub const NAMES: [&str; 3] = ["github", "anthropic", "openai"];

fn cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn memory_only() -> bool {
    std::env::var("SHARDS_SECRETS").is_ok_and(|v| v == "memory")
}

fn check(name: &str) -> Result<(), String> {
    if NAMES.contains(&name) { Ok(()) } else { Err(format!("Unknown secret {name}")) }
}

fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, name).map_err(|e| format!("The keychain is not available: {e}"))
}

/// The secret, or `None` when it is not set.
pub fn get(name: &str) -> Option<String> {
    if check(name).is_err() {
        return None;
    }
    if let Some(v) = cache().lock().ok().and_then(|c| c.get(name).cloned()) {
        return v;
    }
    let value = if memory_only() {
        None
    } else {
        match entry(name).and_then(|e| e.get_password().map_err(|e| e.to_string())) {
            Ok(v) if !v.is_empty() => Some(v),
            _ => None,
        }
    };
    if let Ok(mut c) = cache().lock() {
        c.insert(name.to_string(), value.clone());
    }
    value
}

pub fn set(name: &str, value: &str) -> Result<(), String> {
    check(name)?;
    let value = value.trim();
    if value.is_empty() {
        return delete(name);
    }
    if !memory_only() {
        entry(name)?.set_password(value).map_err(|e| format!("The keychain refused to save it: {e}"))?;
    }
    if let Ok(mut c) = cache().lock() {
        c.insert(name.to_string(), Some(value.to_string()));
    }
    Ok(())
}

pub fn delete(name: &str) -> Result<(), String> {
    check(name)?;
    if !memory_only() {
        match entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(format!("The keychain refused to remove it: {e}")),
        }
    }
    if let Ok(mut c) = cache().lock() {
        c.insert(name.to_string(), None);
    }
    Ok(())
}

/// What the webview may know: which secrets are set.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretStatus {
    pub github: bool,
    pub anthropic: bool,
    pub openai: bool,
}

pub fn status() -> SecretStatus {
    SecretStatus { github: get("github").is_some(), anthropic: get("anthropic").is_some(), openai: get("openai").is_some() }
}

/// Replace every cached secret in text that is about to be shown. An HTTP
/// error can echo a header and libgit2 can quote a remote; nothing here should
/// put a secret in either, but a message that reaches the screen is checked.
pub fn redact(text: &str) -> String {
    let mut out = text.to_string();
    if let Ok(c) = cache().lock() {
        for secret in c.values().flatten() {
            if secret.len() >= 8 {
                out = out.replace(secret.as_str(), "••••");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_sets_reads_redacts_and_deletes() {
        std::env::set_var("SHARDS_SECRETS", "memory");
        assert!(set("nope", "x").is_err());
        set("openai", "  sk-test-1234567890  ").unwrap();
        assert_eq!(get("openai").as_deref(), Some("sk-test-1234567890"));
        assert!(status().openai);
        assert_eq!(redact("bad key sk-test-1234567890 here"), "bad key •••• here");
        delete("openai").unwrap();
        assert_eq!(get("openai"), None);
        set("openai", "").unwrap();
        assert_eq!(get("openai"), None);
    }
}
