//! The editor's own settings: appearance, the git identity, and which AI
//! model does which job. No secrets (see `secrets.rs`).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Appearance {
    /// `system`, `light` or `dark`.
    pub theme: String,
    /// Base font size in CSS pixels.
    pub font_size: u32,
}

impl Default for Appearance {
    fn default() -> Self {
        Self { theme: "system".into(), font_size: 13 }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Git {
    /// Commit author; falls back to the GitHub login.
    pub name: String,
    pub email: String,
    /// Filled in when the token is checked.
    pub github_login: String,
}

/// One feature's model: provider (`anthropic`, `openai`, `local`), model id, and
/// for Claude models the effort level.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Ai {
    /// Feature id (`analysis.text`, `analysis.vision`, `transcription`,
    /// `embedding`, `assist`) to its model.
    pub features: BTreeMap<String, Assignment>,
    /// Analyse new library items as soon as they are added.
    pub auto_analyze: bool,
    /// whisper.cpp for local transcription: the `whisper-cli` binary and a model file.
    pub whisper_cli: String,
    pub whisper_model: String,
}

impl Default for Ai {
    fn default() -> Self {
        let a = |provider: &str, model: &str, effort: Option<&str>| Assignment {
            provider: provider.into(),
            model: model.into(),
            effort: effort.map(str::to_string),
        };
        let mut features = BTreeMap::new();
        features.insert("analysis.text".into(), a("anthropic", "claude-opus-5-5", Some("medium")));
        features.insert("analysis.vision".into(), a("anthropic", "claude-opus-5-5", Some("medium")));
        features.insert("transcription".into(), a("openai", "whisper-1", None));
        features.insert("embedding".into(), a("openai", "text-embedding-3-small", None));
        features.insert("assist".into(), a("anthropic", "claude-opus-5-5", Some("medium")));
        Self { features, auto_analyze: true, whisper_cli: String::new(), whisper_model: String::new() }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub appearance: Appearance,
    pub git: Git,
    pub ai: Ai,
}

const FILE: &str = "settings.json";

pub fn load() -> Result<Settings, String> {
    let mut s: Settings = crate::store::read_json(FILE)?;
    // A feature added in a later version gets its default model.
    for (k, v) in Ai::default().features {
        s.ai.features.entry(k).or_insert(v);
    }
    Ok(s)
}

pub fn save(settings: &Settings) -> Result<(), String> {
    crate::store::write_json(FILE, settings)
}

pub fn assignment(feature: &str) -> Result<Assignment, String> {
    load()?
        .ai
        .features
        .get(feature)
        .cloned()
        .ok_or_else(|| format!("No model is assigned to {feature}. Choose one in Settings → AI."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_fill_missing_fields() {
        let s: Settings = serde_json::from_str(r#"{"appearance":{"theme":"dark"}}"#).unwrap();
        assert_eq!(s.appearance.theme, "dark");
        assert_eq!(s.appearance.font_size, 13);
        assert_eq!(s.ai.features["transcription"].model, "whisper-1");
        let back: Settings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }
}
