import type { AgentUsage } from "@scarlet/shared";
import { describe, expect, it } from "vitest";
import { claudeRunUsage, claudeStepsReport, newClaudeState, parseClaudeLine } from "./claude.js";
import { newCodexState, parseCodexLine } from "./codexParse.js";
import { newGeminiState, parseGeminiLine } from "./geminiAcp.js";
import { addUsage, claudeUsage, codexUsage, geminiTranscriptStepUsage, geminiUsage, tokenCount } from "./usage.js";

const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

/** Input, output, cache read and cache write tokens. */
type Counts = [number, number, number, number];
const counts = (usage: AgentUsage | undefined) => [usage?.inputTokens, usage?.outputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens];
/**
 * A message as Claude Code prints it, with the count it began with: its output is hardly there. `helper` is the call
 * that started the helper it is from.
 */
const message = (id: string, [input, output, read, write]: Counts, helper: string | null = null) => JSON.stringify({
  type: "assistant", parent_tool_use_id: helper, message: { id, model: "sample-model", content: [{ type: "text", text: id }],
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } },
});
/** The result line of one turn. A newer Claude Code also says what each model used since the line before. */
const turnEnd = ([input, output, read, write]: Counts, since?: Record<string, Counts>) => JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: "Done.",
  usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write },
  ...(since && { model_usage_since_last_result: Object.fromEntries(Object.entries(since).map(([model, [i, o, r, w]]) =>
    [model, { inputTokens: i, outputTokens: o, cacheReadInputTokens: r, cacheCreationInputTokens: w }])) }),
});

describe("token usage", () => {
  it("takes Claude's result totals and session model", () => {
    const st = newClaudeState();
    for (const line of [
      '{"type":"system","subtype":"init","model":"claude-opus-5-5","mcp_servers":[{"name":"scarlet","status":"connected"}]}',
      '{"type":"assistant","message":{"id":"msg_1","model":"claude-opus-5-5","content":[{"type":"text","text":"Hi"}],"usage":{"input_tokens":3,"output_tokens":1}}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"Done","total_cost_usd":0.42,"usage":{"input_tokens":10,"output_tokens":200,"cache_read_input_tokens":3000,"cache_creation_input_tokens":400}}',
    ]) parseClaudeLine(line, st);
    expect(claudeRunUsage(st)).toEqual({ model: "claude-opus-5-5", inputTokens: 10, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 400, reasoningTokens: 0 });
  });

  it("sums Claude's per-message usage when the run stops before its result", () => {
    const st = newClaudeState();
    for (const line of [
      // One API message split across lines: only its last count is kept.
      '{"type":"assistant","message":{"id":"msg_1","content":[{"type":"text","text":"a"}],"usage":{"input_tokens":5,"output_tokens":1,"cache_read_input_tokens":100}}}',
      '{"type":"assistant","message":{"id":"msg_1","content":[{"type":"tool_use","id":"t1","name":"mcp__scarlet__task_question","input":{"text":"Keep?"}}],"usage":{"input_tokens":5,"output_tokens":9,"cache_read_input_tokens":100}}}',
      '{"type":"assistant","message":{"id":"msg_2","content":[{"type":"text","text":"b"}],"usage":{"input_tokens":2,"output_tokens":4,"cache_creation_input_tokens":50}}}',
    ]) parseClaudeLine(line, st);
    expect(claudeRunUsage(st, "opus")).toEqual({ ...zero, model: "opus", inputTokens: 7, outputTokens: 13, cacheReadTokens: 100, cacheWriteTokens: 50 });
  });

  it("counts what Claude wrote as each message ends, not the count it opened with", () => {
    // The order of claude 2.1.351 with --include-partial-messages: a tool's result can come before its message ends, and
    // a helper's message comes while the run's own next one is being written. The result leaves the helper out.
    const st = newClaudeState();
    const seen = [
      '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":3,"cache_read_input_tokens":20000,"cache_creation_input_tokens":900,"output_tokens":2}}},"parent_tool_use_id":null}',
      '{"type":"assistant","message":{"id":"msg_1","model":"claude-opus-5-5","content":[{"type":"tool_use","id":"t1","name":"mcp__scarlet__timeline_get","input":{}}],"usage":{"input_tokens":3,"cache_read_input_tokens":20000,"cache_creation_input_tokens":900,"output_tokens":2}},"parent_tool_use_id":null}',
      '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"parent_tool_use_id":null}',
      '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5000}},"parent_tool_use_id":null}',
      '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_3","model":"claude-opus-5-5","usage":{"input_tokens":3,"cache_read_input_tokens":20900,"cache_creation_input_tokens":100,"output_tokens":2}}},"parent_tool_use_id":null}',
      '{"type":"assistant","message":{"id":"msg_2","model":"claude-opus-5-5","content":[{"type":"text","text":"It looks fine."}],"usage":{"input_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,"output_tokens":2}},"parent_tool_use_id":"t0"}',
      '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3000}},"parent_tool_use_id":null}',
      '{"type":"result","subtype":"success","is_error":false,"result":"Done","usage":{"input_tokens":6,"cache_read_input_tokens":40900,"cache_creation_input_tokens":1000,"output_tokens":8000}}',
    ].map(line => {
      parseClaudeLine(line, st);
      const u = claudeRunUsage(st)!;
      return [u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.outputTokens];
    });
    expect(seen).toEqual([
      [3, 20000, 900, 2], [3, 20000, 900, 2], [3, 20000, 900, 2], [3, 20000, 900, 5000],
      [6, 40900, 1000, 5002], [13, 41000, 1050, 5004], [13, 41000, 1050, 8002], [13, 41000, 1050, 8002],
    ]);
    expect(st.messageOrder).toEqual(["msg_1", "msg_3", "msg_2"]);
  });

  // The counts are those of runs of claude 2.1.345: a command or a helper that ends in the background starts another
  // turn, and each turn ends in a result line of its own.
  it("adds up the turns and the helpers of a Claude run", () => {
    const used = (lines: string[]) => {
      const st = newClaudeState();
      for (const line of lines) parseClaudeLine(line, st);
      return counts(claudeRunUsage(st));
    };
    // A command left in the background. Its turn counts from its first message on.
    let run = [message("m1", [2000, 3, 0, 10000]), message("m2", [300, 3, 10000, 3000]),
      turnEnd([2300, 7000, 10000, 13000], { "sample-model": [2300, 7000, 10000, 13000] })];
    expect(used(run)).toEqual([2300, 7000, 10000, 13000]);
    run.push(message("m3", [300, 3, 13000, 500]));
    expect(used(run)).toEqual([2600, 7003, 23000, 13500]);
    run.push(turnEnd([300, 700, 13000, 500], { "sample-model": [300, 700, 13000, 500] }));
    expect(used(run)).toEqual([2600, 7700, 23000, 13500]);

    // A helper's tokens are in no turn's own count.
    run = [message("m1", [2000, 3, 0, 10000]), message("m2", [300, 3, 10000, 1500]),
      message("h1", [1000, 3, 0, 4000], "t1"), message("h2", [200, 3, 4000, 2500], "t1"), message("m3", [300, 3, 11500, 900]),
      turnEnd([2300, 2300, 10000, 11500], { "sample-model": [2600, 2900, 21500, 12400], "sample-model-small": [1200, 6000, 4000, 6500] })];
    expect(used(run)).toEqual([3800, 8900, 25500, 18900]);
    // The next line has nothing new to add.
    run.push(turnEnd([300, 600, 11500, 900], {}));
    expect(used(run)).toEqual([3800, 8900, 25500, 18900]);

    // An older Claude Code gives each turn's own count and no more. The messages count wherever they say more.
    run = [message("m1", [2000, 3, 0, 10000]), turnEnd([2300, 7000, 10000, 13000]), message("m3", [300, 3, 13000, 500])];
    expect(used(run)).toEqual([2300, 7000, 13000, 13000]);
    run.push(turnEnd([300, 700, 13000, 500]));
    expect(used(run)).toEqual([2300, 700, 13000, 10500]);
  });

  // The engine reads off the largest step whether a follow-up can carry on in the session, and a helper's isn't in it.
  it("keeps a helper's messages out of a Claude run's steps", () => {
    const st = newClaudeState();
    for (const line of [message("m1", [100, 3, 0, 60000]), message("h1", [4, 3, 0, 130000], "t1"), message("m2", [50, 3, 60100, 1500])]) parseClaudeLine(line, st);
    expect(claudeStepsReport(st)).toMatchObject({ steps: 2, peakContext: 61650, misses: [] });
    expect(counts(claudeRunUsage(st))).toEqual([154, 9, 60100, 191500]);
  });

  it("reports nothing when a CLI gave no counts", () => {
    expect(claudeRunUsage(newClaudeState())).toBeUndefined();
    expect(claudeUsage({ service_tier: "standard" })).toBeUndefined();
    expect(codexUsage(undefined)).toBeUndefined();
    expect(geminiUsage({ total_tokens: 100 })).toBeUndefined();
  });

  it("separates Codex cached input and sums turns", () => {
    const st = newCodexState();
    parseCodexLine('{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50,"reasoning_output_tokens":20}}', st);
    parseCodexLine('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}', st);
    expect(st.usage).toEqual({ ...zero, inputTokens: 210, outputTokens: 55, cacheReadTokens: 800, reasoningTokens: 20 });
  });

  it("reads Gemini ACP usage updates, transcript steps, and both camelCase and snake_case stats", () => {
    const st = newGeminiState();
    st.model = "gemini-4-neon";
    parseGeminiLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "usage_update",
          usage: { inputTokens: 2151, outputTokens: 18, cachedReadTokens: 7634, thoughtTokens: 15, totalTokens: 9803 },
        },
      },
    }), st);
    expect(st.usage).toEqual({ ...zero, model: "gemini-4-neon", inputTokens: 2151, outputTokens: 18, cacheReadTokens: 7634, reasoningTokens: 15 });
    expect(geminiUsage({ inputTokens: 1500, outputTokens: 250, cachedReadTokens: 900, cachedWriteTokens: 100, thoughtTokens: 80, totalTokens: 1750 }, "gemini-3.1-pro"))
      .toEqual({ model: "gemini-3.1-pro", inputTokens: 500, outputTokens: 250, cacheReadTokens: 900, cacheWriteTokens: 100, reasoningTokens: 80 });
    expect(geminiTranscriptStepUsage({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 2151, cache_read_tokens: 7634, output_tokens: 18 }, "gemini-4-neon"))
      .toEqual({ ...zero, model: "gemini-4-neon", inputTokens: 2151, outputTokens: 18, cacheReadTokens: 7634 });
    expect(geminiTranscriptStepUsage({ type: "GENERIC", input_tokens: 10 })).toBeUndefined();
    expect(geminiUsage({ input_tokens: 1200, output_tokens: 300, cached: 1000 })).toMatchObject({ inputTokens: 200, cacheReadTokens: 1000 });
    expect(geminiUsage({ input_tokens: 1200, output_tokens: 300, cached: 1000, input: 200 })).toMatchObject({ inputTokens: 200, cacheReadTokens: 1000 });
  });

  it("counts Gemini's thoughts as output where they are reported apart from it", () => {
    // agy's own counts add up to the total without the thoughts: its output holds them already.
    expect(geminiUsage({ inputTokens: 2151, outputTokens: 18, cachedReadTokens: 7634, thoughtTokens: 15, totalTokens: 9803 })).toMatchObject({ outputTokens: 18, reasoningTokens: 15 });
    // A total that counts them on top of the output, or an output smaller than they are, reports them apart.
    expect(geminiUsage({ inputTokens: 100, outputTokens: 20, thoughtTokens: 50, totalTokens: 170 })).toMatchObject({ inputTokens: 100, outputTokens: 70, reasoningTokens: 50 });
    expect(geminiUsage({ inputTokens: 100, outputTokens: 10, thoughtTokens: 50 })).toMatchObject({ outputTokens: 60, reasoningTokens: 50 });
    expect(geminiUsage({ inputTokens: 100, outputTokens: 60, thoughtTokens: 50 })).toMatchObject({ outputTokens: 60, reasoningTokens: 50 });
  });

  it("ignores negative, fractional and non-numeric counts", () => {
    expect([tokenCount(-5), tokenCount(2.7), tokenCount("9"), tokenCount(Number.NaN)]).toEqual([0, 2, 0, 0]);
    expect(addUsage({ ...zero, inputTokens: 1 }, { ...zero, inputTokens: 2 })).toEqual({ ...zero, inputTokens: 3 });
  });
});
