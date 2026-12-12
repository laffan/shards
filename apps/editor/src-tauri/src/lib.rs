//! The editor's command surface. Every frontend call lands here and is handed
//! to one of the modules below; nothing here does work of its own beyond
//! choosing a thread and taking a lock.
//!
//! Every command that touches disk or network runs on a blocking thread:
//! libgit2, `ureq` and the AI providers are all blocking, and the webview's
//! main thread is the one that paints.
//!
//! What never crosses to the webview: API keys and the GitHub token. The
//! webview can save one (Settings) and ask whether one is saved; it cannot
//! read one back.

mod ai;
mod events;
mod github;
mod gitops;
mod http;
mod media;
mod preview;
mod projects;
mod secrets;
mod settings;
mod store;

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};

type Res<T> = Result<T, String>;

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Res<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

/// Every failure reaches the console, whichever command it came from.
fn reported<T>(source: &'static str, result: Res<T>) -> Res<T> {
    if let Err(message) = &result {
        events::error(source, message.clone());
    }
    result
}

// ── the site runtime ────────────────────────────────────────────────────────

static RUNTIME: OnceLock<Option<PathBuf>> = OnceLock::new();

/// The built site (`index.html` and `runtime/`) that is copied into projects:
/// `SHARDS_SITE_RUNTIME`, else the app's bundled copy, else (development) the
/// monorepo's `apps/site/dist`.
fn find_runtime(app: &AppHandle) -> Option<PathBuf> {
    let ok = |p: PathBuf| p.join("index.html").is_file().then_some(p);
    std::env::var_os("SHARDS_SITE_RUNTIME")
        .map(PathBuf::from)
        .and_then(ok)
        .or_else(|| app.path().resource_dir().ok().map(|d| d.join("site")).and_then(ok))
        .or_else(|| ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../site/dist")))
}

fn runtime() -> Option<&'static Path> {
    RUNTIME.get().and_then(|p| p.as_deref())
}

// ── git: who commits, one operation per project at a time ──────────────────

fn non_empty(s: String) -> Option<String> {
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// The commit author: Settings → Git, else the user's git config, else the
/// GitHub login.
fn signature() -> Res<git2::Signature<'static>> {
    let s = settings::load()?;
    let config = git2::Config::open_default().ok();
    let get = |k: &str| config.as_ref().and_then(|c| c.get_string(k).ok()).and_then(non_empty);
    let login = non_empty(s.git.github_login.clone());
    let name = non_empty(s.git.name).or_else(|| get("user.name")).or_else(|| login.clone()).unwrap_or_else(|| "Shards editor".into());
    let email = non_empty(s.git.email)
        .or_else(|| get("user.email"))
        .or_else(|| login.map(|l| format!("{l}@users.noreply.github.com")))
        .unwrap_or_else(|| "shards@localhost".into());
    git2::Signature::now(&name, &email).map_err(|e| e.message().to_string())
}

fn git_lock(id: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    map.entry(id.to_string()).or_default().clone()
}

/// Run `work` against one project's repository with its git lock held.
async fn with_repo<T: Send + 'static>(id: String, work: impl FnOnce(&Path, &git2::Repository) -> Res<T> + Send + 'static) -> Res<T> {
    blocking(move || {
        let _scope = events::scope(&id);
        let lock = git_lock(&id);
        let _guard = lock.lock().map_err(|_| "Another git operation failed part-way; restart the editor.")?;
        let root = projects::root(&id)?;
        let repo = gitops::open(&root)?;
        reported("git", work(&root, &repo))
    })
    .await
}

fn github_token() -> Option<String> {
    secrets::get("github")
}

// ── platform, settings, secrets ─────────────────────────────────────────────

#[tauri::command]
fn platform() -> &'static str {
    std::env::consts::OS
}

#[tauri::command]
async fn get_settings() -> Res<settings::Settings> {
    blocking(settings::load).await
}

#[tauri::command]
async fn save_settings(settings: settings::Settings) -> Res<()> {
    blocking(move || settings::save(&settings)).await
}

#[tauri::command]
async fn secret_status() -> Res<secrets::SecretStatus> {
    blocking(|| Ok(secrets::status())).await
}

/// Save (or, with an empty value, delete) an AI provider's key. The key goes
/// to the OS keychain and is never sent back.
#[tauri::command]
async fn set_ai_key(provider: String, key: String) -> Res<secrets::SecretStatus> {
    blocking(move || {
        if !matches!(provider.as_str(), "anthropic" | "openai") {
            return Err(format!("Unknown provider {provider}"));
        }
        secrets::set(&provider, key.trim())?;
        events::info("ai", if key.trim().is_empty() { format!("Deleted the {provider} key") } else { format!("Saved the {provider} key in the keychain") });
        Ok(secrets::status())
    })
    .await
}

#[tauri::command]
async fn check_ai_key(provider: String) -> Res<()> {
    blocking(move || reported("ai", ai::check_key(&provider))).await
}

#[tauri::command]
async fn github_sign_in(token: String) -> Res<String> {
    blocking(move || {
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err("Paste a token first".into());
        }
        let login = reported("github", github::whoami(&token))?;
        secrets::set("github", &token)?;
        let mut s = settings::load()?;
        s.git.github_login = login.clone();
        settings::save(&s)?;
        events::info("github", format!("Signed in to GitHub as {login}"));
        Ok(login)
    })
    .await
}

#[tauri::command]
async fn github_sign_out() -> Res<()> {
    blocking(|| {
        secrets::delete("github")?;
        let mut s = settings::load()?;
        s.git.github_login.clear();
        settings::save(&s)?;
        events::info("github", "Signed out of GitHub; the token was deleted from the keychain");
        Ok(())
    })
    .await
}

// ── AI ──────────────────────────────────────────────────────────────────────

#[tauri::command]
fn ai_catalog() -> Vec<ai::catalog::Model> {
    ai::catalog::models()
}

#[tauri::command]
async fn ai_usage() -> Res<ai::ledger::Summary> {
    blocking(|| Ok(ai::ledger::summary(&ai::ledger::path()?, store::now_ms()))).await
}

#[tauri::command]
async fn ai_structured(project_id: Option<String>, request: ai::StructuredRequest) -> Res<ai::StructuredReply> {
    blocking(move || {
        let _scope = project_id.as_deref().map(events::scope);
        ai::structured(project_id.as_deref(), request)
    })
    .await
}

fn raw_body(request: &Request<'_>) -> Res<Vec<u8>> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(_) => Err("Expected raw bytes".into()),
    }
}

fn header(request: &Request<'_>, name: &str) -> Option<String> {
    request.headers().get(name).and_then(|v| v.to_str().ok()).and_then(preview::percent_decode).filter(|s| !s.is_empty())
}

/// The body is a WAV file (16-bit mono, from `@shards/intake`'s `encodeWav`);
/// the project id comes in the `x-project` header.
#[tauri::command]
async fn ai_transcribe(request: Request<'_>) -> Res<ai::TranscribeReply> {
    let wav = raw_body(&request)?;
    let project = header(&request, "x-project");
    blocking(move || {
        let _scope = project.as_deref().map(events::scope);
        ai::transcribe(project.as_deref(), &wav)
    })
    .await
}

#[tauri::command]
async fn ai_embed(project_id: Option<String>, texts: Vec<String>) -> Res<ai::EmbedReply> {
    blocking(move || {
        let _scope = project_id.as_deref().map(events::scope);
        ai::embed(project_id.as_deref(), texts)
    })
    .await
}

// ── projects and files ──────────────────────────────────────────────────────

#[tauri::command]
async fn projects_list() -> Res<Vec<projects::Project>> {
    blocking(projects::list).await
}

#[tauri::command]
async fn project_create(name: String) -> Res<projects::Project> {
    blocking(move || reported("files", projects::create(&name, runtime(), &signature()?))).await
}

#[tauri::command]
async fn project_open_folder(path: String) -> Res<projects::Project> {
    blocking(move || {
        let p = reported("files", projects::open_folder(Path::new(&path)))?;
        if let Some(rt) = runtime() {
            let _ = reported("files", projects::sync_runtime(Path::new(&p.path), rt));
        }
        Ok(p)
    })
    .await
}

#[tauri::command]
async fn project_clone(url: String) -> Res<projects::Project> {
    blocking(move || reported("git", projects::clone(&url, github_token().as_deref()))).await
}

#[tauri::command]
async fn project_rename(id: String, name: String) -> Res<projects::Project> {
    blocking(move || reported("files", projects::rename(&id, &name))).await
}

#[tauri::command]
async fn project_delete(id: String, delete_files: bool) -> Res<bool> {
    blocking(move || reported("files", projects::delete(&id, delete_files))).await
}

/// Copy the editor's site runtime into the project (on open, and before a commit).
#[tauri::command]
async fn project_sync_runtime(id: String) -> Res<bool> {
    blocking(move || {
        let _scope = events::scope(&id);
        let Some(rt) = runtime() else {
            events::warn("files", "The site runtime is not bundled with this build; the project's index.html was not updated");
            return Ok(false);
        };
        reported("files", projects::sync_runtime(&projects::root(&id)?, rt))
    })
    .await
}

#[tauri::command]
async fn file_read(id: String, path: String) -> Res<Option<String>> {
    blocking(move || projects::read_text(&id, &path)).await
}

#[tauri::command]
async fn file_write(id: String, path: String, text: String) -> Res<()> {
    blocking(move || reported("files", projects::write_text(&id, &path, &text))).await
}

#[tauri::command]
async fn file_remove(id: String, path: String) -> Res<()> {
    blocking(move || reported("files", projects::remove(&id, &path))).await
}

#[tauri::command]
async fn file_list(id: String, path: String) -> Res<Vec<projects::FileEntry>> {
    blocking(move || projects::list_dir(&id, &path)).await
}

/// Copy files from disk (dropped on the window, or picked) into the library.
#[tauri::command]
async fn library_import(id: String, paths: Vec<String>) -> Res<Vec<projects::LibraryEntry>> {
    blocking(move || {
        let _scope = events::scope(&id);
        reported("files", projects::import(&id, &paths))
    })
    .await
}

/// One file, by path, with its progress reported as task `import:<token>`:
/// the webview shows a row for it as soon as it is dropped. Several run at
/// once. None when the file is not a kind a shard can show (with a warning).
#[tauri::command]
async fn library_import_one(id: String, path: String, token: String) -> Res<Option<projects::LibraryEntry>> {
    blocking(move || {
        let _scope = events::scope(&id);
        reported("files", projects::import_one(&id, &path, Some(&token)))
    })
    .await
}

/// One file's bytes (dropped from a browser, pasted): raw body, with the
/// project in `x-project` and the file name, percent-encoded, in `x-name`.
#[tauri::command]
async fn library_import_bytes(request: Request<'_>) -> Res<projects::LibraryEntry> {
    let bytes = raw_body(&request)?;
    let id = header(&request, "x-project").ok_or("No project")?;
    let name = header(&request, "x-name").unwrap_or_else(|| "file".into());
    blocking(move || {
        let _scope = events::scope(&id);
        reported("files", projects::import_bytes(&id, &name, &bytes))
    })
    .await
}

#[tauri::command]
async fn library_remove(id: String, hash: String) -> Res<()> {
    blocking(move || reported("files", projects::library_remove(&id, &hash))).await
}

// ── git and GitHub ──────────────────────────────────────────────────────────

#[tauri::command]
async fn git_status(id: String) -> Res<gitops::RepoStatus> {
    with_repo(id, |_, repo| gitops::status(repo)).await
}

#[tauri::command]
async fn git_log(id: String, limit: usize) -> Res<Vec<gitops::CommitInfo>> {
    with_repo(id, move |_, repo| gitops::log(repo, limit.clamp(1, 500))).await
}

/// Commit every change (or only `paths`), after refreshing the site runtime.
#[tauri::command]
async fn git_commit(id: String, message: String, paths: Vec<String>) -> Res<gitops::RepoStatus> {
    with_repo(id, move |root, repo| {
        if let Some(rt) = runtime() {
            projects::sync_runtime(root, rt)?;
        }
        let message = message.trim();
        if message.is_empty() {
            return Err("Write a commit message first".into());
        }
        gitops::commit(repo, &paths, message, &signature()?)?;
        gitops::status(repo)
    })
    .await
}

#[tauri::command]
async fn git_pull(id: String) -> Res<gitops::PullOutcome> {
    with_repo(id, |_, repo| gitops::pull(repo, github_token().as_deref(), &signature()?)).await
}

/// Push the current branch (normally `main`, which GitHub Pages serves).
#[tauri::command]
async fn git_push(id: String) -> Res<gitops::RepoStatus> {
    with_repo(id, |_, repo| {
        gitops::push(repo, github_token().as_deref())?;
        gitops::status(repo)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Published {
    repository: String,
    site_url: Option<String>,
    pages_error: Option<String>,
}

fn remember_site(root: &Path, repository: &str, url: Option<&str>) -> Res<()> {
    let file = root.join("shards.project.json");
    let mut v: serde_json::Value = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| serde_json::json!({}));
    v["site"] = serde_json::json!({ "repository": repository, "url": url });
    store::write_atomic(&file, (serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n").as_bytes())
}

/// Create a GitHub repository for a project that has none, push to it, and
/// turn on GitHub Pages for its `main` branch.
#[tauri::command]
async fn github_publish(id: String, name: String, private: bool) -> Res<Published> {
    with_repo(id, move |root, repo| {
        let token = github::token()?;
        if let Some(url) = gitops::remote_url(repo) {
            return Err(format!("This project already has a repository: {url}"));
        }
        let created = github::create_repo(&token, name.trim(), private, "A Shards project")?;
        gitops::set_remote(repo, &created.clone_url)?;
        if let Some(rt) = runtime() {
            projects::sync_runtime(root, rt)?;
        }
        let (owner, repo_name) = github::parse_repo_url(&created.clone_url).ok_or("GitHub returned an address that is not a repository URL")?;
        let guess = github::conventional_pages_url(&owner, &repo_name);
        remember_site(root, &created.html_url, Some(&guess))?;
        gitops::commit(repo, &[], "Publish with GitHub Pages", &signature()?)?;
        gitops::push(repo, Some(&token))?;
        let branch = gitops::current_branch(repo);
        match github::enable_pages(&token, &owner, &repo_name, &branch) {
            Ok(url) => Ok(Published { repository: created.html_url, site_url: Some(url), pages_error: None }),
            Err(e) => {
                events::warn("github", format!("The repository was created and pushed, but Pages is not on: {e}"));
                Ok(Published { repository: created.html_url, site_url: None, pages_error: Some(e) })
            }
        }
    })
    .await
}

/// Connect a project to an existing repository (https or a local path).
#[tauri::command]
async fn git_set_remote(id: String, url: String) -> Res<gitops::RepoStatus> {
    with_repo(id, move |_, repo| {
        gitops::set_remote(repo, url.trim())?;
        gitops::status(repo)
    })
    .await
}

// ── preview ─────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewInfo {
    base: String,
    project_url: String,
}

/// Where the loopback server serves this project.
#[tauri::command]
async fn preview_url(id: String) -> Res<PreviewInfo> {
    blocking(move || {
        projects::root(&id)?;
        let p = preview::get()?;
        Ok(PreviewInfo { base: p.base(), project_url: p.project_url(&id) })
    })
    .await
}

#[tauri::command]
async fn preview_show(app: AppHandle, url: String, x: f64, y: f64, w: f64, h: f64) -> Res<()> {
    #[cfg(desktop)]
    return preview::view::show(&app, &url, x, y, w, h);
    #[cfg(not(desktop))]
    {
        let _ = (app, url, x, y, w, h);
        Err("The in-app preview is not available on this device; open it in the browser".into())
    }
}

#[tauri::command]
async fn preview_bounds(app: AppHandle, x: f64, y: f64, w: f64, h: f64) -> Res<()> {
    #[cfg(desktop)]
    return preview::view::bounds(&app, x, y, w, h);
    #[cfg(not(desktop))]
    {
        let _ = (app, x, y, w, h);
        Ok(())
    }
}

#[tauri::command]
async fn preview_reload(app: AppHandle) -> Res<()> {
    #[cfg(desktop)]
    return preview::view::reload(&app);
    #[cfg(not(desktop))]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
async fn preview_hide(app: AppHandle) -> Res<()> {
    #[cfg(desktop)]
    preview::view::hide(&app);
    #[cfg(not(desktop))]
    let _ = app;
    Ok(())
}

/// Save an export (a picture or a recording) wherever the person chooses in
/// the system's save dialog: the webview never names a path itself. The body
/// is the file and `x-name` the suggested name. None when the dialog is
/// cancelled, else where it was saved.
#[tauri::command]
async fn save_export(app: AppHandle, request: Request<'_>) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let bytes = raw_body(&request)?;
    let name = header(&request, "x-name").unwrap_or_else(|| "shard".into());
    blocking(move || {
        let ext = Path::new(&name).extension().and_then(|e| e.to_str()).unwrap_or_default().to_lowercase();
        let mut dialog = app.dialog().file().set_title("Export").set_file_name(&name);
        if !ext.is_empty() {
            dialog = dialog.add_filter(ext.to_uppercase(), &[ext.as_str()]);
        }
        let Some(picked) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|e| e.to_string())?;
        let saved = std::fs::write(&path, &bytes).map_err(|e| format!("Could not save {}: {e}", path.display()));
        reported("export", saved)?;
        events::info("export", format!("Saved {}", path.display()));
        Ok(Some(path.display().to_string()))
    })
    .await
}

/// Open a web page (the preview, a published site, a repository) in the
/// system browser. Only http and https.
#[tauri::command]
async fn open_external(url: String) -> Res<()> {
    let u: tauri::Url = url.parse().map_err(|e| format!("Invalid address {url}: {e}"))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("Only web addresses open in the browser".into());
    }
    tauri_plugin_opener::open_url(u.as_str(), None::<&str>).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            store::init(app.path().app_data_dir()?);
            events::init(app.handle().clone());
            let rt = find_runtime(app.handle());
            if rt.is_none() {
                eprintln!("shards: the site runtime was not found; new projects will have no index.html until it is built (pnpm --filter @shards/site build)");
            }
            let _ = RUNTIME.set(rt);
            // Start the loopback server now so the first viewport load does not wait.
            if let Err(e) = preview::get() {
                eprintln!("shards: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            platform,
            get_settings,
            save_settings,
            secret_status,
            set_ai_key,
            check_ai_key,
            github_sign_in,
            github_sign_out,
            ai_catalog,
            ai_usage,
            ai_structured,
            ai_transcribe,
            ai_embed,
            projects_list,
            project_create,
            project_open_folder,
            project_clone,
            project_rename,
            project_delete,
            project_sync_runtime,
            file_read,
            file_write,
            file_remove,
            file_list,
            library_import,
            library_import_one,
            library_import_bytes,
            save_export,
            library_remove,
            git_status,
            git_log,
            git_commit,
            git_pull,
            git_push,
            git_set_remote,
            github_publish,
            preview_url,
            preview_show,
            preview_bounds,
            preview_reload,
            preview_hide,
            open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Shards editor");
}
