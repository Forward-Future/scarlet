//! Incremental tailer for `agy`'s per-session `transcript.jsonl`, reporting live
//! token usage mid-turn while `session/prompt` is in flight.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::super::usage::{add_usage, gemini_transcript_step_usage, AgentUsage};
pub(super) use super::super::usage_steps::{cache_miss, steps_report, StepTokens, StepsReport};
#[cfg(test)]
use super::super::usage_steps::CacheMiss;
use crate::util::{env_get, home_dir};

/// The user's own Gemini folder, which `agy` uses when a run gives it none.
pub(super) fn user_gemini_dir(env: &HashMap<String, String>) -> PathBuf {
    env_get(env, "HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| env_get(env, "USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(home_dir)
        .join(".gemini")
}

/// Path to `agy`'s per-session `transcript.jsonl`, where completed planner steps are written mid-turn: in the run's own
/// Gemini folder (`--gemini-dir`), or the user's `~/.gemini` when the run has none.
pub fn agy_transcript_path(env: &HashMap<String, String>, gemini_dir: Option<&Path>, session_id: &str) -> Option<PathBuf> {
    if session_id.is_empty() || session_id.contains(['/', '\\']) || session_id.contains("..") {
        return None;
    }
    let gemini_dir = gemini_dir.map(Path::to_path_buf).unwrap_or_else(|| user_gemini_dir(env));
    Some(
        gemini_dir
            .join("antigravity-cli")
            .join("brain")
            .join(session_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

/// Incrementally tails `agy`'s `transcript.jsonl` to report live token counts mid-turn,
/// since `agy acp`'s `usage_update` notifications only report context-window fill (`used`/`size`).
#[derive(Debug, Default)]
pub(super) struct TranscriptUsageTailer {
    path: Option<PathBuf>,
    offset: u64,
    seen_steps: HashSet<u64>,
    turn_usage: Option<AgentUsage>,
    /// Every step of the run, across its turns, for `report`.
    steps: Vec<StepTokens>,
}

impl TranscriptUsageTailer {
    pub(super) fn open(&mut self, env: &HashMap<String, String>, gemini_dir: Option<&Path>, session_id: &str, skip_existing: bool) {
        self.path = agy_transcript_path(env, gemini_dir, session_id);
        self.offset = if skip_existing {
            self.path
                .as_ref()
                .and_then(|p| std::fs::metadata(p).ok())
                .map(|m| m.len())
                .unwrap_or(0)
        } else {
            0
        };
        self.seen_steps.clear();
        self.turn_usage = None;
        self.steps.clear();
    }

    /// The run's steps so far: how many, the peak context and the cache misses.
    pub(super) fn report(&self) -> Option<StepsReport> {
        steps_report(&self.steps)
    }

    pub(super) fn poll(&mut self, model: Option<&str>) -> Option<AgentUsage> {
        let path = self.path.as_ref()?;
        let Ok(mut file) = std::fs::File::open(path) else {
            return self.turn_usage.clone();
        };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        if len <= self.offset {
            return self.turn_usage.clone();
        }
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return self.turn_usage.clone();
        }
        let mut buf = Vec::new();
        if file.read_to_end(&mut buf).is_err() {
            return self.turn_usage.clone();
        }
        // Only consume through the last newline so a concurrently written partial line is read next time.
        let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
            return self.turn_usage.clone();
        };
        self.offset = self.offset.saturating_add((last_nl + 1) as u64);
        for line in buf[..=last_nl].split(|&b| b == b'\n') {
            if line.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            if let Some(step_usage) = gemini_transcript_step_usage(Some(&val), model) {
                let index = val.get("step_index").and_then(Value::as_u64);
                if let Some(idx) = index {
                    if !self.seen_steps.insert(idx) {
                        continue;
                    }
                }
                let step = StepTokens {
                    step: index,
                    input: step_usage.input_tokens,
                    cache_read: step_usage.cache_read_tokens,
                    cache_write: step_usage.cache_write_tokens,
                };
                // A cache miss goes in the log as its step is read, with the context Gemini then billed again uncached.
                if let Some(miss) = self.steps.last().and_then(|before| cache_miss(before, &step)) {
                    log::info!(
                        "agy cache miss at step {}: read {} of the {} tokens the step before sent",
                        miss.step.map_or_else(|| "?".to_string(), |s| s.to_string()),
                        miss.cached,
                        miss.context
                    );
                }
                self.steps.push(step);
                self.turn_usage = add_usage(self.turn_usage.take(), Some(step_usage));
            }
        }
        self.turn_usage.clone()
    }

    pub(super) fn reset_turn(&mut self) {
        self.turn_usage = None;
    }
}

#[cfg(test)]
mod steps_tests {
    use super::*;

    fn step(n: u64, input: u64, cache_read: u64) -> StepTokens {
        StepTokens { step: Some(n), input, cache_read, cache_write: 0 }
    }

    #[test]
    fn flags_a_step_that_read_far_less_from_the_cache_than_the_step_before_sent() {
        // The same steps as the TypeScript host's test, so both hosts read a run alike.
        let steps = [step(1, 26_000, 0), step(2, 2_000, 26_000), step(3, 3_000, 28_000), step(4, 120_000, 0), step(5, 1_000, 120_000), step(6, 1_000, 112_000)];
        assert_eq!(cache_miss(&steps[0], &steps[1]), None);
        assert_eq!(cache_miss(&steps[2], &steps[3]), Some(CacheMiss { step: Some(4), context: 31_000, cached: 0, missed: 31_000 }));
        assert_eq!(cache_miss(&steps[4], &steps[5]), None);
        let report = steps_report(&steps).unwrap();
        assert_eq!(
            serde_json::to_value(&report).unwrap(),
            serde_json::json!({ "steps": 6, "peakContext": 121_000, "misses": [{ "step": 4, "context": 31_000, "cached": 0, "missed": 31_000 }], "missedTokens": 31_000 })
        );
        assert_eq!(steps_report(&[]), None);
    }
}
