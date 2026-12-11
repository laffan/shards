//! The models the editor offers and what they cost.
//!
//! Prices are US dollars, as published by each provider; they were checked on
//! 2026-12-11 against https://platform.claude.com/docs/en/about-claude/pricing
//! and https://developers.openai.com/api/docs/pricing. They change: when a
//! price here is wrong, the spend shown in Settings is wrong by the same
//! factor, so update this table (one line per model) when providers change
//! theirs. Long-context surcharges (OpenAI above 272K input tokens, Claude
//! Haiku 5.5 above 100K) are included where they apply.

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Text in, text out (and images in, where `vision`).
    Chat,
    Transcribe,
    Embed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub provider: &'static str,
    pub id: &'static str,
    pub label: &'static str,
    pub kind: Kind,
    pub vision: bool,
    /// Accepts `output_config.effort` (Claude) .
    pub effort: bool,
    /// Supports server-side refusal fallbacks (Claude).
    pub fallbacks: bool,
    /// Per million input tokens.
    pub input: f64,
    /// Per million cached input tokens (cache reads).
    pub cached_input: f64,
    /// Per million output tokens.
    pub output: f64,
    /// Above this many input tokens, `long_input` and `long_output` apply instead.
    pub long_context: Option<u64>,
    pub long_input: f64,
    pub long_output: f64,
    /// Transcription: per minute of audio.
    pub per_minute: f64,
    /// Whether transcription returns segment timestamps.
    pub timestamps: bool,
    pub note: &'static str,
}

const fn chat(provider: &'static str, id: &'static str, label: &'static str, input: f64, cached: f64, output: f64) -> Model {
    Model {
        provider,
        id,
        label,
        kind: Kind::Chat,
        vision: true,
        effort: false,
        fallbacks: false,
        input,
        cached_input: cached,
        output,
        long_context: None,
        long_input: 0.0,
        long_output: 0.0,
        per_minute: 0.0,
        timestamps: false,
        note: "",
    }
}

const fn claude(id: &'static str, label: &'static str, input: f64, cached: f64, output: f64, fallbacks: bool) -> Model {
    let mut m = chat("anthropic", id, label, input, cached, output);
    m.effort = true;
    m.fallbacks = fallbacks;
    m
}

const fn openai_long(id: &'static str, label: &'static str, input: f64, cached: f64, output: f64, long_input: f64, long_output: f64) -> Model {
    let mut m = chat("openai", id, label, input, cached, output);
    m.long_context = Some(272_000);
    m.long_input = long_input;
    m.long_output = long_output;
    m
}

const fn transcribe(id: &'static str, label: &'static str, per_minute: f64, timestamps: bool, note: &'static str) -> Model {
    let mut m = chat("openai", id, label, 0.0, 0.0, 0.0);
    m.kind = Kind::Transcribe;
    m.vision = false;
    m.per_minute = per_minute;
    m.timestamps = timestamps;
    m.note = note;
    m
}

const fn embed(id: &'static str, label: &'static str, input: f64) -> Model {
    let mut m = chat("openai", id, label, input, 0.0, 0.0);
    m.kind = Kind::Embed;
    m.vision = false;
    m
}

pub fn models() -> Vec<Model> {
    let mut haiku = claude("claude-haiku-5-5", "Claude Haiku 5.5", 0.10, 0.01, 0.50, false);
    haiku.long_context = Some(100_000);
    haiku.long_input = 0.50;
    haiku.long_output = 2.50;
    let mut haiku45 = claude("claude-haiku-4-5", "Claude Haiku 4.5", 1.0, 0.10, 5.0, false);
    haiku45.effort = false;
    let mut whisper_local = transcribe("whisper.cpp", "whisper.cpp (local)", 0.0, true, "Runs on this computer; set the binary and model in Settings → AI.");
    whisper_local.provider = "local";
    vec![
        // Anthropic. Cache reads: 0.025x input on Fable 5.2, 0.05x on Opus 5.5 and Sonnet 5.5, 0.1x elsewhere.
        claude("claude-opus-5-5", "Claude Opus 5.5", 4.0, 0.20, 20.0, true),
        claude("claude-fable-5-2", "Claude Fable 5.2", 8.0, 0.20, 40.0, true),
        claude("claude-sonnet-5-5", "Claude Sonnet 5.5", 2.0, 0.10, 10.0, true),
        haiku,
        claude("claude-opus-5", "Claude Opus 5", 5.0, 0.50, 25.0, true),
        claude("claude-sonnet-5", "Claude Sonnet 5", 2.0, 0.20, 10.0, false),
        claude("claude-opus-4-8", "Claude Opus 4.8", 5.0, 0.50, 25.0, false),
        claude("claude-sonnet-4-6", "Claude Sonnet 4.6", 3.0, 0.30, 15.0, false),
        haiku45,
        // OpenAI, standard tier.
        openai_long("gpt-6.2-astra", "GPT-6.2 Astra", 8.0, 0.40, 40.0, 16.0, 60.0),
        chat("openai", "gpt-6.2-sol", "GPT-6.2 Sol", 2.0, 0.10, 10.0),
        chat("openai", "gpt-6.1-terra", "GPT-6.1 Terra", 1.0, 0.05, 5.0),
        chat("openai", "gpt-6-luna", "GPT-6 Luna", 0.10, 0.01, 0.50),
        chat("openai", "gpt-5.6-sol", "GPT-5.6 Sol", 5.0, 0.50, 30.0),
        chat("openai", "gpt-5.6-terra", "GPT-5.6 Terra", 2.0, 0.20, 12.0),
        chat("openai", "gpt-5.6-luna", "GPT-5.6 Luna", 0.20, 0.02, 1.20),
        chat("openai", "gpt-5.4-mini", "GPT-5.4 mini", 0.75, 0.075, 4.50),
        chat("openai", "gpt-5.4-nano", "GPT-5.4 nano", 0.20, 0.02, 1.25),
        // Transcription.
        transcribe("whisper-1", "Whisper", 0.006, true, "The only OpenAI model that returns timestamps. OpenAI has deprecated it (shutdown announced for 2027-02-26)."),
        transcribe("gpt-transcribe", "GPT Transcribe", 0.0045, false, "No timestamps; moments are spread over the recording by sentence."),
        transcribe("gpt-4o-transcribe", "GPT-4o Transcribe", 0.006, false, "No timestamps."),
        transcribe("gpt-4o-mini-transcribe", "GPT-4o mini Transcribe", 0.003, false, "No timestamps."),
        whisper_local,
        // Embeddings.
        embed("text-embedding-3-small", "text-embedding-3-small", 0.02),
        embed("text-embedding-3-large", "text-embedding-3-large", 0.13),
    ]
}

pub fn find(provider: &str, id: &str) -> Option<Model> {
    models().into_iter().find(|m| m.provider == provider && m.id == id)
}

/// The cost of a chat call. `input` counts every input token, cached or not.
pub fn chat_cost(m: &Model, input: u64, cached: u64, cache_write: u64, output: u64) -> f64 {
    let long = m.long_context.is_some_and(|limit| input > limit);
    let (rate_in, rate_out) = if long { (m.long_input, m.long_output) } else { (m.input, m.output) };
    let fresh = input.saturating_sub(cached).saturating_sub(cache_write) as f64;
    // Cache writes (5-minute) are 1.25x input on Claude; the editor does not ask for caching, so this is rarely non-zero.
    (fresh * rate_in + cached as f64 * m.cached_input + cache_write as f64 * rate_in * 1.25 + output as f64 * rate_out) / 1e6
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn costs() {
        let opus = find("anthropic", "claude-opus-5-5").unwrap();
        // 10K in, 2K out: 0.04 + 0.04.
        assert!((chat_cost(&opus, 10_000, 0, 0, 2_000) - 0.08).abs() < 1e-9);
        let haiku = find("anthropic", "claude-haiku-5-5").unwrap();
        assert!((chat_cost(&haiku, 200_000, 0, 0, 0) - 0.10).abs() < 1e-9, "long-context rate above 100K");
        let mini = find("openai", "gpt-5.4-mini").unwrap();
        assert!((chat_cost(&mini, 1_000_000, 500_000, 0, 0) - (0.375 + 0.0375)).abs() < 1e-9);
        assert_eq!(find("openai", "whisper-1").unwrap().kind, Kind::Transcribe);
        let ids: Vec<_> = models().iter().map(|m| (m.provider, m.id)).collect();
        let mut unique = ids.clone();
        unique.dedup();
        assert_eq!(ids.len(), unique.len());
    }
}
