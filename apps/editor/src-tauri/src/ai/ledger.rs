//! What the AI calls have cost: one line per call in `usage.jsonl` in the
//! data directory, summed for Settings → AI.
//!
//! The cost of each line is computed when the call is made, from the token
//! counts the provider reports and the catalog's prices at that time.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub time: i64,
    pub feature: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub cached_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    /// Audio seconds, for transcription.
    #[serde(default)]
    pub seconds: f64,
    pub cost_usd: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub total_usd: f64,
    pub calls: usize,
    /// Since the first of this month (local time is not known here; UTC).
    pub month_usd: f64,
    pub by_provider: BTreeMap<String, f64>,
    pub by_feature: BTreeMap<String, f64>,
    pub by_model: BTreeMap<String, f64>,
    pub since: Option<i64>,
}

pub fn path() -> Result<PathBuf, String> {
    Ok(crate::store::data_dir()?.join("usage.jsonl"))
}

pub fn record(file: &Path, entry: &Entry) -> Result<(), String> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| e.to_string())?;
    writeln!(f, "{}", serde_json::to_string(entry).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

pub fn summary(file: &Path, now_ms: i64) -> Summary {
    let mut s = Summary::default();
    let Ok(text) = std::fs::read_to_string(file) else { return s };
    let month_start = month_start_ms(now_ms);
    for line in text.lines() {
        let Ok(e) = serde_json::from_str::<Entry>(line) else { continue };
        s.calls += 1;
        s.total_usd += e.cost_usd;
        if e.time >= month_start {
            s.month_usd += e.cost_usd;
        }
        *s.by_provider.entry(e.provider.clone()).or_default() += e.cost_usd;
        *s.by_feature.entry(e.feature.clone()).or_default() += e.cost_usd;
        *s.by_model.entry(format!("{}/{}", e.provider, e.model)).or_default() += e.cost_usd;
        s.since = Some(s.since.map_or(e.time, |t| t.min(e.time)));
    }
    s
}

/// Midnight UTC on the first of the month containing `ms`.
fn month_start_ms(ms: i64) -> i64 {
    let days = ms.div_euclid(86_400_000);
    // Civil date from days since the epoch (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    (days - (d - 1)) * 86_400_000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_and_sums() {
        let file = std::env::temp_dir().join(format!("shards-usage-{}-{}.jsonl", std::process::id(), crate::store::random_hex(4)));
        let e = |time: i64, provider: &str, cost: f64| Entry {
            time,
            feature: "analysis.text".into(),
            provider: provider.into(),
            model: "m".into(),
            input_tokens: 10,
            cached_tokens: 0,
            output_tokens: 5,
            seconds: 0.0,
            cost_usd: cost,
            project: None,
        };
        // 2026-12-12T12:00Z and 2026-11-30T12:00Z.
        let dec = 1_797_076_800_000i64;
        let nov = dec - 12 * 86_400_000;
        record(&file, &e(nov, "openai", 0.5)).unwrap();
        record(&file, &e(dec, "anthropic", 0.25)).unwrap();
        std::fs::OpenOptions::new().append(true).open(&file).unwrap().write_all(b"not json\n").unwrap();
        let s = summary(&file, dec);
        assert_eq!(s.calls, 2);
        assert!((s.total_usd - 0.75).abs() < 1e-12);
        assert!((s.month_usd - 0.25).abs() < 1e-12);
        assert_eq!(s.by_provider["openai"], 0.5);
        assert_eq!(s.since, Some(nov));
        assert_eq!(month_start_ms(dec), 1_796_083_200_000); // 2026-12-01T00:00Z
        let _ = std::fs::remove_file(file);
    }
}
