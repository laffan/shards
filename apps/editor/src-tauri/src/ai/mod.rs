//! Every AI call the editor makes goes through here, on the Rust side: the
//! webview never holds an API key. Each feature (`analysis.text`,
//! `analysis.vision`, `transcription`, `embedding`, `assist`) has its own model
//! in Settings → AI; each call is logged to the console and its cost recorded
//! in the spend ledger.

pub mod anthropic;
pub mod catalog;
pub mod ledger;
pub mod local;
pub mod openai;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Instant;

use crate::{events, secrets, settings, store};

/// One piece of a request, as `@shards/intake` sends it.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum WirePart {
    Text {
        #[serde(rename = "type")]
        _type: TextTag,
        text: String,
    },
    Image {
        #[serde(rename = "mediaType")]
        media_type: String,
        data: String,
    },
    ImagePath {
        path: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextTag {
    Text,
}

#[derive(Debug, Clone)]
pub enum Part {
    Text(String),
    Image { media_type: String, data: String },
}

/// What a chat model is given: a system prompt and one user turn.
#[derive(Debug, Clone)]
pub struct Content {
    pub system: String,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Usage {
    /// Every input token, cached or not.
    pub input: u64,
    pub cached: u64,
    pub cache_write: u64,
    pub output: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredRequest {
    pub feature: String,
    pub system: String,
    pub parts: Vec<WirePart>,
    pub schema: Value,
    pub schema_name: String,
    #[serde(default)]
    pub max_tokens: Option<u32>,
}

/// What every call returns besides its result, for intake's step record.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Billing {
    pub provider: String,
    pub model: String,
    pub cost_usd: f64,
}

#[derive(Debug, Serialize)]
pub struct StructuredReply {
    pub json: Value,
    #[serde(flatten)]
    pub billing: Billing,
}

#[derive(Debug, Serialize)]
pub struct TranscribeReply {
    pub transcript: Value,
    #[serde(flatten)]
    pub billing: Billing,
}

#[derive(Debug, Serialize)]
pub struct EmbedReply {
    pub vectors: Vec<Vec<f64>>,
    #[serde(flatten)]
    pub billing: Billing,
}

const IMAGE_LIMIT: u64 = 20 * 1024 * 1024;

fn media_type_of(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    })
}

/// Turns intake's parts into provider parts, reading image files from the project.
pub fn resolve_parts(project: Option<&str>, parts: Vec<WirePart>) -> Result<Vec<Part>, String> {
    parts
        .into_iter()
        .map(|p| match p {
            WirePart::Text { text, .. } => Ok(Part::Text(text)),
            WirePart::Image { media_type, data } => Ok(Part::Image { media_type, data }),
            WirePart::ImagePath { path } => {
                let id = project.ok_or("An image file was named without a project")?;
                let rel = store::safe_relative(&path)?;
                let media_type = media_type_of(&path).ok_or_else(|| format!("{path} is not an image a model can read (JPEG, PNG, WebP or GIF)"))?;
                let full = crate::projects::root(id)?.join(rel);
                let size = std::fs::metadata(&full).map_err(|e| format!("{path}: {e}"))?.len();
                if size > IMAGE_LIMIT {
                    return Err(format!("{path} is {} — too large to send to a model", events::size(size)));
                }
                let bytes = std::fs::read(&full).map_err(|e| format!("{path}: {e}"))?;
                Ok(Part::Image { media_type: media_type.into(), data: base64::engine::general_purpose::STANDARD.encode(bytes) })
            }
        })
        .collect()
}

fn key(provider: &str) -> Result<String, String> {
    let label = match provider {
        "anthropic" => "Anthropic",
        "openai" => "OpenAI",
        other => return Err(format!("Unknown provider {other}")),
    };
    secrets::get(provider).ok_or_else(|| format!("No {label} API key is saved. Add one under Settings → AI."))
}

fn model_for(feature: &str, kind: catalog::Kind) -> Result<(settings::Assignment, catalog::Model), String> {
    let a = settings::assignment(feature)?;
    let m = catalog::find(&a.provider, &a.model).ok_or_else(|| format!("{} {} is not a model the editor knows. Choose another in Settings → AI.", a.provider, a.model))?;
    if m.kind != kind {
        return Err(format!("{} cannot be used for {feature}. Choose another model in Settings → AI.", m.label));
    }
    Ok((a, m))
}

fn record(feature: &str, provider: &str, model: &str, usage: Usage, seconds: f64, cost: f64, project: Option<&str>) {
    let entry = ledger::Entry {
        time: store::now_ms(),
        feature: feature.into(),
        provider: provider.into(),
        model: model.into(),
        input_tokens: usage.input,
        cached_tokens: usage.cached,
        output_tokens: usage.output,
        seconds,
        cost_usd: cost,
        project: project.map(str::to_string),
    };
    if let Err(e) = ledger::path().and_then(|p| ledger::record(&p, &entry)) {
        events::warn("ai", format!("Could not record the cost of this call: {e}"));
    }
}

fn seconds(t0: Instant) -> String {
    format!("{:.1} s", t0.elapsed().as_secs_f64())
}

pub fn structured(project: Option<&str>, req: StructuredRequest) -> Result<StructuredReply, String> {
    let (a, model) = model_for(&req.feature, catalog::Kind::Chat)?;
    let parts = resolve_parts(project, req.parts)?;
    if !model.vision && parts.iter().any(|p| matches!(p, Part::Image { .. })) {
        return Err(format!("{} cannot read images. Choose a vision model for {} in Settings → AI.", model.label, req.feature));
    }
    let content = Content { system: req.system, parts };
    let max_tokens = req.max_tokens.unwrap_or(16_000);
    let key = key(model.provider)?;
    let t0 = Instant::now();
    events::info("ai", format!("{} → {} {}", req.feature, model.provider, model.id));
    let result = match model.provider {
        "anthropic" => anthropic::structured(&key, &model, a.effort.as_deref(), &content, &req.schema, max_tokens),
        "openai" => openai::structured(&key, &model, &content, &req.schema, &req.schema_name, max_tokens),
        other => Err(format!("{other} has no chat models")),
    };
    match result {
        Ok((json, usage, served)) => {
            // Price by the model that answered (a refusal fallback may differ).
            let priced = catalog::find(model.provider, &served).unwrap_or_else(|| model.clone());
            let cost = catalog::chat_cost(&priced, usage.input, usage.cached, usage.cache_write, usage.output);
            let served = if served.is_empty() { model.id.to_string() } else { served };
            record(&req.feature, model.provider, &served, usage, 0.0, cost, project);
            let note = if served != model.id { format!(" (answered by {served})") } else { String::new() };
            events::info("ai", format!("{} ← {} in {}, {} in / {} out tokens, ${cost:.4}{note}", req.feature, model.id, seconds(t0), usage.input, usage.output));
            Ok(StructuredReply { json, billing: Billing { provider: model.provider.into(), model: served, cost_usd: cost } })
        }
        Err(e) => {
            events::error("ai", format!("{} failed after {}: {e}", req.feature, seconds(t0)));
            Err(e)
        }
    }
}

pub fn transcribe(project: Option<&str>, wav: &[u8]) -> Result<TranscribeReply, String> {
    let (_, model) = model_for("transcription", catalog::Kind::Transcribe)?;
    let secs = openai::wav_seconds(wav);
    let t0 = Instant::now();
    events::info("ai", format!("transcription → {} {} ({secs:.0} s of audio, {})", model.provider, model.id, events::size(wav.len() as u64)));
    let result = match model.provider {
        "openai" => key("openai").and_then(|k| openai::transcribe(&k, &model, wav)),
        "local" => {
            let s = settings::load()?;
            local::transcribe(&s.ai.whisper_cli, &s.ai.whisper_model, wav)
        }
        other => Err(format!("{other} cannot transcribe")),
    };
    match result {
        Ok(transcript) => {
            let cost = model.per_minute * secs / 60.0;
            record("transcription", model.provider, model.id, Usage::default(), secs, cost, project);
            events::info("ai", format!("transcription ← {} in {}, ${cost:.4}", model.id, seconds(t0)));
            Ok(TranscribeReply { transcript, billing: Billing { provider: model.provider.into(), model: model.id.into(), cost_usd: cost } })
        }
        Err(e) => {
            events::error("ai", format!("transcription failed after {}: {e}", seconds(t0)));
            Err(e)
        }
    }
}

pub fn embed(project: Option<&str>, texts: Vec<String>) -> Result<EmbedReply, String> {
    let (_, model) = model_for("embedding", catalog::Kind::Embed)?;
    if texts.is_empty() {
        return Ok(EmbedReply { vectors: vec![], billing: Billing { provider: model.provider.into(), model: model.id.into(), cost_usd: 0.0 } });
    }
    let key = key(model.provider)?;
    let t0 = Instant::now();
    let result = match model.provider {
        "openai" => openai::embed(&key, &model, &texts),
        other => Err(format!("{other} has no embedding models")),
    };
    match result {
        Ok((vectors, tokens)) => {
            let cost = model.input * tokens as f64 / 1e6;
            record("embedding", model.provider, model.id, Usage { input: tokens, ..Usage::default() }, 0.0, cost, project);
            events::info("ai", format!("embedding ← {} for {} text(s) in {}, ${cost:.5}", model.id, texts.len(), seconds(t0)));
            Ok(EmbedReply { vectors, billing: Billing { provider: model.provider.into(), model: model.id.into(), cost_usd: cost } })
        }
        Err(e) => {
            events::error("ai", format!("embedding failed: {e}"));
            Err(e)
        }
    }
}

/// Whether a saved key is accepted, without spending anything.
pub fn check_key(provider: &str) -> Result<(), String> {
    let key = key(provider)?;
    match provider {
        "anthropic" => anthropic::check_key(&key),
        "openai" => openai::check_key(&key),
        _ => Err("Unknown provider".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_intakes_parts() {
        let parts: Vec<WirePart> = serde_json::from_str(r#"[{"type":"text","text":"hi"},{"type":"image","mediaType":"image/jpeg","data":"AAAA"},{"type":"image","path":"library/files/abc.png"}]"#).unwrap();
        assert!(matches!(parts[0], WirePart::Text { .. }));
        assert!(matches!(parts[1], WirePart::Image { .. }));
        assert!(matches!(parts[2], WirePart::ImagePath { .. }));
        let resolved = resolve_parts(None, parts[..2].to_vec()).unwrap();
        assert!(matches!(&resolved[1], Part::Image { media_type, .. } if media_type == "image/jpeg"));
        assert!(resolve_parts(None, parts[2..].to_vec()).is_err());
        assert_eq!(media_type_of("a/b.JPG"), Some("image/jpeg"));
        assert_eq!(media_type_of("a/b.tiff"), None);
    }

    #[test]
    fn replies_flatten_billing() {
        let r = StructuredReply { json: serde_json::json!({"a":1}), billing: Billing { provider: "anthropic".into(), model: "m".into(), cost_usd: 0.5 } };
        let v = serde_json::to_value(r).unwrap();
        assert_eq!(v["costUsd"], 0.5);
        assert_eq!(v["json"]["a"], 1);
    }
}
