import { describe, expect, it } from "vitest";
import { requestsAtOnceChoices } from "./requestsAtOnceChoices";

describe("requestsAtOnceChoices", () => {
  it("offers the usual steps up to the most allowed, and marks the default", () => {
    const choices = requestsAtOnceChoices({ value: 4, default: 4, max: 12 });
    expect(choices.map(c => c.value)).toEqual([1, 2, 3, 4, 6, 8, 10, 12]);
    expect(choices.filter(c => c.tag).map(c => [c.value, c.tag])).toEqual([[4, "Default"]]);
  });

  it("keeps a saved value that isn't a usual step, and nothing past the limit", () => {
    expect(requestsAtOnceChoices({ value: 5, default: 4, max: 8 }).map(c => c.value)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });
});
