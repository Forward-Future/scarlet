import { expect, it } from "vitest";
import { limitSparesModel } from "./modelFailure.js";

const OPUS = "You've hit your Opus limit · resets 10:35pm (America/Los_Angeles)";

it.each<[string, string | undefined, string | undefined]>([
  [OPUS, "opus", "sonnet"],
  [OPUS, "claude-opus-4-6", "claude-sonnet-4-6"],
  ["You've hit your Fable limit · resets 10:39pm (America/Los_Angeles). Switch to another model to continue.", "fable[1m]", "opus"],
])("%s on %s leaves %s to use", (error, model, other) => {
  expect(limitSparesModel({ error, model }, other)).toBe(true);
});

it.each<[string | undefined, string | undefined, string | undefined]>([
  // The limit names no version, so another Opus may have run out too.
  [OPUS, "opus", "opus"],
  [OPUS, "opus", "claude-opus-4-6"],
  [OPUS, "opus", "opus[1m]"],
  // A run on the provider's default doesn't say which model that is.
  [OPUS, undefined, "sonnet"],
  [OPUS, "opus", undefined],
  // The account's own limits stop all its models.
  ["You've hit your limit · resets 9:04pm (America/Los_Angeles)", "opus", "sonnet"],
  ["You've hit your weekly limit · resets 10:35pm (America/Los_Angeles)", "opus", "sonnet"],
  ["You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage", "opus", "sonnet"],
  ["Not logged in · Please run /login", "opus", "sonnet"],
  // Further in, the words are a title's or a request's.
  [`The title “${OPUS}” runs past the edge of the frame.`, "opus", "sonnet"],
  [undefined, "opus", "sonnet"],
])("%s on %s says nothing of %s", (error, model, other) => {
  expect(limitSparesModel({ error, model }, other)).toBe(false);
});
