//! Re-encoding imported videos with ffmpeg, so shards are not carrying
//! camera-original files: at most 960 pixels on the long side, at most 30
//! frames a second, H.264 with a keyframe every second (the viewer samples a
//! video by seeking, which is slow where keyframes are far apart), AAC
//! sound, the index at the front for streaming, and no metadata (phones put
//! the place a video was taken in it).
//!
//! ffmpeg is not bundled: the editor looks for it in `SHARDS_FFMPEG`, beside
//! its own executable, on the `PATH` and in the usual install folders
//! (Homebrew, MacPorts, /usr/bin). Without it, videos are imported as they
//! are and a warning says so. `SHARDS_FFMPEG=off` turns re-encoding off.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

/// Longest side of a re-encoded video, in pixels.
pub const MAX_SIDE: u32 = 960;
/// Most frames a second of a re-encoded video.
pub const MAX_FPS: u32 = 30;

#[cfg(windows)]
const EXE: &str = "ffmpeg.exe";
#[cfg(not(windows))]
const EXE: &str = "ffmpeg";

/// The ffmpeg to use, if there is one (looked up once). Never on iPadOS,
/// which cannot start another program.
pub fn ffmpeg() -> Option<PathBuf> {
    static FOUND: OnceLock<Option<PathBuf>> = OnceLock::new();
    if cfg!(any(target_os = "ios", target_os = "android")) {
        return None;
    }
    FOUND.get_or_init(find).clone()
}

fn find() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("SHARDS_FFMPEG") {
        let v = v.trim();
        if v.is_empty() {
            // Fall through to the search.
        } else if matches!(v.to_ascii_lowercase().as_str(), "off" | "none" | "0" | "false") {
            return None;
        } else {
            let p = PathBuf::from(v);
            return works(&p).then_some(p);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    // A copy shipped beside the app (a Tauri sidecar, should one be added).
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        candidates.push(dir.join(EXE));
    }
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|d| d.join(EXE)));
    }
    // Apps started from the Finder get a minimal PATH without Homebrew's folders.
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/snap/bin"] {
        candidates.push(Path::new(dir).join(EXE));
    }
    candidates.into_iter().find(|p| p.is_file() && works(p))
}

fn works(p: &Path) -> bool {
    Command::new(p)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// The arguments for one re-encode, between the input and the output.
fn encode_args() -> Vec<String> {
    let side = MAX_SIDE;
    // The long side at most MAX_SIDE, the other in proportion; both even (yuv420p needs it).
    let scale = format!(
        "scale=w='if(gte(iw,ih),min({side},trunc(iw/2)*2),-2)':h='if(gte(iw,ih),-2,min({side},trunc(ih/2)*2))':flags=lanczos"
    );
    [
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", &scale,
        "-fpsmax", &MAX_FPS.to_string(),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", "-profile:v", "high",
        "-force_key_frames", "expr:gte(t,n_forced*1)",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
        "-map_metadata", "-1", "-movflags", "+faststart",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Re-encode `src` into `dest` (an .mp4), reporting progress (0..1) as it
/// goes. Writes beside `dest` first, so a failed run leaves nothing behind.
pub fn transcode(ffmpeg: &Path, src: &Path, dest: &Path, mut progress: impl FnMut(f64)) -> Result<(), String> {
    let partial = dest.with_extension("partial.mp4");
    let duration_us = probe_duration(ffmpeg, src);
    let mut child = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-i"])
        .arg(src)
        .args(encode_args())
        .arg(&partial)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ffmpeg could not be started ({}): {e}", ffmpeg.display()))?;

    // Errors come on stderr; read it on a thread so neither pipe fills.
    let mut stderr = child.stderr.take().expect("piped");
    let log = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    let stdout = child.stdout.take().expect("piped");
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        // `out_time_ms` is in microseconds too, despite its name.
        if let Some(v) = line.strip_prefix("out_time_us=") {
            if let (Ok(t), Some(d)) = (v.trim().parse::<f64>(), duration_us) {
                if d > 0.0 {
                    progress((t / d).clamp(0.0, 1.0));
                }
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let text = log.join().unwrap_or_default();
    if !status.success() {
        let _ = std::fs::remove_file(&partial);
        let last = text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no message");
        return Err(format!("ffmpeg failed: {last}"));
    }
    std::fs::rename(&partial, dest).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        format!("{}: {e}", dest.display())
    })?;
    progress(1.0);
    Ok(())
}

/// A video's duration in microseconds, from ffmpeg's own report of the input.
fn probe_duration(ffmpeg: &Path, src: &Path) -> Option<f64> {
    let out = Command::new(ffmpeg).args(["-hide_banner", "-nostdin", "-i"]).arg(src).stdin(Stdio::null()).output().ok()?;
    parse_duration(&String::from_utf8_lossy(&out.stderr))
}

/// `Duration: 00:01:02.50` from ffmpeg's log, in microseconds.
pub fn parse_duration(log: &str) -> Option<f64> {
    let at = log.find("Duration: ")? + "Duration: ".len();
    let hms = log[at..].split(',').next()?.trim();
    let mut parts = hms.split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    Some(((h * 60.0 + m) * 60.0 + s) * 1e6)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_durations() {
        assert_eq!(parse_duration("  Duration: 00:01:02.50, start: 0.000000, bitrate: 1 kb/s"), Some(62.5e6));
        assert_eq!(parse_duration("Duration: N/A, bitrate: N/A"), None);
        assert_eq!(parse_duration("nothing here"), None);
    }

    #[test]
    fn scales_the_long_side_and_keeps_both_even() {
        let args = encode_args().join(" ");
        assert!(args.contains("min(960,trunc(iw/2)*2)"));
        assert!(args.contains("-fpsmax 30"));
        assert!(args.contains("expr:gte(t,n_forced*1)"));
        assert!(args.contains("-map_metadata -1"));
    }

    /// Runs where ffmpeg is installed (as in CI); passes trivially elsewhere.
    #[test]
    fn transcodes_a_generated_clip() {
        let Some(ff) = ffmpeg() else {
            eprintln!("ffmpeg not found; skipping");
            return;
        };
        let dir = std::env::temp_dir().join(format!("shards-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("in.mov");
        // Two seconds of 1280×720 at 60 fps with a tone: bigger and faster than the limits.
        let made = Command::new(&ff)
            .args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=60:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "mpeg4", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(made.success());
        let dest = dir.join("out.mp4");
        let mut seen = Vec::new();
        transcode(&ff, &src, &dest, |f| seen.push(f)).unwrap();
        assert!(dest.is_file());
        assert!(!dir.join("out.partial.mp4").exists());
        assert_eq!(seen.last().copied(), Some(1.0));
        // Check the result with ffmpeg's own report.
        let out = Command::new(&ff).args(["-hide_banner", "-nostdin", "-i"]).arg(&dest).output().unwrap();
        let log = String::from_utf8_lossy(&out.stderr);
        assert!(log.contains("h264"), "{log}");
        assert!(log.contains("960x540"), "{log}");
        assert!(log.contains("30 fps"), "{log}");
        assert!(log.contains("aac"), "{log}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_file_fails_cleanly() {
        let Some(ff) = ffmpeg() else { return };
        let dir = std::env::temp_dir().join(format!("shards-media-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("bad.mp4");
        std::fs::write(&src, b"not a video").unwrap();
        let dest = dir.join("out.mp4");
        assert!(transcode(&ff, &src, &dest, |_| {}).is_err());
        assert!(!dest.exists());
        assert!(!dir.join("out.partial.mp4").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
