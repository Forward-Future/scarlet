import { expect, it } from "vitest";
import { vitestMaxWorkers } from "../../../test/vitestWorkers.mts";

it("caps local Vitest workers on many-core machines and scales down on smaller ones", () => {
  expect(vitestMaxWorkers(8, { env: {}, cores: 28 })).toBe(8);
  expect(vitestMaxWorkers(4, { env: {}, cores: 28 })).toBe(4);
  expect(vitestMaxWorkers(8, { env: {}, cores: 12 })).toBe(6);
  expect(vitestMaxWorkers(8, { env: {}, cores: 4 })).toBe(2);
  expect(vitestMaxWorkers(8, { env: {}, cores: 2 })).toBe(2);
});

it("leaves CI on Vitest's default unless SCARLET_TEST_WORKERS is explicitly set", () => {
  expect(vitestMaxWorkers(8, { env: { CI: "true" }, cores: 16 })).toBeUndefined();
  expect(vitestMaxWorkers(8, { env: { CI: "1" }, cores: 16 })).toBeUndefined();
  expect(vitestMaxWorkers(8, { env: { CI: "false" }, cores: 16 })).toBe(8);
  expect(vitestMaxWorkers(8, { env: { CI: "true", SCARLET_TEST_WORKERS: "3" }, cores: 16 })).toBe(3);
  expect(vitestMaxWorkers(4, { env: { SCARLET_TEST_WORKERS: "12" }, cores: 28 })).toBe(12);
  expect(vitestMaxWorkers(8, { env: { SCARLET_TEST_WORKERS: "0" }, cores: 28 })).toBe(8);
});
