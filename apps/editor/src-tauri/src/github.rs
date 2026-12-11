//! The GitHub questions git cannot answer: whose token this is, making a
//! repository for a project, and turning on GitHub Pages for it.
//!
//! Request and error handling adapted from gitidor (`github_api.rs`).

use crate::http;
use serde::Serialize;
use serde_json::{json, Value};

const API: &str = "https://api.github.com";
const VERSION: &str = "2022-11-28";

struct Reply {
    status: u16,
    body: Value,
    text: String,
}

fn call(method: &str, token: &str, path: &str, body: Option<Value>) -> Result<Reply, String> {
    let url = format!("{API}{path}");
    let started = std::time::Instant::now();
    let auth = format!("Bearer {token}");
    let result = match (method, body) {
        ("GET", _) => http::api().get(&url).header("Accept", "application/vnd.github+json").header("X-GitHub-Api-Version", VERSION).header("Authorization", &auth).call(),
        (_, Some(b)) => http::api()
            .post(&url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", VERSION)
            .header("Authorization", &auth)
            .send_json(b),
        (_, None) => http::api().post(&url).header("Accept", "application/vnd.github+json").header("X-GitHub-Api-Version", VERSION).header("Authorization", &auth).send_empty(),
    };
    let mut response = result.map_err(|e| {
        let message = http::transport_error(&e, "GitHub");
        crate::events::warn("github", format!("{method} {path} failed: {message}"));
        message
    })?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().unwrap_or_default();
    crate::events::debug("github", format!("{method} {path} → {status} ({} ms)", started.elapsed().as_millis()));
    Ok(Reply { status, body: serde_json::from_str(&text).unwrap_or(Value::Null), text })
}

fn failure(reply: &Reply, what: &str) -> String {
    let detail = http::error_message(&reply.text);
    match reply.status {
        401 => "GitHub did not accept the saved token. It may have been revoked or expired; replace it under Settings → Git.".into(),
        403 => format!("The token is not allowed to {what}. {detail}"),
        404 => format!("GitHub could not {what}: not found, or this token cannot see it."),
        422 => format!("GitHub could not {what}: {detail}"),
        code => format!("GitHub answered {code} when asked to {what}: {detail}"),
    }
}

pub fn token() -> Result<String, String> {
    crate::secrets::get("github").ok_or_else(|| "Add a GitHub token under Settings → Git first.".into())
}

pub fn whoami(token: &str) -> Result<String, String> {
    let reply = call("GET", token, "/user", None)?;
    if reply.status != 200 {
        return Err(failure(&reply, "read your account"));
    }
    reply.body.get("login").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "GitHub did not say who that token belongs to".into())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedRepo {
    pub full_name: String,
    pub clone_url: String,
    pub html_url: String,
}

/// A new repository under the token's account. Needs a token allowed to
/// create repositories (a fine-grained token with Administration: write on
/// "All repositories", or a classic token with `repo`).
pub fn create_repo(token: &str, name: &str, private: bool, description: &str) -> Result<CreatedRepo, String> {
    let reply = call("POST", token, "/user/repos", Some(json!({ "name": name, "private": private, "description": description, "auto_init": false })))?;
    if reply.status != 201 {
        return Err(failure(&reply, &format!("create the repository {name}")));
    }
    let s = |k: &str| reply.body.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
    let repo = CreatedRepo { full_name: s("full_name"), clone_url: s("clone_url"), html_url: s("html_url") };
    crate::events::info("github", format!("Created {}", repo.full_name));
    Ok(repo)
}

/// `owner/repo` from an https GitHub URL.
pub fn parse_repo_url(url: &str) -> Option<(String, String)> {
    let rest = url.trim().strip_prefix("https://github.com/")?;
    let mut parts = rest.trim_end_matches('/').trim_end_matches(".git").splitn(3, '/');
    let owner = parts.next()?.to_string();
    let repo = parts.next()?.to_string();
    if owner.is_empty() || repo.is_empty() { None } else { Some((owner, repo)) }
}

/// Serve the repository's `main` branch root with GitHub Pages; answers the
/// site's URL. If Pages is already on, answers the URL it has.
pub fn enable_pages(token: &str, owner: &str, repo: &str, branch: &str) -> Result<String, String> {
    let path = format!("/repos/{owner}/{repo}/pages");
    let reply = call("POST", token, &path, Some(json!({ "source": { "branch": branch, "path": "/" } })))?;
    let url_of = |r: &Reply| r.body.get("html_url").and_then(Value::as_str).map(str::to_string);
    match reply.status {
        201 => {
            let url = url_of(&reply).unwrap_or_else(|| conventional_pages_url(owner, repo));
            crate::events::info("github", format!("GitHub Pages is on: {url}"));
            Ok(url)
        }
        409 => {
            let existing = call("GET", token, &path, None)?;
            Ok(url_of(&existing).unwrap_or_else(|| conventional_pages_url(owner, repo)))
        }
        _ => Err(failure(&reply, &format!("turn on GitHub Pages for {owner}/{repo} (the token needs Pages: write)"))),
    }
}

pub fn conventional_pages_url(owner: &str, repo: &str) -> String {
    if repo.eq_ignore_ascii_case(&format!("{owner}.github.io")) {
        format!("https://{}.github.io/", owner.to_lowercase())
    } else {
        format!("https://{}.github.io/{repo}/", owner.to_lowercase())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_urls() {
        assert_eq!(parse_repo_url("https://github.com/laffan/shards.git"), Some(("laffan".into(), "shards".into())));
        assert_eq!(parse_repo_url("https://github.com/laffan/shards/"), Some(("laffan".into(), "shards".into())));
        assert_eq!(parse_repo_url("git@github.com:a/b"), None);
        assert_eq!(conventional_pages_url("Laffan", "memories"), "https://laffan.github.io/memories/");
        assert_eq!(conventional_pages_url("laffan", "laffan.github.io"), "https://laffan.github.io/");
    }
}
