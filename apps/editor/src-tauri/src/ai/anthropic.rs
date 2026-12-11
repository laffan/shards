//! Claude, through the Messages API, for structured analysis and edit requests.
//!
//! Raw HTTP (the editor's backend is Rust, which has no official Anthropic
//! SDK): `anthropic-version: 2026-10-21`, structured output through
//! `output_config.format`, effort through `output_config.effort`, no sampling
//! parameters (that version rejects them). Models that support it get
//! server-side refusal fallbacks (`fallbacks: "default"`), so a declined
//! request is retried on the fallback model inside the same call.

use serde_json::{json, Value};

use super::{catalog::Model, Content, Usage};
use crate::http;

const URL: &str = "https://api.anthropic.com/v1/messages";
const VERSION: &str = "2026-10-21";
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

pub fn body(model: &Model, effort: Option<&str>, content: &Content, schema: &Value, max_tokens: u32) -> Value {
    let parts: Vec<Value> = content
        .parts
        .iter()
        .map(|p| match p {
            super::Part::Text(text) => json!({ "type": "text", "text": text }),
            super::Part::Image { media_type, data } => json!({ "type": "image", "source": { "type": "base64", "media_type": media_type, "data": data } }),
        })
        .collect();
    let mut output_config = json!({ "format": { "type": "json_schema", "schema": schema } });
    if model.effort {
        output_config["effort"] = json!(effort.unwrap_or("medium"));
    }
    let mut body = json!({
        "model": model.id,
        "max_tokens": max_tokens,
        "system": content.system,
        "messages": [{ "role": "user", "content": parts }],
        "output_config": output_config,
    });
    if model.fallbacks {
        body["fallbacks"] = json!("default");
    }
    body
}

/// The JSON reply, its token usage, and the model that actually answered.
pub fn structured(key: &str, model: &Model, effort: Option<&str>, content: &Content, schema: &Value, max_tokens: u32) -> Result<(Value, Usage, String), String> {
    let body = body(model, effort, content, schema, max_tokens);
    let mut request = http::api().post(URL).header("x-api-key", key).header("anthropic-version", VERSION).header("content-type", "application/json");
    if model.fallbacks {
        request = request.header("anthropic-beta", FALLBACK_BETA);
    }
    let mut response = request.send_json(body).map_err(|e| http::transport_error(&e, "Anthropic"))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(failure(status, &text));
    }
    parse(&text)
}

pub fn parse(text: &str) -> Result<(Value, Usage, String), String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("Anthropic sent something that is not JSON: {e}"))?;
    let served = v.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let u = |k: &str| v.pointer(&format!("/usage/{k}")).and_then(Value::as_u64).unwrap_or(0);
    let (fresh, read, write) = (u("input_tokens"), u("cache_read_input_tokens"), u("cache_creation_input_tokens"));
    let usage = Usage { input: fresh + read + write, cached: read, cache_write: write, output: u("output_tokens") };
    match v.get("stop_reason").and_then(Value::as_str) {
        Some("refusal") => return Err("The model declined this request. Try another model for this feature in Settings → AI.".into()),
        Some("max_tokens") => return Err("The reply was cut off before it finished (max_tokens). Nothing was saved.".into()),
        _ => {}
    }
    let mut out = String::new();
    for block in v.get("content").and_then(Value::as_array).into_iter().flatten() {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            out.push_str(block.get("text").and_then(Value::as_str).unwrap_or_default());
        }
    }
    let json = serde_json::from_str(out.trim()).map_err(|e| format!("The reply was not the JSON that was asked for: {e}"))?;
    Ok((json, usage, served))
}

fn failure(status: u16, body: &str) -> String {
    let detail = http::error_message(body);
    match status {
        401 => "Anthropic did not accept the API key. Check it under Settings → AI.".into(),
        403 => format!("Anthropic refused: {detail}"),
        404 => format!("Anthropic does not know that model: {detail}"),
        429 => format!("Anthropic is rate limiting this key; wait and try again. ({detail})"),
        529 | 503 => "Anthropic is overloaded right now; try again in a minute.".into(),
        _ => format!("Anthropic answered {status}: {detail}"),
    }
}

/// Whether the key works: lists models.
pub fn check_key(key: &str) -> Result<(), String> {
    let mut response = http::api()
        .get("https://api.anthropic.com/v1/models?limit=1")
        .header("x-api-key", key)
        .header("anthropic-version", VERSION)
        .call()
        .map_err(|e| http::transport_error(&e, "Anthropic"))?;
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
    fn builds_a_structured_request() {
        let m = catalog::find("anthropic", "claude-opus-5-5").unwrap();
        let c = Content { system: "sys".into(), parts: vec![Part::Image { media_type: "image/jpeg".into(), data: "AAAA".into() }, Part::Text("hi".into())] };
        let b = body(&m, Some("low"), &c, &json!({"type":"object"}), 1000);
        assert_eq!(b["output_config"]["format"]["type"], "json_schema");
        assert_eq!(b["output_config"]["effort"], "low");
        assert_eq!(b["fallbacks"], "default");
        assert_eq!(b["messages"][0]["content"][0]["source"]["media_type"], "image/jpeg");
        assert!(b.get("temperature").is_none());
        let h = catalog::find("anthropic", "claude-haiku-4-5").unwrap();
        let b = body(&h, Some("low"), &c, &json!({}), 1000);
        assert!(b["output_config"].get("effort").is_none());
        assert!(b.get("fallbacks").is_none());
    }

    #[test]
    fn reads_replies() {
        let ok = r#"{"model":"claude-opus-5-5","stop_reason":"end_turn","content":[{"type":"thinking","thinking":""},{"type":"text","text":"{\"summary\":\"x\"}"}],"usage":{"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":7}}"#;
        let (json, usage, served) = parse(ok).unwrap();
        assert_eq!(json["summary"], "x");
        assert_eq!((usage.input, usage.cached, usage.output), (150, 50, 7));
        assert_eq!(served, "claude-opus-5-5");
        assert!(parse(r#"{"stop_reason":"refusal","content":[]}"#).unwrap_err().contains("declined"));
        assert!(parse(r#"{"stop_reason":"max_tokens","content":[]}"#).unwrap_err().contains("cut off"));
    }
}
