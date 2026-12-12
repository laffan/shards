//! Projects (shard networks) and the files inside them.
//!
//! A project is a git repository laid out as a publishable site:
//!
//! ```text
//! index.html, runtime/        the site runtime, copied from the editor's build
//! .nojekyll                   GitHub Pages serves files as they are
//! shards.project.json         name and editor state
//! shards/index.json           the shards, in order
//! shards/<id>/recipe.json     one shard each
//! library/index.json          every imported file: name, kind, size, hash
//! library/files/<hash16>.<ext>
//! library/analysis/<hash16>.json
//! library/graph.json
//! ```
//!
//! The registry (`projects.json` in the data directory) only lists where each
//! project is; everything about a project lives in its repository.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::store::{self, safe_relative};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: i64,
}

const REGISTRY: &str = "projects.json";

pub fn list() -> Result<Vec<Project>, String> {
    store::read_json(REGISTRY)
}

fn save(list: &[Project]) -> Result<(), String> {
    store::write_json(REGISTRY, &list)
}

pub fn get(id: &str) -> Result<Project, String> {
    list()?.into_iter().find(|p| p.id == id).ok_or_else(|| format!("There is no project {id}"))
}

pub fn root(id: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(get(id)?.path);
    if !p.is_dir() {
        return Err(format!("The project's folder is missing: {}", p.display()));
    }
    Ok(p)
}

fn projects_dir() -> Result<PathBuf, String> {
    Ok(store::data_dir()?.join("projects"))
}

fn unique_dir(base: &Path, slug: &str) -> PathBuf {
    let mut dir = base.join(slug);
    let mut n = 2;
    while dir.exists() {
        dir = base.join(format!("{slug}-{n}"));
        n += 1;
    }
    dir
}

fn register(name: &str, path: &Path) -> Result<Project, String> {
    let mut all = list()?;
    if let Some(existing) = all.iter().find(|p| Path::new(&p.path) == path) {
        return Ok(existing.clone());
    }
    let project = Project {
        id: format!("{}-{}", store::slug(name).chars().take(24).collect::<String>(), store::random_hex(3)),
        name: name.trim().to_string(),
        path: path.to_string_lossy().into_owned(),
        created_at: store::now_ms(),
    };
    all.push(project.clone());
    save(&all)?;
    Ok(project)
}

// ── scaffold ────────────────────────────────────────────────────────────────

const GITIGNORE: &str = ".DS_Store\nThumbs.db\nnode_modules/\n*.tmp\n";

fn readme(name: &str) -> String {
    format!(
        "# {name}\n\nA network of shards, made with the Shards editor. Open `index.html` through a web server (or GitHub Pages) to see them.\n\n- `shards/`: one recipe per shard (see the recipe schema in the Shards repository)\n- `library/`: the media the shards are made of, and what intake learned about each file\n- `index.html`, `runtime/`: the viewer, copied from the editor; do not edit\n"
    )
}

/// Write each scaffold file that is not there yet. Never overwrites.
pub fn scaffold(root: &Path, name: &str) -> Result<(), String> {
    let files: [(&str, String); 6] = [
        (".gitignore", GITIGNORE.into()),
        (".nojekyll", String::new()),
        ("README.md", readme(name)),
        ("shards.project.json", serde_json::to_string_pretty(&serde_json::json!({ "schema": "shards.project/1", "name": name, "editor": {} })).unwrap() + "\n"),
        ("shards/index.json", serde_json::to_string_pretty(&serde_json::json!({ "schema": "shards.index/1", "shards": [] })).unwrap() + "\n"),
        ("library/index.json", serde_json::to_string_pretty(&serde_json::json!({ "schema": LIBRARY_SCHEMA, "files": [] })).unwrap() + "\n"),
    ];
    for (rel, text) in files {
        let path = root.join(rel);
        if !path.exists() {
            store::write_atomic(&path, text.as_bytes())?;
        }
    }
    for dir in ["library/files", "library/analysis"] {
        std::fs::create_dir_all(root.join(dir)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Copy the site runtime (index.html and runtime/) into the project, replacing
/// the previous copy. A `runtime/` folder the editor did not write is left alone.
pub fn sync_runtime(root: &Path, runtime: &Path) -> Result<bool, String> {
    let index = runtime.join("index.html");
    if !index.is_file() || !runtime.join("runtime").is_dir() {
        crate::events::warn("files", format!("The site runtime is missing from {}; the project will not open in a browser until it is there", runtime.display()));
        return Ok(false);
    }
    let dest = root.join("runtime");
    let marker = dest.join(".shards-runtime");
    if dest.exists() && !marker.exists() {
        return Err("The project has a runtime/ folder the editor did not make; rename it so the site runtime can be copied in.".into());
    }
    if dest.exists() {
        std::fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(&runtime.join("runtime"), &dest)?;
    std::fs::write(&marker, "Copied by the Shards editor; replaced on every sync.\n").map_err(|e| e.to_string())?;
    std::fs::copy(&index, root.join("index.html")).map_err(|e| e.to_string())?;
    Ok(true)
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    let Ok(entries) = std::fs::read_dir(from) else { return Ok(()) };
    for entry in entries.flatten() {
        let path = entry.path();
        let target = to.join(entry.file_name());
        if path.is_dir() {
            copy_dir(&path, &target)?;
        } else {
            std::fs::copy(&path, &target).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// ── create, open, clone, rename, delete ─────────────────────────────────────

pub fn create(name: &str, runtime: Option<&Path>, who: &git2::Signature) -> Result<Project, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Give the project a name".into());
    }
    let dir = unique_dir(&projects_dir()?, &store::slug(name));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let repo = crate::gitops::init(&dir)?;
    scaffold(&dir, name)?;
    if let Some(rt) = runtime {
        sync_runtime(&dir, rt)?;
    }
    crate::gitops::commit(&repo, &[], &format!("Start {name}"), who)?;
    let project = register(name, &dir)?;
    crate::events::info("files", format!("Created project {name} in {}", dir.display()));
    Ok(project)
}

/// Add a folder that is already on disk; makes it a repository and fills in
/// the scaffold if it is not one yet.
pub fn open_folder(path: &Path) -> Result<Project, String> {
    if !path.is_dir() {
        return Err(format!("{} is not a folder", path.display()));
    }
    if git2::Repository::open(path).is_err() {
        crate::gitops::init(path)?;
    }
    let name = read_project_name(path).unwrap_or_else(|| path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Project".into()));
    scaffold(path, &name)?;
    register(&name, path)
}

pub fn clone(url: &str, token: Option<&str>) -> Result<Project, String> {
    let repo_name = url.trim().trim_end_matches('/').trim_end_matches(".git").rsplit('/').next().unwrap_or("project").to_string();
    let dir = unique_dir(&projects_dir()?, &store::slug(&repo_name));
    std::fs::create_dir_all(dir.parent().unwrap()).map_err(|e| e.to_string())?;
    crate::gitops::clone(url, &dir, token)?;
    let name = read_project_name(&dir).unwrap_or(repo_name);
    scaffold(&dir, &name)?;
    register(&name, &dir)
}

fn read_project_name(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("shards.project.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("name").and_then(|n| n.as_str()).map(str::to_string)
}

pub fn rename(id: &str, name: &str) -> Result<Project, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("A project needs a name".into());
    }
    let mut all = list()?;
    let project = all.iter_mut().find(|p| p.id == id).ok_or_else(|| format!("There is no project {id}"))?;
    project.name = name.to_string();
    let out = project.clone();
    // The name also lives in the repository, so the site and other clones see it.
    let file = Path::new(&out.path).join("shards.project.json");
    if let Ok(text) = std::fs::read_to_string(&file) {
        if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&text) {
            v["name"] = serde_json::Value::String(name.to_string());
            store::write_atomic(&file, (serde_json::to_string_pretty(&v).unwrap() + "\n").as_bytes())?;
        }
    }
    save(&all)?;
    Ok(out)
}

/// Remove a project from the list. With `delete_files`, also delete its folder,
/// but only a folder inside the editor's own projects directory; a folder
/// opened from elsewhere is never deleted from here.
pub fn delete(id: &str, delete_files: bool) -> Result<bool, String> {
    let mut all = list()?;
    let Some(index) = all.iter().position(|p| p.id == id) else { return Err(format!("There is no project {id}")) };
    let project = all.remove(index);
    save(&all)?;
    let path = PathBuf::from(&project.path);
    let inside = path.canonicalize().ok().zip(projects_dir()?.canonicalize().ok()).is_some_and(|(p, base)| p.starts_with(&base) && p != base);
    if delete_files && inside {
        std::fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
        crate::events::info("files", format!("Deleted project {} and its folder", project.name));
        return Ok(true);
    }
    crate::events::info("files", format!("Removed {} from the list; its folder is still at {}", project.name, path.display()));
    Ok(false)
}

// ── files ───────────────────────────────────────────────────────────────────

pub fn read_text(id: &str, rel: &str) -> Result<Option<String>, String> {
    let path = root(id)?.join(safe_relative(rel)?);
    match std::fs::read_to_string(&path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{rel}: {e}")),
    }
}

pub fn write_text(id: &str, rel: &str, text: &str) -> Result<(), String> {
    store::write_atomic(&root(id)?.join(safe_relative(rel)?), text.as_bytes())
}

pub fn remove(id: &str, rel: &str) -> Result<(), String> {
    let path = root(id)?.join(safe_relative(rel)?);
    if path.is_dir() {
        std::fs::remove_dir_all(&path).map_err(|e| format!("{rel}: {e}"))
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("{rel}: {e}"))
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub dir: bool,
}

pub fn list_dir(id: &str, rel: &str) -> Result<Vec<FileEntry>, String> {
    let base = root(id)?;
    let dir = if rel.is_empty() || rel == "." { base.clone() } else { base.join(safe_relative(rel)?) };
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(out) };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let meta = e.metadata().map_err(|e| e.to_string())?;
        let path = if rel.is_empty() || rel == "." { name } else { format!("{}/{name}", rel.trim_end_matches('/')) };
        out.push(FileEntry { path, size: meta.len(), dir: meta.is_dir() });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

// ── library ─────────────────────────────────────────────────────────────────

pub const LIBRARY_SCHEMA: &str = "shards.library/1";
const LIBRARY_INDEX: &str = "library/index.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    /// sha256 of the file as it was imported, hex. (A video re-encoded on
    /// import keeps its original's hash, so importing it again finds it.)
    pub hash: String,
    /// The original file name.
    pub name: String,
    /// `text`, `photo`, `video`, `audio` or `model`.
    pub kind: String,
    pub ext: String,
    pub size: u64,
    /// `library/files/<hash16>.<ext>`; `.mp4` for a re-encoded video.
    pub path: String,
    pub added_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryIndex {
    pub schema: String,
    pub files: Vec<LibraryEntry>,
}

/// The media kind of a file from its extension; `None` for anything the
/// shards cannot show. Mirrors `kindOfFile` in `@shards/core`.
pub fn kind_of(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "txt" | "md" | "markdown" | "rtf" => "text",
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "avif" | "heic" => "photo",
        "mp4" | "m4v" | "mov" | "webm" => "video",
        "mp3" | "wav" | "m4a" | "aac" | "ogg" | "flac" => "audio",
        "glb" | "gltf" | "fbx" => "model",
        _ => return None,
    })
}

fn read_library(root: &Path) -> Result<LibraryIndex, String> {
    match std::fs::read_to_string(root.join(LIBRARY_INDEX)) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("library/index.json could not be read: {e}")),
        Err(_) => Ok(LibraryIndex { schema: LIBRARY_SCHEMA.into(), files: Vec::new() }),
    }
}

fn write_library(root: &Path, index: &LibraryIndex) -> Result<(), String> {
    store::write_atomic(&root.join(LIBRARY_INDEX), (serde_json::to_string_pretty(index).unwrap() + "\n").as_bytes())
}

fn hash_file(path: &Path, mut progress: impl FnMut(u64, u64)) -> Result<(String, u64), String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        size += n as u64;
        hasher.update(&buf[..n]);
        progress(size, total);
    }
    Ok((hex(&hasher.finalize()), size))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn add_entry(root: &Path, index: &mut LibraryIndex, hash: String, name: &str, ext: &str, size: u64, write: impl FnOnce(&Path) -> Result<(), String>) -> Result<LibraryEntry, String> {
    if let Some(existing) = index.files.iter().find(|f| f.hash == hash) {
        return Ok(existing.clone());
    }
    let kind = kind_of(ext).ok_or_else(|| format!("{name}: .{ext} files cannot be shown in a shard"))?;
    let rel = format!("library/files/{}.{ext}", &hash[..16]);
    let dest = root.join(&rel);
    if !dest.exists() {
        write(&dest)?;
    }
    let entry = LibraryEntry { hash, name: name.to_string(), kind: kind.into(), ext: ext.into(), size, path: rel, added_at: store::now_ms() };
    index.files.push(entry.clone());
    Ok(entry)
}

fn ext_of(name: &str) -> String {
    Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Serialises reading and writing `library/index.json`: files are imported
/// side by side, and the slow parts (hashing, copying, re-encoding) happen
/// outside it.
static LIBRARY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn library_lock() -> std::sync::MutexGuard<'static, ()> {
    LIBRARY_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Copy files into the library, named by content hash. A file already there
/// (same bytes) is not copied again. Answers one entry per file, in order;
/// files that cannot be shown are reported and skipped.
pub fn import(id: &str, paths: &[String]) -> Result<Vec<LibraryEntry>, String> {
    let task = crate::events::task("files", "Importing", "files");
    let mut out = Vec::new();
    for (i, p) in paths.iter().enumerate() {
        task.update(i as u64, paths.len() as u64);
        if let Some(entry) = import_one(id, p, None)? {
            out.push(entry);
        }
    }
    task.finish(paths.len() as u64, paths.len() as u64);
    Ok(out)
}

/// Import one file. With a `token`, its progress (reading, re-encoding,
/// copying) is reported as task `import:<token>`, so the webview can show it
/// under the file's name. None, with a warning, for a kind of file a shard
/// cannot show.
pub fn import_one(id: &str, path: &str, token: Option<&str>) -> Result<Option<LibraryEntry>, String> {
    let root = root(id)?;
    let tag = token.map(|t| format!("import:{t}"));
    let stage = |label: String, unit: &'static str, step: &'static str| {
        let task = crate::events::task("files", label, unit);
        match &tag {
            Some(t) => task.tagged(t, step),
            None => task,
        }
    };
    let source = PathBuf::from(path);
    let name = source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = ext_of(&name);
    let Some(kind) = kind_of(&ext) else {
        crate::events::warn("files", format!("Skipped {name}: .{ext} files cannot be shown in a shard"));
        return Ok(None);
    };

    let reading = stage(format!("Reading {name}"), "bytes", "Reading");
    let (hash, size) = hash_file(&source, |done, total| reading.update(done, total))?;
    reading.finish(size, size);
    drop(reading);
    let known = {
        let _lock = library_lock();
        read_library(&root)?.files.into_iter().find(|f| f.hash == hash)
    };
    if let Some(entry) = known {
        return Ok(Some(entry));
    }

    // The file goes beside its final place first, under a name of its own,
    // so two imports of the same file never write the same temporary file.
    let dir = root.join("library/files");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let unique = format!("{}-{}", &hash[..16], NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let reencoded = if kind == "video" { reencode(&dir, &source, &unique, &name, &stage) } else { None };
    let (temp, stored_ext, stored_size) = match reencoded {
        Some((temp, new_size)) => (temp, "mp4".to_string(), new_size),
        None => {
            let temp = dir.join(format!(".import-{unique}.{ext}"));
            let copying = stage(format!("Copying {name}"), "", "Copying");
            copying.update(0, 0);
            std::fs::copy(&source, &temp).map_err(|e| {
                let _ = std::fs::remove_file(&temp);
                format!("{name}: {e}")
            })?;
            copying.finish(1, 1);
            (temp, ext.clone(), size)
        }
    };

    let _lock = library_lock();
    let mut index = read_library(&root)?;
    let before = index.files.len();
    let entry = add_entry(&root, &mut index, hash, &name, &stored_ext, stored_size, |dest| std::fs::rename(&temp, dest).map_err(|e| format!("{name}: {e}")));
    let _ = std::fs::remove_file(&temp);
    let entry = entry?;
    if index.files.len() > before {
        write_library(&root, &index)?;
        let stored = if entry.size != size { format!(", {} after re-encoding", crate::events::size(entry.size)) } else { String::new() };
        crate::events::info("files", format!("Added {name} ({}{stored}) to the library", crate::events::size(size)));
    }
    Ok(Some(entry))
}

/// Re-encode a video for the library (see `media`), into a temporary file
/// beside where it will go. None, with a warning, where ffmpeg is missing or
/// fails: the caller then imports the file as it is.
fn reencode(dir: &Path, source: &Path, unique: &str, name: &str, stage: &dyn Fn(String, &'static str, &'static str) -> crate::events::Task) -> Option<(PathBuf, u64)> {
    let Some(ff) = crate::media::ffmpeg() else {
        static WARNED: std::sync::Once = std::sync::Once::new();
        WARNED.call_once(|| {
            crate::events::warn("files", "ffmpeg was not found, so videos are imported at their full size. Install it (for example `brew install ffmpeg`) and they will be made smaller.");
        });
        return None;
    };
    let temp = dir.join(format!(".import-{unique}.mp4"));
    let task = stage(format!("Re-encoding {name}"), "%", "Re-encoding");
    task.update(0, 100);
    match crate::media::transcode(&ff, source, &temp, |f| task.update((f * 100.0).round() as u64, 100)) {
        Ok(()) => {
            task.finish(100, 100);
            let size = std::fs::metadata(&temp).map(|m| m.len()).unwrap_or(0);
            Some((temp, size))
        }
        Err(e) => {
            crate::events::warn("files", format!("{name} was imported as it is: {e}"));
            None
        }
    }
}

/// The same, for bytes the webview already holds (a pasted text, a dropped blob).
pub fn import_bytes(id: &str, name: &str, bytes: &[u8]) -> Result<LibraryEntry, String> {
    let ext = ext_of(name);
    if kind_of(&ext).is_none() {
        return Err(format!("{name}: .{ext} files cannot be shown in a shard"));
    }
    // One path for both: the bytes go into a file, imported like a dropped one.
    let hash = hex(&Sha256::digest(bytes));
    let folder = std::env::temp_dir().join(format!("shards-import-{}-{}", &hash[..16], store::now_ms()));
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let source = folder.join(Path::new(name).file_name().unwrap_or_else(|| std::ffi::OsStr::new("file")));
    let result = store::write_atomic(&source, bytes).and_then(|_| import_one(id, &source.to_string_lossy(), None));
    let _ = std::fs::remove_dir_all(&folder);
    result?.ok_or_else(|| format!("{name} cannot be shown in a shard"))
}

/// Remove a file from the library, with its analysis. The caller takes it out
/// of every shard (and saves them) first.
pub fn library_remove(id: &str, hash: &str) -> Result<(), String> {
    let root = root(id)?;
    let _lock = library_lock();
    let mut index = read_library(&root)?;
    let Some(pos) = index.files.iter().position(|f| f.hash == hash) else { return Ok(()) };
    let entry = index.files.remove(pos);
    let _ = std::fs::remove_file(root.join(safe_relative(&entry.path)?));
    let _ = std::fs::remove_file(root.join(format!("library/analysis/{}.json", &hash[..16.min(hash.len())])));
    write_library(&root, &index)?;
    crate::events::info("files", format!("Removed {} from the library", entry.name));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("shards-data-{}-{tag}-{}", std::process::id(), store::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("SHARDS_DATA_DIR", &dir);
        std::env::set_var("SHARDS_SECRETS", "memory");
        dir
    }

    fn who() -> git2::Signature<'static> {
        git2::Signature::now("Test", "test@example.com").unwrap()
    }

    // One test, because the data directory is process-wide.
    #[test]
    fn project_lifecycle_and_library() {
        let data = setup("life");
        // A fake site runtime.
        let rt = data.join("rt");
        std::fs::create_dir_all(rt.join("runtime")).unwrap();
        std::fs::write(rt.join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(rt.join("runtime/app.js"), "1").unwrap();

        let p = create("Summer of '69", Some(&rt), &who()).unwrap();
        let root = PathBuf::from(&p.path);
        assert!(root.starts_with(data.join("projects")));
        for f in ["index.html", "runtime/app.js", "runtime/.shards-runtime", ".nojekyll", "shards/index.json", "library/index.json", "shards.project.json"] {
            assert!(root.join(f).exists(), "{f}");
        }
        let repo = crate::gitops::open(&root).unwrap();
        assert!(crate::gitops::status(&repo).unwrap().changes.is_empty(), "the scaffold is committed");
        assert_eq!(list().unwrap(), vec![p.clone()]);

        // Files stay inside the project.
        write_text(&p.id, "shards/a/recipe.json", "{}").unwrap();
        assert_eq!(read_text(&p.id, "shards/a/recipe.json").unwrap().as_deref(), Some("{}"));
        assert_eq!(read_text(&p.id, "nope.json").unwrap(), None);
        assert!(write_text(&p.id, "../escape.txt", "x").is_err());
        assert!(read_text(&p.id, ".git/config").is_err());
        assert!(list_dir(&p.id, "").unwrap().iter().all(|e| e.path != ".git"));

        // Import: hashed names, the same bytes once.
        let src = data.join("photo.JPG");
        std::fs::write(&src, b"not really a jpeg").unwrap();
        let other = data.join("notes.xyz");
        std::fs::write(&other, b"?").unwrap();
        let entries = import(&p.id, &[src.to_string_lossy().into(), other.to_string_lossy().into(), src.to_string_lossy().into()]).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], entries[1]);
        let e = &entries[0];
        assert_eq!((e.kind.as_str(), e.ext.as_str(), e.size), ("photo", "jpg", 17));
        assert_eq!(e.path, format!("library/files/{}.jpg", &e.hash[..16]));
        assert!(root.join(&e.path).exists());
        let text = import_bytes(&p.id, "letter.txt", b"Dear Ruth").unwrap();
        assert_eq!(text.kind, "text");
        assert_eq!(read_library(&root).unwrap().files.len(), 2);
        library_remove(&p.id, &e.hash).unwrap();
        assert!(!root.join(&e.path).exists());

        // The runtime is replaced, but a foreign runtime/ folder is not touched.
        std::fs::write(rt.join("runtime/app.js"), "2").unwrap();
        assert!(sync_runtime(&root, &rt).unwrap());
        assert_eq!(std::fs::read_to_string(root.join("runtime/app.js")).unwrap(), "2");
        std::fs::remove_file(root.join("runtime/.shards-runtime")).unwrap();
        assert!(sync_runtime(&root, &rt).is_err());

        // Rename writes the repository's file too; delete removes the folder.
        let renamed = rename(&p.id, "Summer").unwrap();
        assert_eq!(renamed.name, "Summer");
        assert!(std::fs::read_to_string(root.join("shards.project.json")).unwrap().contains("\"Summer\""));
        assert!(delete(&p.id, true).unwrap());
        assert!(!root.exists());
        assert!(list().unwrap().is_empty());

        // A folder from elsewhere is adopted, and never deleted from here.
        let outside = data.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let q = open_folder(&outside).unwrap();
        assert!(outside.join(".git").exists() && outside.join("shards/index.json").exists());
        assert!(!delete(&q.id, true).unwrap());
        assert!(outside.exists());
    }
}
