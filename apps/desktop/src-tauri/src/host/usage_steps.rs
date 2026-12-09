//! Shared per-step token and prompt-cache-miss reporting for Gemini, Claude Code, and Codex App Server.
//! Port of apps/agent/src/runners/usageSteps.ts.

use serde::Serialize;
use serde_json::json;

use super::runner::EventSink;
use super::types::RunnerEvent;
use super::usage::AgentUsage;

/// One model step's tokens: what it sent uncached and cached.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct StepTokens {
    pub step: Option<u64>,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl StepTokens {
    /// The context the step sent: its input, uncached and cached.
    pub fn context(&self) -> u64 {
        self.input.saturating_add(self.cache_read).saturating_add(self.cache_write)
    }

    pub fn from_usage(u: &AgentUsage, step: Option<u64>) -> Self {
        Self {
            step,
            input: u.input_tokens,
            cache_read: u.cache_read_tokens,
            cache_write: u.cache_write_tokens,
        }
    }
}

/// A step that read much less from the cache than the step before sent: the provider billed the rest uncached.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheMiss {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<u64>,
    pub context: u64,
    pub cached: u64,
    pub missed: u64,
}

/// A run's steps: how many, the largest context one sent, and its cache misses with the tokens they re-sent uncached.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepsReport {
    pub steps: usize,
    pub peak_context: u64,
    pub misses: Vec<CacheMiss>,
    pub missed_tokens: u64,
}

/// Least shortfall, in tokens and as a share of the step before's context, read as a miss rather than a trimmed prompt.
const MISS_TOKENS: u64 = 4_096;
const MISS_SHARE: f64 = 0.25;

/// Whether `step` missed the cache: a healthy cached turn reads nearly the whole prior context from cache, so a sharp
/// drop in `cache_read` relative to `before`'s context means that context was re-sent uncached.
pub fn cache_miss(before: &StepTokens, step: &StepTokens) -> Option<CacheMiss> {
    let context = before.context();
    let missed = context.saturating_sub(step.cache_read);
    (missed as f64 > (MISS_TOKENS as f64).max(context as f64 * MISS_SHARE))
        .then_some(CacheMiss { step: step.step, context, cached: step.cache_read, missed })
}

/// What a run's steps add up to, or None when the run reported no per-step counts.
pub fn steps_report(steps: &[StepTokens]) -> Option<StepsReport> {
    if steps.is_empty() {
        return None;
    }
    let misses: Vec<CacheMiss> = steps.windows(2).filter_map(|w| cache_miss(&w[0], &w[1])).collect();
    Some(StepsReport {
        steps: steps.len(),
        peak_context: steps.iter().map(StepTokens::context).max().unwrap_or(0),
        missed_tokens: misses.iter().map(|m| m.missed).sum(),
        misses,
    })
}

/// A run's steps, peak context and cache misses, as a task event (`usage_steps`, no text, so the editor sees nothing)
/// and a line of the host's log (`reportSteps` in apps/agent/src/runners/usageSteps.ts).
pub fn report_steps(_label: &str, report: &StepsReport, on_event: &EventSink) {
    let mut data = serde_json::to_value(report).unwrap_or_else(|_| json!({}));
    if let Some(map) = data.as_object_mut() {
        map.insert("kind".into(), json!("usage_steps"));
    }
    (on_event)(RunnerEvent::with("log", "", data));
    let misses = report.misses.len();
    log::info!(
        "[host] usage: {} step{}, peak context {} tokens, {} cache miss{}{}",
        report.steps,
        if report.steps == 1 { "" } else { "s" },
        report.peak_context,
        misses,
        if misses == 1 { "" } else { "es" },
        if misses > 0 { format!(" ({} tokens sent again uncached)", report.missed_tokens) } else { String::new() }
    );
}
