// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { ADD_MESSAGE, REJECT_MESSAGE } from "@scarlet/shared";
import { revisionActionLabel } from "./RevisionTargetHeader";

it("names what a request about one edit is doing in the words its row and card use", () => {
  const asked = (message: string) => ({ instruction: "What Scarlet was told to do", context: { message } });
  // A press on a card's × reads "Reject edit" and its row says Rejecting…, so the header never says "Removing".
  expect(revisionActionLabel(asked(REJECT_MESSAGE))).toBe("Rejecting edit");
  // The card says "To do", so the header writes it the same way.
  expect(revisionActionLabel(asked(ADD_MESSAGE))).toBe("Adding to do");
  expect(revisionActionLabel(asked("Move it later"), { marker: true } as never)).toBe("Revising to do");
  expect(revisionActionLabel(asked("Tighter"), undefined, true)).toBe("Revising cut");
  expect(revisionActionLabel(asked("Tighter"))).toBe("Revising edit");
});
