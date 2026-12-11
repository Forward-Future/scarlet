import { expect, it } from "vitest";
import { measuredDenoise } from "./noise-reduction.js";

const source = { roomToneDbfs: -64, hissDbfs: -65, speechDbfs: -27, snrDb: 37 };

it("covers both projected floors up to the requested limit", () => {
  expect(measuredDenoise(source, -31, {})).toMatchObject({
    gainDb: 17, requiredDb: 17, remainingDb: 0, effect: { type: "denoise", params: { noiseFloor: -56, amount: 17 } },
  });
  expect(measuredDenoise(source, -31, { targetLufs: -23, maxReductionDb: 6, headroomDb: 10 })).toMatchObject({
    gainDb: 8, requiredDb: 8, remainingDb: 2, effect: { params: { noiseFloor: -54, amount: 6 } },
  });
  expect(measuredDenoise(source, -31, { gainDb: 0 })).toMatchObject({ effect: null, requiredDb: 0 });
  expect(measuredDenoise(source, null, { gainDb: 4, targetRoomDbfs: -68, targetHissDbfs: -60 }))
    .toMatchObject({ requiredDb: 8, effect: { params: { amount: 8 } } });
});

it("does not invent settings without a usable reading or a gap between the room and the voice", () => {
  for (const levels of [undefined, { ...source, roomToneDbfs: null }, { ...source, speechDbfs: -60 }]) {
    expect(measuredDenoise(levels, -31, {})).toMatchObject({ unavailable: expect.any(String) });
  }
  expect(measuredDenoise(source, null, {})).toMatchObject({ unavailable: expect.any(String) });
  expect(measuredDenoise(source, -70, {})).toMatchObject({ unavailable: expect.any(String) });
});
