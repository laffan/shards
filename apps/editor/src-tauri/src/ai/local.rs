//! Local transcription with whisper.cpp's `whisper-cli`, for people who would
//! rather their recordings did not leave the computer. Desktop only (iPadOS
//! cannot start another program). The binary and the model file are set in
//! Settings → AI; nothing is downloaded by the editor.

use serde_json::{json, Value};

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn transcribe(cli: &str, model: &str, wav: &[u8]) -> Result<Value, String> {
    if cli.is_empty() || model.is_empty() {
        return Err("Set the whisper.cpp binary and model under Settings → AI to transcribe locally.".into());
    }
    let dir = std::env::temp_dir().join(format!("shards-whisper-{}", crate::store::random_hex(6)));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let input = dir.join("audio.wav");
    std::fs::write(&input, wav).map_err(|e| e.to_string())?;
    let out_base = dir.join("out");
    let output = std::process::Command::new(cli)
        .args(["-m", model, "-f"])
        .arg(&input)
        .args(["-oj", "-np", "-of"])
        .arg(&out_base)
        .output()
        .map_err(|e| format!("whisper.cpp could not be started ({cli}): {e}"))?;
    let result = if output.status.success() {
        std::fs::read_to_string(out_base.with_extension("json")).map_err(|e| format!("whisper.cpp wrote no JSON: {e}")).and_then(|t| parse(&t))
    } else {
        Err(format!("whisper.cpp failed: {}", String::from_utf8_lossy(&output.stderr).lines().last().unwrap_or("no message")))
    };
    let _ = std::fs::remove_dir_all(&dir);
    result
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn transcribe(_cli: &str, _model: &str, _wav: &[u8]) -> Result<Value, String> {
    Err("Local transcription is not available on this device.".into())
}

/// whisper.cpp's `-oj` output: `transcription[]` with `offsets.from`/`to` in
/// milliseconds and `text`; `result.language`.
pub fn parse(text: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("whisper.cpp's JSON could not be read: {e}"))?;
    let segments: Vec<Value> = v
        .get("transcription")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| {
            let from = s.pointer("/offsets/from")?.as_f64()? / 1000.0;
            let to = s.pointer("/offsets/to")?.as_f64()? / 1000.0;
            let text = s.get("text")?.as_str()?.trim();
            (!text.is_empty()).then(|| json!({ "start": from, "end": to, "text": text }))
        })
        .collect();
    let full: Vec<&str> = segments.iter().filter_map(|s| s["text"].as_str()).collect();
    let mut out = json!({ "model": "local/whisper.cpp", "text": full.join(" "), "segments": segments, "timed": true });
    if let Some(lang) = v.pointer("/result/language").and_then(Value::as_str) {
        out["language"] = json!(lang);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_whisper_cpp_json() {
        let t = super::parse(r#"{"result":{"language":"en"},"transcription":[{"timestamps":{"from":"00:00:00,000","to":"00:00:02,500"},"offsets":{"from":0,"to":2500},"text":" Hello there."},{"offsets":{"from":2500,"to":3000},"text":" "}]}"#).unwrap();
        assert_eq!(t["segments"].as_array().unwrap().len(), 1);
        assert_eq!(t["segments"][0]["end"], 2.5);
        assert_eq!(t["text"], "Hello there.");
        assert_eq!(t["language"], "en");
    }
}
