//! One HTTP client for GitHub's API and the AI providers.
//!
//! Adapted from gitidor (`src-tauri/src/http.rs`): `ureq` with rustls and the
//! platform verifier (the system trust store), blocking, because every caller
//! is already on a blocking thread. Status codes are not errors here: callers
//! get the status and the body, where the services say what was wrong.

use std::sync::OnceLock;
use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::Agent;

pub const USER_AGENT: &str = concat!("shards-editor/", env!("CARGO_PKG_VERSION"));

/// Short connect timeout, generous overall: a model analysing a video can
/// think for minutes.
pub fn api() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_global(Some(Duration::from_secs(600)))
            .user_agent(USER_AGENT)
            .tls_config(TlsConfig::builder().root_certs(RootCerts::PlatformVerifier).build())
            .build()
            .into()
    })
}

/// A transport failure, said in terms somebody can act on.
pub fn transport_error(error: &ureq::Error, service: &str) -> String {
    match error {
        ureq::Error::Timeout(_) => format!("{service} did not answer in time."),
        ureq::Error::HostNotFound | ureq::Error::ConnectionFailed | ureq::Error::Io(_) => {
            format!("Cannot reach {service}. Check the network connection; editing and committing still work offline.")
        }
        other => format!("Cannot reach {service}: {other}"),
    }
}

/// The most useful message in an API error body: GitHub's `{"message"}`, or
/// Anthropic's and OpenAI's `{"error": {"message"}}`; else the body, cut short.
pub fn error_message(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(msg) = value.pointer("/error/message").and_then(|m| m.as_str()) {
            return msg.to_string();
        }
        if let Some(msg) = value.get("message").and_then(|m| m.as_str()) {
            return msg.to_string();
        }
    }
    body.chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::error_message;

    #[test]
    fn api_errors_are_read_from_either_shape() {
        assert_eq!(error_message(r#"{"message":"Bad credentials"}"#), "Bad credentials");
        assert_eq!(error_message(r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#), "invalid x-api-key");
        assert_eq!(error_message("plain"), "plain");
    }
}
