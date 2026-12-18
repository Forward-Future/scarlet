// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { importProblem } from "./importQueue";

const failed = (id: number, name: string) => ({ id, name, error: "Scarlet couldn’t read this file." });
const format = { id: 9, name: "Project format", error: "The engine said no.", formatOnly: true };

it("names the first file that didn't import and counts the rest", () => {
  expect(importProblem([])).toBeUndefined();
  expect(importProblem([failed(1, "IMG_0412.JPG")])).toBe("Couldn’t add IMG_0412.JPG");
  expect(importProblem([failed(1, "IMG_0412.JPG"), failed(2, "IMG_0413.JPG"), failed(3, "b.mov")])).toBe("Couldn’t add IMG_0412.JPG and 2 more");
});

it("never calls the project's format a file that's missing", () => {
  expect(importProblem([format])).toBe("Couldn’t match the project’s format to your footage");
  expect(importProblem([format, failed(1, "IMG_0412.JPG")])).toBe("Couldn’t add IMG_0412.JPG");
});
