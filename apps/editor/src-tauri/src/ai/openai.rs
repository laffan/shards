//! OpenAI: the Responses API for structured analysis, audio transcription,
//! and embeddings. Raw HTTP.

use serde_json::{json, Value};

use super::{catalog::Model, Content, Usage};
use crate::http;

const BASE: &str = "https://api.openai.com/v1";

pub fn body(model: &Model, content: &Content, schema: &Value, schema_name: &str, max_tokens: u32) -> Value {
    let parts: Vec<Value> = content
        .parts
        .iter()
        .map(|p| match p {
            super::Part::Text(text) => json!({ "type": "input_text", "text": text }),
            super::Part::Image { media_type, data } => json!({ "type": "input_image", "image_url": format!("data:{media_type};base64,{data}") }),
        })
        .collect();
    json!({
        "model": model.id,
        "input": [
            { "role": "developer", "content": content.system },
            { "role": "user", "content": parts },
        ],
        "text": { "format": { "type": "json_schema", "name": schema_name, "schema": schema, "strict": true } },
        "max_output_tokens": max_tokens,
    })
}

fn post_json(key: &str, path: &str, body: Value) -> Result<String, String> {
    let mut response = http::api()
        .post(&format!("{BASE}{path}"))
        .header("Authorization", &format!("Bearer {key}"))
        .send_json(body)
        .map_err(|e| http::transport_error(&e, "OpenAI"))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(failure(status, &text));
    }
    Ok(text)
}

pub fn structured(key: &str, model: &Model, content: &Content, schema: &Value, schema_name: &str, max_tokens: u32) -> Result<(Value, Usage, String), String> {
    parse(&post_json(key, "/responses", body(model, content, schema, schema_name, max_tokens))?)
}

pub fn parse(text: &str) -> Result<(Value, Usage, String), String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("OpenAI sent something that is not JSON: {e}"))?;
    let served = v.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let usage = Usage {
        input: v.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached: v.pointer("/usage/input_tokens_details/cached_tokens").and_then(Value::as_u64).unwrap_or(0),
        cache_write: 0,
        output: v.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0),
    };
    if v.get("status").and_then(Value::as_str) == Some("incomplete") {
        let reason = v.pointer("/incomplete_details/reason").and_then(Value::as_str).unwrap_or("unknown");
        return Err(format!("The reply was cut off before it finished ({reason}). Nothing was saved."));
    }
    let mut out = String::new();
    for item in v.get("output").and_then(Value::as_array).into_iter().flatten() {
        if item.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        for c in item.get("content").and_then(Value::as_array).into_iter().flatten() {
            match c.get("type").and_then(Value::as_str) {
                Some("output_text") => out.push_str(c.get("text").and_then(Value::as_str).unwrap_or_default()),
                Some("refusal") => return Err(format!("The model declined: {}", c.get("refusal").and_then(Value::as_str).unwrap_or_default())),
                _ => {}
            }
        }
    }
    let json = serde_json::from_str(out.trim()).map_err(|e| format!("The reply was not the JSON that was asked for: {e}"))?;
    Ok((json, usage, served))
}

/// Seconds of audio in one of intake's WAV pieces (any PCM WAV with a 44-byte header).
pub fn wav_seconds(wav: &[u8]) -> f64 {
    if wav.len() < 44 || &wav[0..4] != b"RIFF" {
        return 0.0;
    }
    let byte_rate = u32::from_le_bytes([wav[28], wav[29], wav[30], wav[31]]) as f64;
    if byte_rate == 0.0 { 0.0 } else { (wav.len() - 44) as f64 / byte_rate }
}

fn multipart(fields: &[(&str, &str)], file: &[u8], boundary: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(file.len() + 1024);
    for (name, value) in fields {
        out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n").as_bytes());
    out.extend_from_slice(file);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

/// A transcript in intake's shape: `{ model, language, text, segments, timed }`.
pub fn transcribe(key: &str, model: &Model, wav: &[u8]) -> Result<Value, String> {
    let boundary = format!("shards{}", crate::store::random_hex(12));
    let mut fields = vec![("model", model.id)];
    if model.timestamps {
        fields.push(("response_format", "verbose_json"));
        fields.push(("timestamp_granularities[]", "segment"));
    } else {
        fields.push(("response_format", "json"));
    }
    let mut response = http::api()
        .post(&format!("{BASE}/audio/transcriptions"))
        .header("Authorization", &format!("Bearer {key}"))
        .header("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
        .send(&multipart(&fields, wav, &boundary)[..])
        .map_err(|e| http::transport_error(&e, "OpenAI"))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(failure(status, &text));
    }
    transcript(&text, &format!("openai/{}", model.id))
}

pub fn transcript(text: &str, model: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("OpenAI sent something that is not JSON: {e}"))?;
    let segments: Vec<Value> = v
        .get("segments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| {
            Some(json!({
                "start": s.get("start")?.as_f64()?.max(0.0),
                "end": s.get("end")?.as_f64()?.max(0.0),
                "text": s.get("text")?.as_str()?.trim(),
            }))
        })
        .collect();
    let timed = !segments.is_empty();
    let mut out = json!({ "model": model, "text": v.get("text").and_then(Value::as_str).unwrap_or_default().trim(), "segments": segments, "timed": timed });
    if let Some(lang) = v.get("language").and_then(Value::as_str) {
        out["language"] = json!(lang);
    }
    Ok(out)
}

/// Vectors in input order, and the tokens billed.
pub fn embed(key: &str, model: &Model, texts: &[String]) -> Result<(Vec<Vec<f64>>, u64), String> {
    let text = post_json(key, "/embeddings", json!({ "model": model.id, "input": texts }))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut data: Vec<(u64, Vec<f64>)> = v
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|d| Some((d.get("index")?.as_u64()?, d.get("embedding")?.as_array()?.iter().filter_map(Value::as_f64).collect())))
        .collect();
    data.sort_by_key(|(i, _)| *i);
    if data.len() != texts.len() {
        return Err("OpenAI returned a different number of embeddings than texts".into());
    }
    let tokens = v.pointer("/usage/prompt_tokens").or_else(|| v.pointer("/usage/total_tokens")).and_then(Value::as_u64).unwrap_or(0);
    Ok((data.into_iter().map(|(_, e)| e).collect(), tokens))
}

fn failure(status: u16, body: &str) -> String {
    let detail = http::error_message(body);
    match status {
        401 => "OpenAI did not accept the API key. Check it under Settings → AI.".into(),
        404 => format!("OpenAI does not know that model, or this key cannot use it: {detail}"),
        413 => "The audio piece is larger than OpenAI's 25 MB limit.".into(),
        429 => format!("OpenAI is rate limiting this key, or its quota is used up: {detail}"),
        _ => format!("OpenAI answered {status}: {detail}"),
    }
}

pub fn check_key(key: &str) -> Result<(), String> {
    let mut response = http::api()
        .get(&format!("{BASE}/models"))
        .header("Authorization", &format!("Bearer {key}"))
        .call()
        .map_err(|e| http::transport_error(&e, "OpenAI"))?;
    let status = response.status().as_u16();
    if status == 200 {
        Ok(())
    } else {
        Err(failure(status, &response.body_mut().read_to_string().unwrap_or_default()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{catalog, Part};

    #[test]
    fn builds_a_responses_request() {
        let m = catalog::find("openai", "gpt-6.2-sol").unwrap();
        let c = Content { system: "sys".into(), parts: vec![Part::Text("hi".into()), Part::Image { media_type: "image/png".into(), data: "AAAA".into() }] };
        let b = body(&m, &c, &json!({"type":"object"}), "x", 100);
        assert_eq!(b["text"]["format"]["strict"], true);
        assert_eq!(b["input"][1]["content"][1]["image_url"], "data:image/png;base64,AAAA");
        assert_eq!(b["max_output_tokens"], 100);
    }

    #[test]
    fn reads_replies_transcripts_and_wavs() {
        let ok = r#"{"model":"gpt-6.2-sol","status":"completed","output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":"{\"a\":1}"}]}],"usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":4},"output_tokens":3}}"#;
        let (json, usage, _) = parse(ok).unwrap();
        assert_eq!(json["a"], 1);
        assert_eq!((usage.input, usage.cached, usage.output), (20, 4, 3));
        assert!(parse(r#"{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}"#).is_err());
        assert!(parse(r#"{"output":[{"type":"message","content":[{"type":"refusal","refusal":"no"}]}]}"#).unwrap_err().contains("declined"));

        let t = transcript(r#"{"text":" Hello Moon. ","language":"english","segments":[{"start":0.5,"end":1.6,"text":" Hello Moon."}]}"#, "openai/whisper-1").unwrap();
        assert_eq!(t["segments"][0]["text"], "Hello Moon.");
        assert_eq!(t["timed"], true);
        let t = transcript(r#"{"text":"Hi"}"#, "openai/gpt-transcribe").unwrap();
        assert_eq!(t["timed"], false);

        let mut wav = vec![0u8; 44 + 32000];
        wav[0..4].copy_from_slice(b"RIFF");
        wav[28..32].copy_from_slice(&32000u32.to_le_bytes());
        assert!((wav_seconds(&wav) - 1.0).abs() < 1e-9);
        let body = multipart(&[("model", "whisper-1")], b"DATA", "BOUND");
        let s = String::from_utf8(body).unwrap();
        assert!(s.contains("name=\"model\"\r\n\r\nwhisper-1\r\n") && s.contains("DATA\r\n--BOUND--"));
    }
}
