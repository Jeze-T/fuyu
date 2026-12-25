//! Lookup English phonetics without coupling dictionary availability to translation.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

const CACHE_CAPACITY: usize = 128;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Pronunciation {
    ipa: String,
    locale: Option<&'static str>,
}

#[derive(Deserialize)]
struct Entry {
    phonetic: Option<String>,
    #[serde(default)]
    phonetics: Vec<Phonetic>,
}

#[derive(Deserialize)]
struct Phonetic {
    text: Option<String>,
    audio: Option<String>,
}

#[derive(Default)]
pub(super) struct Dictionary {
    entries: Mutex<VecDeque<(String, Vec<Pronunciation>)>>,
}

pub(super) fn english_word(text: &str) -> Option<String> {
    let word = text
        .trim()
        .trim_matches(|ch| {
            matches!(
                ch,
                '.' | ',' | '!' | '?' | ':' | ';' | '"' | '\'' | '‘' | '’' | '“' | '”' | '(' | ')'
            )
        })
        .replace('’', "'");
    let bytes = word.as_bytes();
    if bytes.len() <= 64
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.last().is_some_and(u8::is_ascii_alphabetic)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphabetic() || matches!(*byte, b'-' | b'\''))
    {
        Some(word.to_ascii_lowercase())
    } else {
        None
    }
}

impl Dictionary {
    pub(super) async fn lookup(
        &self,
        client: &reqwest::Client,
        word: &str,
    ) -> Option<Vec<Pronunciation>> {
        if let Some((_, value)) = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .find(|(key, _)| key == word)
        {
            return Some(value.clone());
        }

        let value = fetch(client, word).await?;
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if entries.len() >= CACHE_CAPACITY {
            entries.pop_front();
        }
        entries.push_back((word.to_owned(), value.clone()));
        Some(value)
    }
}

async fn fetch(client: &reqwest::Client, word: &str) -> Option<Vec<Pronunciation>> {
    let mut response = client
        .get(format!(
            "https://api.dictionaryapi.dev/api/v2/entries/en/{word}"
        ))
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Some(Vec::new());
    }
    let mut body = Vec::new();
    response = response.error_for_status().ok()?;
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(extract(serde_json::from_slice(&body).ok()?))
}

fn extract(entries: Vec<Entry>) -> Vec<Pronunciation> {
    let mut result = Vec::new();
    for entry in entries {
        let phonetics = entry.phonetics.into_iter().filter_map(|phonetic| {
            let ipa = ipa_text(phonetic.text.as_deref()?)?;
            let locale = phonetic.audio.as_deref().and_then(audio_locale);
            Some(Pronunciation { ipa, locale })
        });
        for item in phonetics {
            if !result.contains(&item) {
                result.push(item);
            }
        }
        if result.is_empty() {
            if let Some(ipa) = entry.phonetic.as_deref().and_then(ipa_text) {
                result.push(Pronunciation { ipa, locale: None });
            }
        }
    }
    let regional = result.iter().any(|item| item.locale.is_some());
    if regional {
        result.retain(|item| item.locale.is_some());
    }
    result.truncate(4);
    result
}

fn ipa_text(value: &str) -> Option<String> {
    let value = value.trim().trim_matches('/');
    (!value.is_empty() && value.chars().count() <= 80).then(|| format!("/{value}/"))
}

fn audio_locale(audio: &str) -> Option<&'static str> {
    let filename = audio.rsplit('/').next()?;
    if filename.contains("-uk.") || filename.contains("_gb_") {
        Some("en-GB")
    } else if filename.contains("-us.") || filename.contains("_us_") {
        Some("en-US")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookup_only_accepts_a_single_english_word() {
        assert_eq!(english_word(" “Apple!” ").as_deref(), Some("apple"));
        assert_eq!(english_word("isn’t").as_deref(), Some("isn't"));
        for text in ["two words", "hello/world", "苹果", "123", ""] {
            assert_eq!(english_word(text), None);
        }
    }

    #[test]
    fn distinct_regional_pronunciations_are_preserved() {
        let entries = serde_json::from_str(
            r#"[{
            "phonetic": "/test/", "phonetics": [
              {"text": "/test/", "audio": "https://example.test/test-uk.mp3"},
              {"text": "test", "audio": "https://example.test/test-us.mp3"},
              {"text": "test", "audio": "https://example.test/test-us.mp3"}
            ]
        }]"#,
        )
        .unwrap();
        let rows = extract(entries);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].ipa, "/test/");
        assert_eq!(rows[0].locale, Some("en-GB"));
        assert_eq!(rows[1].locale, Some("en-US"));
    }
}
