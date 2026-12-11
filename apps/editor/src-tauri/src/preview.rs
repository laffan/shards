//! The loopback server and the in-app preview.
//!
//! A small HTTP server on 127.0.0.1 (a free port) serves each project's
//! folder exactly as GitHub Pages will: `index.html`, `runtime/`, `shards/`,
//! `library/`. Two things read from it:
//!
//! - the preview: the project's own `index.html` in a child webview laid over
//!   the editor (as conspiracy's in-app browser does), or in the system browser;
//! - the editor's viewport, which loads library files (video needs HTTP range
//!   requests, which a custom protocol does not do on every platform).
//!
//! Every URL starts with a random token made at startup, so other programs
//! on the computer cannot read projects by guessing addresses:
//! `http://127.0.0.1:{port}/{token}/p/{projectId}/{path}`. Nothing outside a
//! project folder is served, and `.git` never is.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

pub struct Preview {
    pub port: u16,
    pub token: String,
    _server: Arc<Server>,
}

impl Preview {
    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}/{}/", self.port, self.token)
    }

    pub fn project_url(&self, id: &str) -> String {
        format!("{}p/{}/", self.base(), id)
    }
}

type Resolver = dyn Fn(&str) -> Result<PathBuf, String> + Send + Sync;

/// Starts a server whose projects are found by `resolve(project id)`.
pub fn serve(resolve: Arc<Resolver>, threads: usize) -> Result<Preview, String> {
    let server = Arc::new(Server::http("127.0.0.1:0").map_err(|e| format!("The preview server could not start: {e}"))?);
    let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("The preview server has no port")?;
    let token = crate::store::random_hex(16);
    for _ in 0..threads.max(1) {
        let (server, resolve, token) = (server.clone(), resolve.clone(), token.clone());
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                handle(request, &token, resolve.as_ref());
            }
        });
    }
    Ok(Preview { port, token, _server: server })
}

static PREVIEW: OnceLock<Preview> = OnceLock::new();

/// The editor's server, started on first use.
pub fn get() -> Result<&'static Preview, String> {
    if let Some(p) = PREVIEW.get() {
        return Ok(p);
    }
    let p = serve(Arc::new(crate::projects::root), 4)?;
    Ok(PREVIEW.get_or_init(|| p))
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn common() -> Vec<Header> {
    vec![
        header("Access-Control-Allow-Origin", "*"),
        header("Access-Control-Allow-Headers", "Range"),
        header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges"),
        // Edits show on the next reload.
        header("Cache-Control", "no-store"),
    ]
}

fn plain(status: u16, text: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut r = Response::from_string(text).with_status_code(status).with_header(header("Content-Type", "text/plain; charset=utf-8"));
    for h in common() {
        r.add_header(h);
    }
    r
}

pub fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "txt" | "md" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "fbx" => "application/octet-stream",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ktx2" => "image/ktx2",
        "hdr" => "image/vnd.radiance",
        _ => "application/octet-stream",
    }
}

pub fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` → an inclusive range within `size`;
/// `Err` when it cannot be satisfied. Several ranges are not supported (the
/// first is served).
pub fn parse_range(value: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = value.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let range = match (a.trim(), b.trim()) {
        ("", n) => {
            let n: u64 = n.parse().ok()?;
            if n == 0 || size == 0 {
                return Some(Err(()));
            }
            (size.saturating_sub(n), size - 1)
        }
        (a, "") => (a.parse().ok()?, size.saturating_sub(1)),
        (a, b) => (a.parse().ok()?, b.parse::<u64>().ok()?.min(size.saturating_sub(1))),
    };
    if range.0 >= size || range.0 > range.1 {
        return Some(Err(()));
    }
    Some(Ok(range))
}

fn handle(request: Request, token: &str, resolve: &Resolver) {
    let head = *request.method() == Method::Head;
    match request.method() {
        Method::Get | Method::Head => {}
        Method::Options => {
            let mut r = Response::empty(204);
            for h in common() {
                r.add_header(h);
            }
            let _ = request.respond(r);
            return;
        }
        _ => {
            let _ = request.respond(plain(405, "Only GET and HEAD"));
            return;
        }
    }
    let raw = request.url().split(['?', '#']).next().unwrap_or("").to_string();
    let Some(path) = percent_decode(&raw) else {
        let _ = request.respond(plain(400, "Bad address"));
        return;
    };
    let mut parts = path.trim_start_matches('/').splitn(4, '/');
    let (t, p, id, rest) = (parts.next(), parts.next(), parts.next(), parts.next());
    if t != Some(token) || p != Some("p") || id.is_none_or(str::is_empty) {
        let _ = request.respond(plain(404, "Not found"));
        return;
    }
    let id = id.unwrap();
    let Some(rest) = rest else {
        // `/token/p/id` → `/token/p/id/`, so the page's relative URLs resolve.
        let r = Response::empty(301).with_header(header("Location", &format!("{raw}/")));
        let _ = request.respond(r);
        return;
    };
    let root = match resolve(id) {
        Ok(r) => r,
        Err(e) => {
            let _ = request.respond(plain(404, &e));
            return;
        }
    };
    let mut rel = rest.to_string();
    if rel.is_empty() || rel.ends_with('/') {
        rel.push_str("index.html");
    }
    let rel_path = match crate::store::safe_relative(&rel) {
        Ok(p) => p,
        Err(_) => {
            let _ = request.respond(plain(404, "Not found"));
            return;
        }
    };
    let full = root.join(rel_path);
    if full.is_dir() {
        let r = Response::empty(301).with_header(header("Location", &format!("{raw}/")));
        let _ = request.respond(r);
        return;
    }
    let Ok(mut file) = File::open(&full) else {
        let _ = request.respond(plain(404, &format!("{rel} is not in the project")));
        return;
    };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut headers = common();
    headers.push(header("Content-Type", content_type(&rel)));
    headers.push(header("Accept-Ranges", "bytes"));
    let range = request.headers().iter().find(|h| h.field.equiv("Range")).and_then(|h| parse_range(h.value.as_str(), size));
    let (status, start, len) = match range {
        Some(Ok((a, b))) => {
            headers.push(header("Content-Range", &format!("bytes {a}-{b}/{size}")));
            (206, a, b - a + 1)
        }
        Some(Err(())) => {
            let mut r = plain(416, "Range not satisfiable");
            r.add_header(header("Content-Range", &format!("bytes */{size}")));
            let _ = request.respond(r);
            return;
        }
        None => (200, 0, size),
    };
    if head {
        headers.push(header("Content-Length", &len.to_string()));
        let _ = request.respond(Response::new(StatusCode(status), headers, std::io::empty(), Some(0), None));
        return;
    }
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        let _ = request.respond(plain(500, "Could not read the file"));
        return;
    }
    let body: Box<dyn Read + Send> = Box::new(file.take(len));
    let _ = request.respond(Response::new(StatusCode(status), headers, body, Some(len as usize), None));
}

#[cfg(desktop)]
pub mod view {
    //! The preview inside the editor: a child webview over a rectangle the
    //! page reports (the page draws the frame around it).
    use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Runtime, WebviewUrl};

    const LABEL: &str = "preview";

    fn local(url: &str) -> Result<tauri::Url, String> {
        let u: tauri::Url = url.parse().map_err(|e| format!("Invalid address {url}: {e}"))?;
        if u.scheme() != "http" || u.host_str() != Some("127.0.0.1") {
            return Err("The preview shows only the project's own pages".into());
        }
        Ok(u)
    }

    pub fn show<R: Runtime>(app: &AppHandle<R>, url: &str, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
        let target = local(url)?;
        if let Some(wv) = app.get_webview(LABEL) {
            wv.navigate(target).map_err(|e| e.to_string())?;
            return bounds(app, x, y, w, h);
        }
        let window = app.get_window("main").ok_or("The main window is not open")?;
        let builder = tauri::webview::WebviewBuilder::new(LABEL, WebviewUrl::External(target))
            // The preview stays on the project's pages; links elsewhere open in the system browser.
            .on_navigation(|u| {
                let ok = u.scheme() == "http" && u.host_str() == Some("127.0.0.1") || u.scheme() == "about" || u.scheme() == "blob" || u.scheme() == "data";
                if !ok && matches!(u.scheme(), "http" | "https") {
                    let _ = tauri_plugin_opener::open_url(u.as_str(), None::<&str>);
                }
                ok
            });
        window.add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w.max(50.0), h.max(50.0))).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn bounds<R: Runtime>(app: &AppHandle<R>, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
        let wv = app.get_webview(LABEL).ok_or("The preview is not open")?;
        wv.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
        wv.set_size(LogicalSize::new(w.max(50.0), h.max(50.0))).map_err(|e| e.to_string())
    }

    pub fn reload<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        match app.get_webview(LABEL) {
            Some(wv) => wv.reload().map_err(|e| e.to_string()),
            None => Ok(()),
        }
    }

    pub fn hide<R: Runtime>(app: &AppHandle<R>) {
        if let Some(wv) = app.get_webview(LABEL) {
            let _ = wv.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(url: &str, range: Option<&str>) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).max_redirects(0).build().into();
        let mut req = agent.get(url);
        if let Some(r) = range {
            req = req.header("Range", r);
        }
        let mut res = req.call().unwrap();
        let headers = res.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
        let body = res.body_mut().read_to_vec().unwrap();
        (res.status().as_u16(), headers, body)
    }

    fn h<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    #[test]
    fn serves_projects_with_ranges_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("shards-preview-{}", crate::store::random_hex(6)));
        std::fs::create_dir_all(dir.join("library/files")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join("index.html"), "<h1>shard</h1>").unwrap();
        std::fs::write(dir.join("library/files/a b.mp4"), (0u8..100).collect::<Vec<_>>()).unwrap();
        std::fs::write(dir.join(".git/config"), "secret").unwrap();
        let root = dir.clone();
        let p = serve(Arc::new(move |id: &str| if id == "demo" { Ok(root.clone()) } else { Err("no such project".into()) }), 2).unwrap();
        let base = p.project_url("demo");

        let (s, hs, body) = get(&base, None);
        assert_eq!((s, body.as_slice()), (200, b"<h1>shard</h1>".as_slice()));
        assert_eq!(h(&hs, "content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(h(&hs, "access-control-allow-origin"), Some("*"));

        let (s, hs, body) = get(&format!("{base}library/files/a%20b.mp4"), Some("bytes=10-19"));
        assert_eq!(s, 206);
        assert_eq!(body, (10u8..20).collect::<Vec<_>>());
        assert_eq!(h(&hs, "content-range"), Some("bytes 10-19/100"));
        assert_eq!(get(&format!("{base}library/files/a%20b.mp4"), Some("bytes=-5")).2, (95u8..100).collect::<Vec<_>>());
        assert_eq!(get(&format!("{base}library/files/a%20b.mp4"), Some("bytes=200-")).0, 416);

        let (s, hs, _) = get(&format!("{}p/demo/library", p.base()), None);
        assert_eq!(s, 301);
        assert!(h(&hs, "location").unwrap().ends_with("/library/"));

        assert_eq!(get(&format!("{base}.git/config"), None).0, 404);
        assert_eq!(get(&format!("{base}..%2F..%2Fetc%2Fpasswd"), None).0, 404);
        assert_eq!(get(&format!("http://127.0.0.1:{}/wrongtoken/p/demo/", p.port), None).0, 404);
        assert_eq!(get(&format!("{}p/other/", p.base()), None).0, 404);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Some(Ok((0, 9))));
        assert_eq!(parse_range("bytes=2-100", 10), Some(Ok((2, 9))));
        assert_eq!(parse_range("bytes=-3", 10), Some(Ok((7, 9))));
        assert_eq!(parse_range("bytes=10-", 10), Some(Err(())));
        assert_eq!(parse_range("items=0-1", 10), None);
        assert_eq!(percent_decode("a%20b%C3%A9").as_deref(), Some("a bé"));
        assert_eq!(percent_decode("bad%2"), None);
    }
}
