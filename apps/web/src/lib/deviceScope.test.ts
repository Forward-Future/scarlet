import { expect, it } from "vitest";
import { changesComputer } from "./deviceScope";

const STUDIO = "11111111-1111-4111-8111-111111111111";
const LAPTOP = "22222222-2222-4222-8222-222222222222";
const at = (path: string) => {
  const url = new URL(path, "http://localhost");
  return { pathname: url.pathname, search: url.search };
};

it("keeps the window on a project's computer through Settings and back", () => {
  const project = at(`/p/prj_1?device=${STUDIO}&t=12`);
  for (const page of ["/settings", "/settings/skills", "/settings/styles/sg_1"]) {
    expect(changesComputer(project, at(page), STUDIO)).toBe(false);
    expect(changesComputer(at(page), project, STUDIO)).toBe(false);
  }
});

it("loads the window again for another computer's projects", () => {
  const project = at(`/p/prj_1?device=${STUDIO}`);
  expect(changesComputer(project, at("/"), STUDIO)).toBe(true);
  expect(changesComputer(project, at(`/p/prj_2?device=${LAPTOP}`), STUDIO)).toBe(true);
  expect(changesComputer(at("/settings"), at("/"), STUDIO)).toBe(true);
  expect(changesComputer(at("/settings"), at("/p/prj_2"), STUDIO)).toBe(true);
  expect(changesComputer(at("/settings"), project, "")).toBe(true);
  // This computer's own pages never need it, and an address that lost its computer within a project doesn't either.
  expect(changesComputer(at("/"), at("/p/prj_2"), "")).toBe(false);
  expect(changesComputer(project, at("/p/prj_1"), STUDIO)).toBe(false);
});
