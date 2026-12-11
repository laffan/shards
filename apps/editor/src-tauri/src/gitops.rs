//! Every git operation the editor performs, through libgit2.
//!
//! Ported from gitidor (`src-tauri/src/gitops.rs`, itself drawing on
//! idlewild-editor). What carries over unchanged:
//!
//! - **Linked, not spawned.** No `git` install needed, and iPadOS (which
//!   forbids child processes) stays possible.
//! - **Full clones, never shallow.** libgit2 cannot push from a shallow clone.
//! - **Nothing rewrites history or forces anything.** Pull fast-forwards, or
//!   makes an ordinary merge commit when both sides moved and the merge is
//!   clean; otherwise it stops and names the files. Push never uses `+`.
//! - **The token reaches libgit2 through a credentials callback**
//!   (`x-access-token:<token>`), never in a URL, so never in `.git/config`.
//!
//! What is new here: `init` (a project starts as a local repository), `commit`
//! of every change at once (a shard edit touches recipe, library and analysis
//! files together), and setting the `origin` remote.

use git2::build::{CheckoutBuilder, RepoBuilder};
use git2::{AutotagOption, Cred, CredentialType, FetchOptions, ProxyOptions, PushOptions, RemoteCallbacks, Repository, Signature, Sort, Status, StatusOptions};
use serde::Serialize;
use std::cell::{Cell, RefCell};
use std::path::Path;

use crate::events::{self, size};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub path: String,
    /// `modified`, `added`, `deleted`, `renamed` or `conflicted`.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub id: String,
    pub short: String,
    pub summary: String,
    pub author: String,
    /// Milliseconds since the epoch.
    pub time: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub branch: String,
    pub head: Option<CommitInfo>,
    /// Commits here that the last-fetched remote branch does not have.
    pub ahead: usize,
    /// Commits on the last-fetched remote branch that are not here.
    pub behind: usize,
    pub has_upstream: bool,
    /// The `origin` URL, if there is one.
    pub remote: Option<String>,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PullOutcome {
    UpToDate,
    NoUpstream,
    FastForward { commits: usize },
    Merged { commits: usize },
}

fn err(e: git2::Error) -> String {
    msg(&e)
}

fn msg(e: &git2::Error) -> String {
    crate::secrets::redact(e.message())
}

// ── credentials ─────────────────────────────────────────────────────────────

/// Asked once: libgit2 calls again every time the server refuses, and a
/// callback that keeps giving the same wrong token loops forever.
fn callbacks<'a>(token: Option<&'a str>, asked: &'a Cell<u32>) -> RemoteCallbacks<'a> {
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(move |_url, _user, allowed| {
        asked.set(asked.get() + 1);
        match token {
            Some(token) if asked.get() == 1 && allowed.contains(CredentialType::USER_PASS_PLAINTEXT) => Cred::userpass_plaintext("x-access-token", token),
            Some(_) => Err(git2::Error::from_str("GitHub refused the saved token")),
            None => Err(git2::Error::from_str("This repository needs a GitHub token")),
        }
    });
    callbacks.sideband_progress(|data| {
        for line in String::from_utf8_lossy(data).split(['\r', '\n']).map(str::trim).filter(|l| !l.is_empty()) {
            if !line.contains('%') || line.ends_with("done.") {
                events::debug("git", format!("remote: {line}"));
            }
        }
        true
    });
    callbacks
}

fn proxy() -> ProxyOptions<'static> {
    let mut options = ProxyOptions::new();
    options.auto();
    options
}

/// A network failure, said in terms of what to do about it.
fn network_failure(e: &git2::Error, token: Option<&str>) -> String {
    let message = msg(e);
    let lower = message.to_ascii_lowercase();
    if lower.contains("needs a github token") {
        return "This repository is private or the address is wrong. Add a GitHub token under Settings → Git, then try again.".into();
    }
    if lower.contains("refused the saved token") || e.code() == git2::ErrorCode::Auth || lower.contains("401") {
        return "GitHub refused the saved token. It needs Contents read and write on this repository; a fine-grained token has to list it explicitly.".into();
    }
    if lower.contains("403") {
        return "GitHub refused access. The token can read this repository but not write to it.".into();
    }
    if lower.contains("404") || lower.contains("not found") {
        return if token.is_some() {
            "GitHub says that repository is not there, or this token cannot see it.".into()
        } else {
            "That repository was not found. If it is private, add a GitHub token under Settings → Git first.".into()
        };
    }
    if matches!(e.class(), git2::ErrorClass::Net | git2::ErrorClass::Ssl | git2::ErrorClass::Http) {
        return format!("Cannot reach GitHub ({message}). Your changes are safe here; try again when you are online.");
    }
    message
}

// ── open, init, clone ───────────────────────────────────────────────────────

pub fn open(path: &Path) -> Result<Repository, String> {
    Repository::open(path).map_err(|e| format!("The project's repository could not be opened: {}", err(e)))
}

/// A new repository whose first branch is `main`.
pub fn init(path: &Path) -> Result<Repository, String> {
    let mut options = git2::RepositoryInitOptions::new();
    options.initial_head("main");
    Repository::init_opts(path, &options).map_err(err)
}

pub fn clone(url: &str, dest: &Path, token: Option<&str>) -> Result<String, String> {
    events::info("git", format!("Cloning {}", url.trim_end_matches(".git")));
    let task = events::task("git", "Receiving objects", "objects");
    let bytes = Cell::new(0usize);
    let asked = Cell::new(0);
    let mut cbs = callbacks(token, &asked);
    cbs.transfer_progress(|stats| {
        task.update(stats.received_objects() as u64, stats.total_objects() as u64);
        bytes.set(stats.received_bytes());
        true
    });
    let mut fetch = FetchOptions::new();
    fetch.remote_callbacks(cbs);
    fetch.proxy_options(proxy());
    let mut builder = RepoBuilder::new();
    builder.fetch_options(fetch);
    let repo = builder.clone(url, dest).map_err(|e| {
        let _ = std::fs::remove_dir_all(dest);
        network_failure(&e, token)
    })?;
    task.finish(0, 0);
    let branch = current_branch(&repo);
    events::info("git", format!("Cloned {} on {branch}", size(bytes.get() as u64)));
    Ok(branch)
}

/// The branch HEAD names, even before its first commit.
pub fn current_branch(repo: &Repository) -> String {
    if let Ok(head) = repo.head() {
        if let Ok(name) = head.shorthand() {
            return name.to_string();
        }
    }
    repo.find_reference("HEAD")
        .ok()
        .and_then(|r| r.symbolic_target().ok().flatten().map(|t| t.trim_start_matches("refs/heads/").to_string()))
        .unwrap_or_else(|| "main".into())
}

pub fn remote_url(repo: &Repository) -> Option<String> {
    repo.find_remote("origin").ok().and_then(|r| r.url().ok().map(str::to_string))
}

/// Point `origin` at `url`, adding it if there is none.
pub fn set_remote(repo: &Repository, url: &str) -> Result<(), String> {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with('/') || url.starts_with("file://")) {
        return Err("Use the repository's https:// address".into());
    }
    if repo.find_remote("origin").is_ok() {
        repo.remote_set_url("origin", url).map_err(err)?;
    } else {
        repo.remote("origin", url).map_err(err)?;
    }
    events::info("git", format!("origin is now {url}"));
    Ok(())
}

// ── status ──────────────────────────────────────────────────────────────────

fn commit_info(commit: &git2::Commit) -> CommitInfo {
    let id = commit.id().to_string();
    CommitInfo {
        short: id[..7.min(id.len())].to_string(),
        id,
        summary: commit.summary().ok().flatten().unwrap_or_default().to_string(),
        author: commit.author().name().unwrap_or_default().to_string(),
        time: commit.time().seconds() * 1000,
    }
}

pub fn changes(repo: &Repository) -> Result<Vec<Change>, String> {
    let mut options = StatusOptions::new();
    options.include_untracked(true).recurse_untracked_dirs(true).include_ignored(false).renames_head_to_index(true);
    let statuses = repo.statuses(Some(&mut options)).map_err(err)?;
    let mut out = Vec::new();
    for entry in statuses.iter() {
        let s = entry.status();
        let Ok(path) = entry.path() else { continue };
        let kind = if s.contains(Status::CONFLICTED) {
            "conflicted"
        } else if s.intersects(Status::WT_NEW | Status::INDEX_NEW) {
            "added"
        } else if s.intersects(Status::WT_DELETED | Status::INDEX_DELETED) {
            "deleted"
        } else if s.intersects(Status::WT_RENAMED | Status::INDEX_RENAMED) {
            "renamed"
        } else if s.intersects(Status::WT_MODIFIED | Status::INDEX_MODIFIED | Status::WT_TYPECHANGE | Status::INDEX_TYPECHANGE) {
            "modified"
        } else {
            continue;
        };
        out.push(Change { path: path.to_string(), kind: kind.into() });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn count_commits(repo: &Repository, from: git2::Oid) -> usize {
    let Ok(mut walk) = repo.revwalk() else { return 0 };
    if walk.push(from).is_err() {
        return 0;
    }
    walk.take(10_000).count()
}

pub fn status(repo: &Repository) -> Result<RepoStatus, String> {
    let branch = current_branch(repo);
    let head_commit = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let upstream = repo.refname_to_id(&format!("refs/remotes/origin/{branch}")).ok();
    let (ahead, behind) = match (&head_commit, upstream) {
        (Some(local), Some(remote)) => repo.graph_ahead_behind(local.id(), remote).map_err(err)?,
        (Some(local), None) => (count_commits(repo, local.id()), 0),
        (None, _) => (0, 0),
    };
    Ok(RepoStatus {
        branch,
        head: head_commit.as_ref().map(commit_info),
        ahead,
        behind,
        has_upstream: upstream.is_some(),
        remote: remote_url(repo),
        changes: changes(repo)?,
    })
}

pub fn log(repo: &Repository, limit: usize) -> Result<Vec<CommitInfo>, String> {
    let mut walk = repo.revwalk().map_err(err)?;
    if walk.push_head().is_err() {
        return Ok(Vec::new());
    }
    walk.set_sorting(Sort::TIME).map_err(err)?;
    Ok(walk.take(limit).filter_map(|oid| oid.ok().and_then(|oid| repo.find_commit(oid).ok())).map(|c| commit_info(&c)).collect())
}

// ── commit ──────────────────────────────────────────────────────────────────

/// Commit these paths as they are on disk now (a missing path is a deletion);
/// with no paths, every change in the working tree.
pub fn commit(repo: &Repository, paths: &[String], message: &str, who: &Signature) -> Result<CommitInfo, String> {
    if message.trim().is_empty() {
        return Err("Write a commit message".into());
    }
    let paths: Vec<String> = if paths.is_empty() { changes(repo)?.into_iter().map(|c| c.path).collect() } else { paths.to_vec() };
    if paths.is_empty() {
        return Err("There are no changes to commit".into());
    }
    let workdir = repo.workdir().ok_or("This repository has no working tree")?.to_path_buf();
    let mut index = repo.index().map_err(err)?;
    for rel in &paths {
        let rel_path = crate::store::safe_relative(rel)?;
        if workdir.join(&rel_path).exists() {
            index.add_path(&rel_path).map_err(err)?;
        } else {
            index.remove_path(&rel_path).map_err(err)?;
        }
    }
    index.write().map_err(err)?;
    let tree_id = index.write_tree().map_err(err)?;
    let tree = repo.find_tree(tree_id).map_err(err)?;
    let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    if parent.as_ref().map(|p| p.tree_id()) == Some(tree_id) {
        return Err("Those files have no changes to commit".into());
    }
    let parents: Vec<&git2::Commit> = parent.iter().collect();
    let oid = repo.commit(Some("HEAD"), who, who, message.trim(), &tree, &parents).map_err(err)?;
    let info = commit_info(&repo.find_commit(oid).map_err(err)?);
    events::info("git", format!("Committed {} “{}” ({} file{})", info.short, info.summary, paths.len(), if paths.len() == 1 { "" } else { "s" }));
    Ok(info)
}

// ── network: fetch, pull, push ──────────────────────────────────────────────

pub fn fetch(repo: &Repository, branch: &str, token: Option<&str>) -> Result<(), String> {
    let mut remote = repo.find_remote("origin").map_err(|_| "This project has no GitHub repository yet. Connect one under the Push button.".to_string())?;
    let asked = Cell::new(0);
    let task = events::task("git", "Fetching", "objects");
    let mut cbs = callbacks(token, &asked);
    cbs.transfer_progress(|stats| {
        if stats.total_objects() > 0 {
            task.update(stats.received_objects() as u64, stats.total_objects() as u64);
        }
        true
    });
    let mut options = FetchOptions::new();
    options.remote_callbacks(cbs);
    options.proxy_options(proxy());
    options.download_tags(AutotagOption::None);
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    match remote.fetch(&[refspec.as_str()], Some(&mut options), None) {
        Ok(()) => Ok(()),
        // A branch made here and not pushed yet has nothing to fetch.
        Err(e) if e.message().contains("couldn't find remote ref") => Ok(()),
        Err(e) => Err(network_failure(&e, token)),
    }
}

pub fn pull(repo: &Repository, token: Option<&str>, who: &Signature) -> Result<PullOutcome, String> {
    let branch = current_branch(repo);
    fetch(repo, &branch, token)?;
    let outcome = merge_upstream(repo, &branch, who)?;
    events::info("git", match &outcome {
        PullOutcome::UpToDate => format!("{branch} is already up to date"),
        PullOutcome::NoUpstream => format!("{branch} is not on GitHub yet; nothing to pull"),
        PullOutcome::FastForward { commits } => format!("Fast-forwarded {branch} by {commits} commit{}", if *commits == 1 { "" } else { "s" }),
        PullOutcome::Merged { commits } => format!("Merged {commits} commit{} from GitHub into {branch}", if *commits == 1 { "" } else { "s" }),
    });
    Ok(outcome)
}

pub fn merge_upstream(repo: &Repository, branch: &str, who: &Signature) -> Result<PullOutcome, String> {
    let Ok(remote_ref) = repo.find_reference(&format!("refs/remotes/origin/{branch}")) else {
        return Ok(PullOutcome::NoUpstream);
    };
    let incoming = repo.reference_to_annotated_commit(&remote_ref).map_err(err)?;
    let (analysis, _) = repo.merge_analysis(&[&incoming]).map_err(err)?;
    if analysis.is_up_to_date() {
        return Ok(PullOutcome::UpToDate);
    }
    let local_head = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let local_id = local_head.as_ref().map(|c| c.id());
    let count_new = |from: git2::Oid| -> usize {
        match local_id {
            Some(local) => repo.graph_ahead_behind(from, local).map(|(a, _)| a).unwrap_or(0),
            None => count_commits(repo, from),
        }
    };
    if analysis.is_fast_forward() || analysis.is_unborn() {
        let target = incoming.id();
        let commits = count_new(target);
        let object = repo.find_object(target, None).map_err(err)?;
        repo.checkout_tree(&object, Some(CheckoutBuilder::new().safe())).map_err(|e| local_edits_conflict(repo, &e))?;
        let refname = format!("refs/heads/{branch}");
        match repo.find_reference(&refname) {
            Ok(mut r) => {
                r.set_target(target, "shards: fast-forward").map_err(err)?;
            }
            Err(_) => {
                repo.reference(&refname, target, true, "shards: fast-forward").map_err(err)?;
            }
        }
        repo.set_head(&refname).map_err(err)?;
        return Ok(PullOutcome::FastForward { commits });
    }
    let local = local_head.ok_or("The local branch has no commits to merge into")?;
    let theirs = repo.find_commit(incoming.id()).map_err(err)?;
    let mut merged = repo.merge_commits(&local, &theirs, None).map_err(err)?;
    if merged.has_conflicts() {
        let files: Vec<String> = merged
            .conflicts()
            .map_err(err)?
            .filter_map(|c| c.ok())
            .filter_map(|c| c.our.or(c.their).map(|e| String::from_utf8_lossy(&e.path).to_string()))
            .collect();
        return Err(format!(
            "Your commits and the ones on GitHub both changed {}. Nothing was changed here. Resolve it in another git client, then pull again.",
            files.join(", ")
        ));
    }
    let commits = count_new(theirs.id());
    let tree_id = merged.write_tree_to(repo).map_err(err)?;
    let tree = repo.find_tree(tree_id).map_err(err)?;
    repo.checkout_tree(tree.as_object(), Some(CheckoutBuilder::new().safe())).map_err(|e| local_edits_conflict(repo, &e))?;
    repo.commit(Some("HEAD"), who, who, &format!("Merge origin/{branch} into {branch}"), &tree, &[&local, &theirs]).map_err(err)?;
    Ok(PullOutcome::Merged { commits })
}

fn local_edits_conflict(repo: &Repository, e: &git2::Error) -> String {
    let edited: Vec<String> = changes(repo).unwrap_or_default().into_iter().map(|c| c.path).collect();
    if edited.is_empty() {
        return msg(e);
    }
    format!("Incoming changes touch files you have edited ({}). Commit your edits first, then pull again; nothing was overwritten.", edited.join(", "))
}

fn behind_message(branch: &str) -> String {
    format!("{branch} has new commits on GitHub. Pull first, then push; nothing was lost.")
}

/// Push the current branch to the same branch on `origin`, creating it there if new.
pub fn push(repo: &Repository, token: Option<&str>) -> Result<String, String> {
    let branch = current_branch(repo);
    let mut remote = repo.find_remote("origin").map_err(|_| "This project has no GitHub repository yet. Connect one first.".to_string())?;
    let rejected: RefCell<Option<String>> = RefCell::new(None);
    let asked = Cell::new(0);
    let before = repo.refname_to_id(&format!("refs/remotes/origin/{branch}")).ok();
    events::info("git", format!("Pushing {branch} to GitHub"));
    let task = events::task("git", "Sending objects", "objects");
    {
        let mut cbs = callbacks(token, &asked);
        cbs.push_transfer_progress(|current, total, _bytes| {
            if total > 0 {
                task.update(current as u64, total as u64);
            }
        });
        // A refused ref is not an error from `push`; libgit2 reports it here.
        cbs.push_update_reference(|name, status| {
            if let Some(message) = status {
                events::warn("git", format!("GitHub refused {name}: {message}"));
                *rejected.borrow_mut() = Some(message.to_string());
            }
            Ok(())
        });
        let mut options = PushOptions::new();
        options.remote_callbacks(cbs);
        options.proxy_options(proxy());
        let spec = format!("refs/heads/{branch}:refs/heads/{branch}");
        remote.push(&[spec.as_str()], Some(&mut options)).map_err(|e| {
            let message = msg(&e);
            if message.contains("non-fast-forward") || message.contains("fetch first") || message.contains("not present locally") {
                behind_message(&branch)
            } else {
                network_failure(&e, token)
            }
        })?;
    }
    if let Some(message) = rejected.into_inner() {
        return Err(if message.contains("fast-forward") || message.contains("fetch first") {
            behind_message(&branch)
        } else {
            format!("GitHub refused the push to {branch}: {message}")
        });
    }
    let head = repo.refname_to_id(&format!("refs/heads/{branch}")).map_err(err)?;
    repo.reference(&format!("refs/remotes/origin/{branch}"), head, true, "shards: push").map_err(err)?;
    task.finish(0, 0);
    let short = |oid: git2::Oid| oid.to_string()[..7].to_string();
    let line = match before {
        Some(old) if old != head => format!("Pushed {}..{} to {branch}", short(old), short(head)),
        Some(_) => format!("{branch} was already on GitHub"),
        None => format!("Pushed {branch} to GitHub as a new branch ({})", short(head)),
    };
    events::info("git", line.clone());
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn who() -> Signature<'static> {
        Signature::now("Test", "test@example.com").unwrap()
    }

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("shards-git-{}-{name}-{}", std::process::id(), crate::store::random_hex(4)));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(repo: &Repository, rel: &str, text: &str) {
        let path = repo.workdir().unwrap().join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// A bare repository standing in for GitHub, whose default branch is `main`.
    fn github(name: &str) -> std::path::PathBuf {
        let path = tmp(name);
        let mut options = git2::RepositoryInitOptions::new();
        options.bare(true).initial_head("main");
        Repository::init_opts(&path, &options).unwrap();
        path
    }

    /// A project made here, pushed to a bare "GitHub", cloned elsewhere.
    #[test]
    fn a_new_project_is_committed_pushed_and_cloned() {
        let bare = github("origin.git");
        let a = init(&tmp("a")).unwrap();
        assert_eq!(current_branch(&a), "main");
        write(&a, "shards/index.json", "{}");
        write(&a, "library/files/x.txt", "x");
        let st = status(&a).unwrap();
        assert_eq!(st.changes.len(), 2);
        assert!(st.head.is_none());
        let info = commit(&a, &[], "First shard", &who()).unwrap();
        assert_eq!(info.summary, "First shard");
        assert!(commit(&a, &[], "again", &who()).is_err());
        assert!(push(&a, None).is_err(), "no origin yet");
        set_remote(&a, bare.to_str().unwrap()).unwrap();
        push(&a, None).unwrap();
        let st = status(&a).unwrap();
        assert_eq!((st.ahead, st.behind, st.has_upstream), (0, 0, true));

        let b_dir = tmp("b");
        fs::remove_dir_all(&b_dir).unwrap();
        clone(bare.to_str().unwrap(), &b_dir, None).unwrap();
        assert_eq!(fs::read_to_string(b_dir.join("library/files/x.txt")).unwrap(), "x");

        // A deletion is committed as one.
        fs::remove_file(a.workdir().unwrap().join("library/files/x.txt")).unwrap();
        assert_eq!(status(&a).unwrap().changes, vec![Change { path: "library/files/x.txt".into(), kind: "deleted".into() }]);
        commit(&a, &[], "Remove x", &who()).unwrap();
        push(&a, None).unwrap();
        let b = open(&b_dir).unwrap();
        assert_eq!(pull(&b, None, &who()).unwrap(), PullOutcome::FastForward { commits: 1 });
        assert!(!b_dir.join("library/files/x.txt").exists());
    }

    #[test]
    fn a_push_behind_github_is_refused_and_a_clean_merge_fixes_it() {
        let bare = github("m-origin.git");
        let a = init(&tmp("m-a")).unwrap();
        write(&a, "one.txt", "1");
        commit(&a, &[], "one", &who()).unwrap();
        set_remote(&a, bare.to_str().unwrap()).unwrap();
        push(&a, None).unwrap();
        let b_dir = tmp("m-b");
        fs::remove_dir_all(&b_dir).unwrap();
        clone(bare.to_str().unwrap(), &b_dir, None).unwrap();
        let b = open(&b_dir).unwrap();

        write(&a, "from-a.txt", "a");
        commit(&a, &[], "from a", &who()).unwrap();
        push(&a, None).unwrap();
        write(&b, "from-b.txt", "b");
        commit(&b, &[], "from b", &who()).unwrap();
        let refused = push(&b, None).unwrap_err();
        assert!(refused.contains("Pull first"), "{refused}");
        assert_eq!(pull(&b, None, &who()).unwrap(), PullOutcome::Merged { commits: 1 });
        push(&b, None).unwrap();
        assert!(b_dir.join("from-a.txt").exists());
    }

    #[test]
    fn only_https_or_local_remotes() {
        let a = init(&tmp("r")).unwrap();
        assert!(set_remote(&a, "git@github.com:a/b.git").is_err());
        set_remote(&a, "https://github.com/a/b.git").unwrap();
        assert_eq!(remote_url(&a).as_deref(), Some("https://github.com/a/b.git"));
    }
}
