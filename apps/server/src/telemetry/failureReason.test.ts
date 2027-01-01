import type { FailureReason, Task } from "@scarlet/shared";
import { exportSaveFailureReason, FAILURE_REASONS } from "@scarlet/shared";
import { describe, expect, it } from "vitest";
import { renderFailureReason, taskFailureReason } from "./failureReason.js";

const agentTask = (error: string | undefined, extra: Partial<Task> = {}) =>
  taskFailureReason({ kind: "edit", error, ...extra });
const transcription = (error: string | undefined, extra: Partial<Task> = {}) =>
  taskFailureReason({ kind: "transcribe", error, ...extra });

describe("a failed request's reason", () => {
  // The words the desktop host, the agent CLIs and the engine leave on a task that fails, most within seconds of starting.
  it.each<[string, FailureReason]>([
    ["claude CLI not found on PATH", "agent_not_installed"],
    ["codex CLI not found on PATH", "agent_not_installed"],
    ["spawn /Users/me/Library/Application Support/npm/bin/claude", "agent_not_installed"],
    ["spawn claude ENOENT", "agent_not_installed"],
    ["C:\\npm\\codex.cmd runs no copy of @openai/codex Scarlet can find; use a native or npm agent CLI instead of a batch launcher", "agent_not_installed"],
    ["spawn C:\\Users\\ed\\AppData\\Local\\Volta\\bin\\node.exe: program not found", "agent_not_installed"],
    ["claude exited with code 1: error: unknown option '--tools'", "agent_incompatible"],
    ["codex exited with code 2: error: unexpected argument '--ignore-rules' found", "agent_incompatible"],
    ["codex exited with code 1: Error loading config.toml: unknown variant `mxc`, expected one of `elevated`, `unelevated`", "agent_incompatible"],
    ["Codex App Server thread/start failed: failed to load AGENTS.md instructions for environment 'local': failed to prepare fs sandbox: failed to prepare MXC sandbox: native MXC is unavailable on this executor (code -32603)", "agent_incompatible"],
    ["Codex App Server initialize failed: error: unrecognized subcommand 'app-server'", "agent_incompatible"],
    ["Invalid API key · Please run /login", "agent_not_signed_in"],
    ["claude exited with code 1: Not logged in · Please run /login", "agent_not_signed_in"],
    ["OAuth token has expired. Please obtain a new token or refresh your existing token.", "agent_not_signed_in"],
    ["unexpected status 401 Unauthorized: Missing bearer or basic authentication in header", "agent_not_signed_in"],
    ["Authentication required. Run agy login.", "agent_not_signed_in"],
    ["Not signed in to Gemini. Sign in to Gemini in Settings, then try again.", "agent_not_signed_in"],
    ["Claude AI usage limit reached|1763928000", "rate_limited"],
    ["You've hit your usage limit. Upgrade to Pro or try again in 3 hours.", "rate_limited"],
    ["5-hour limit reached ∙ resets 3pm", "rate_limited"],
    ["rate limited", "rate_limited"],
    ["Gemini session/prompt failed: [429] RESOURCE_EXHAUSTED: Quota exceeded for quota metric", "rate_limited"],
    ["Credit balance is too low", "rate_limited"],
    // The limit that ran out is named: one model's, or what the account may spend.
    ["You've hit your Opus limit · resets 10:35pm (America/Los_Angeles)", "rate_limited"],
    ["You've hit your individual spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage", "rate_limited"],
    ["You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage", "rate_limited"],
    ["You've hit your team's pooled group budget · ask your admin to raise it at https://claude.ai/admin-settings/usage", "rate_limited"],
    ["You hit your spend cap set in your workspace. Increase your spend cap to continue.", "rate_limited"],
    ["You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.", "rate_limited"],
    ["There's an issue with the selected model (claude-opus-9). It may not exist or you may not have access to it.", "model_unavailable"],
    ["The 'gpt-9-codex' model is not supported when using Codex with a ChatGPT account.", "model_unavailable"],
    ["Gemini session/new failed: models/gemini-9 is not found for API version v1beta", "model_unavailable"],
    ["Scarlet's MCP server failed to start, so Claude Code had no editing tools.", "tools_unavailable"],
    ["API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", "provider_error"],
    ["unexpected status 500 Internal Server Error", "provider_error"],
    ["unexpected status 408 Request Timeout", "provider_error"],
    ["API Error: Request timed out.", "provider_error"],
    ["Our servers are experiencing high traffic right now, please try again in a minute.", "provider_error"],
    ["Selected model is at capacity. Please try a different model.", "provider_error"],
    ["We’re currently experiencing high demand, which may cause temporary errors.", "provider_error"],
    // It names the usage limit only to say it isn't the one, and can end on the provider's own words about a limit.
    ["API Error: Server is temporarily limiting requests (not your usage limit) · Error", "provider_error"],
    ["API Error: Server is temporarily limiting requests (not your usage limit) · Number of concurrent connections has exceeded your rate limit", "provider_error"],
    // The provider answered, and refused the request as sent: it would refuse it the same way again.
    ["API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 215204 tokens > 200000 maximum\"},\"request_id\":\"req_011CVx3Lw4\"}", "request_rejected"],
    ["claude exited with code 1: API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"messages.41.content.1.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes\"}}", "request_rejected"],
    ["API Error: 413 {\"type\":\"error\",\"error\":{\"type\":\"request_too_large\",\"message\":\"Request exceeds the maximum size\"}}", "request_rejected"],
    ["API Error: 400 due to tool use concurrency issues. Run /rewind to recover the conversation.", "request_rejected"],
    ["unexpected status 400 Bad Request: {\"error\":{\"message\":\"Your input exceeds the context window of this model.\",\"type\":\"invalid_request_error\"}}", "request_rejected"],
    ["unexpected status 422 Unprocessable Entity", "request_rejected"],
    ["Gemini session/prompt failed: [400] Request contains an invalid argument.", "request_rejected"],
    ["agent executor error: generating and executing: resolving message[76] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824", "request_rejected"],
    ["stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)", "network"],
    ["API Error: Connection error.", "network"],
    ["getaddrinfo ENOTFOUND api.anthropic.com", "network"],
    ["Couldn’t reach Gemini: check your internet connection, then try again.", "network"],
    ["Couldn’t reach Gemini: it took too long to start. Try again.", "network"],
    ["timed out after 45 minutes, the limit for one agent run", "timeout"],
    ["stalled: the agent wrote nothing for 10 minutes", "timeout"],
    ["claude exited with code 137", "crashed"],
    ["codex exited with code null: thread 'main' panicked at core/src/lib.rs", "crashed"],
    ["Codex App Server stopped taking input", "crashed"],
    ["Gemini ended with stopReason refusal", "crashed"],
    ["agent failed", "crashed"],
    ["Error: ENOSPC: no space left on device, write", "out_of_disk"],
    ["Could not deliver the editor question: engine returned 409", "other"],
    ["The requested skill was not saved. Request it again from the approved change.", "other"],
    ["Scarlet could not finish the cut using your answer. Your answer is saved.", "other"],
    // The editor's own words in a title or a request, and a tool's, say these things too.
    ["The title “You've hit your Opus limit” runs past the edge of the frame.", "other"],
    ["Couldn’t place “We’re currently experiencing high demand” over the speaker.", "other"],
    ["Couldn’t fit “You've hit your team's pooled group budget” over the speaker.", "other"],
    ["Couldn’t make the drums hit your ears at the limit you asked for.", "other"],
    ["The folder for finished videos is at capacity.", "other"],
  ])("%s → %s", (error, reason) => {
    expect(agentTask(error)).toBe(reason);
  });

  it("is other when nothing was said", () => {
    expect(agentTask(undefined)).toBe("other");
    expect(agentTask("")).toBe("other");
  });

  it("is interrupted when the host or the engine stopped the run, and crashed when its worker went missing", () => {
    expect(agentTask("The editing request was interrupted before a result was saved.", { interrupted: true })).toBe("interrupted");
    expect(agentTask("The agent was interrupted after saving changes.", { interrupted: true, lostWorker: true })).toBe("crashed");
    // A run the host stopped at its limit is interrupted too, and says why.
    expect(agentTask("timed out after 45 minutes, the limit for one agent run", { interrupted: true })).toBe("timeout");
  });

  it.each<[string, FailureReason]>([
    ["transcription provider \"whispercpp\" is not configured", "transcription_model_missing"],
    ["no openai", "transcription_model_missing"],
    ["Could not download the local model ggml-base.bin: fetch failed. Retry transcription to try again.", "network"],
    ["Could not download the local model ggml-base.bin: download stalled. Retry transcription to try again.", "network"],
    ["Could not download the local model ggml-base.bin: model checksum mismatch.", "transcription_model_missing"],
    ["Could not download the local model ggml-base.bin: EPERM: operation not permitted, rename 'test.part'", "file_access"],
    ["The installed Scarlet engine is missing its Uhm runtime.", "transcription_model_missing"],
    ["spawn ENOENT", "transcription_model_missing"],
    ["whisper-cli exited with code 11: error: failed to read audio file 'a.wav'", "media_unreadable"],
    ["No complete PCM audio in the analysis window.", "media_unreadable"],
    ["recording unavailable", "media_unreadable"],
    ["Scarlet couldn’t reach OpenAI: check your internet connection, then try again.", "network"],
    ["HTTP 429", "rate_limited"],
    ["/usr/local/bin/ffmpeg exited with code 1: Stream map '0:a:5' matches no streams.", "ffmpeg_error"],
    ["ffmpeg.exe exited with code -22", "ffmpeg_error"],
    ["ffmpeg.exe exited with code 3221225477", "crashed"],
    ["ffmpeg exited with code null", "crashed"],
    ["whisper-cli was killed", "crashed"],
    ["ggml_vulkan: device lost", "crashed"],
    ["Transcription was turned off.", "other"],
  ])("transcription: %s → %s", (error, reason) => {
    expect(transcription(error)).toBe(reason);
  });

  it("an interrupted transcription is interrupted", () => {
    expect(transcription("Transcription was interrupted.", { interrupted: true })).toBe("interrupted");
    expect(transcription("Transcription was interrupted.")).toBe("interrupted");
  });

  it("classifies wrapped transcription failures using the underlying helper error detail", () => {
    const plain = "Scarlet couldn’t transcribe this recording.";
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "/app/ffmpeg exited with code 1: Invalid data found when processing input")).toBe("media_unreadable");
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "C:\\Scarlet\\whisper-cli.exe failed to start: spawn C:\\Scarlet\\whisper-cli.exe ENOENT")).toBe("transcription_model_missing");
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "whisper-cli.exe failed: failed to load model 'ggml-base.bin'")).toBe("transcription_model_missing");
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "whisper-cli.exe failed: whisper_full failed")).toBe("crashed");
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "whisper-cli.exe exited with signal SIGSEGV")).toBe("crashed");
    expect(taskFailureReason({ kind: "transcribe", error: plain }, "ffmpeg exited with code 1: No space left on device")).toBe("out_of_disk");
  });

  it("only ever names a listed reason", () => {
    for (const error of ["", "anything at all", "/Users/me/Secret film.mov", "claude exited with code 1", "API Error: 413 request_too_large"]) {
      expect(FAILURE_REASONS).toContain(agentTask(error));
      expect(FAILURE_REASONS).toContain(transcription(error));
      expect(FAILURE_REASONS).toContain(renderFailureReason({ error }));
    }
  });
});

describe("a failed export's reason", () => {
  it.each<[{ error?: string; errorDetail?: string }, FailureReason]>([
    [{ error: "There isn’t enough free disk space to render this: free some space, then try again." }, "out_of_disk"],
    [{ error: "Interrupted render has no saved settings. Request a new render." }, "interrupted"],
    [{ error: "Scarlet can’t find “Interview.mov” in this project’s files." }, "media_unreadable"],
    [{ error: "Scarlet can’t read “Interview.mov” in this project’s files." }, "media_unreadable"],
    [{ error: "Scarlet couldn’t render the video. Try once more.",
      errorDetail: "ffmpeg exited with code 1" }, "ffmpeg_error"],
    [{ error: "Scarlet couldn’t render the video. Try once more.", errorDetail: "EBUSY: resource busy or locked, rename 'a' -> 'b'" }, "file_access"],
    [{ error: "Scarlet couldn’t render the video. Try once more." }, "other"],
    [{ errorDetail: "ffmpeg exited with code -22" }, "ffmpeg_error"],
    [{ errorDetail: "ffmpeg exited with code 4294967274" }, "ffmpeg_error"],
    [{ errorDetail: "ffmpeg exited with code 3221225477" }, "crashed"],
    [{ errorDetail: "ffmpeg exited with code -1073740791" }, "crashed"],
    [{ errorDetail: "ffmpeg exited with code 1: No space left on device" }, "out_of_disk"],
    [{ error: "render produced an empty file" }, "crashed"],
    [{ error: "A source changed during the render. Request a new render." }, "other"],
    [{}, "other"],
  ])("%j → %s", (render, reason) => {
    expect(renderFailureReason(render)).toBe(reason);
  });

  it("classifies credit-requirement messages and classified OpenCode errors", () => {
    expect(agentTask("Couldn’t finish: sample-model requires usage credits.")).toBe("rate_limited");
    expect(agentTask("sample-model requires extra credits to continue.")).toBe("rate_limited");
    expect(agentTask("OpenCode hit a usage limit or rate limit. Switch models or check your provider account, then try again.")).toBe("rate_limited");
    expect(agentTask("OpenCode’s provider rejected the request. Check the request or choose another model, then try again.")).toBe("request_rejected");
    expect(agentTask("OpenCode couldn’t reach its model provider because of a network error.")).toBe("network");
    expect(agentTask("OpenCode’s provider is temporarily overloaded or returning an internal server error.")).toBe("provider_error");
  });

  it.each<[string | undefined, FailureReason]>([
    ["No space left on device (os error 28)", "out_of_disk"],
    ["Could not replace the destination file (Access is denied. (os error 5))", "file_access"],
    ["The export stopped arriving from the engine.", "network"],
    ["No such file or directory (os error 2)", "media_unreadable"],
    ["Export destination expired", "interrupted"],
    ["Operation not supported (os error 45)", "other"],
    [undefined, "other"],
  ])("exportSaveFailureReason(%j) → %s", (message, expected) => {
    expect(exportSaveFailureReason(message)).toBe(expected);
  });
});
