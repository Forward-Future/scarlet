import { expect, it } from "vitest";
import { since } from "./logText.js";

it("measures from a timestamp, and says nothing when there isn't a readable one", () => {
  const now = Date.parse("2026-11-08T10:00:00.000Z");
  expect(since("2026-11-08T09:14:58.000Z", now)).toBe("45m 2s");
  expect(since("2026-11-08T10:00:00.000Z", now)).toBe("0ms");
  expect([since(undefined, now), since(null, now), since("", now), since("yesterday", now)]).toEqual(["", "", "", ""]);
});
