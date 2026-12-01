import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { downloadVerifiedFile, fetchWithRetry, isRetryableStatus } from "./targets.mjs";

const sha256 = data => createHash("sha256").update(data).digest("hex");

test("classifies retryable HTTP statuses", () => {
  for (const code of [408, 429, 500, 502, 503, 504]) assert.equal(isRetryableStatus(code), true);
  for (const code of [200, 400, 401, 403, 404, 410]) assert.equal(isRetryableStatus(code), false);
});

test("fetchWithRetry retries transient 503, 429 (honoring Retry-After), and network failures", async () => {
  const delays = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Response("unavailable", { status: 503 });
    if (calls === 2) return new Response("slow down", { status: 429, headers: { "retry-after": "3" } });
    if (calls === 3) throw new TypeError("fetch failed");
    return new Response("ok", { status: 200 });
  };
  const res = await fetchWithRetry("https://example.test/file", {
    attempts: 5,
    baseDelayMs: 100,
    fetchImpl,
    sleep: async ms => { delays.push(ms); },
    log: () => {},
  });
  assert.equal(await res.text(), "ok");
  assert.equal(calls, 4);
  assert.deepEqual(delays, [100, 3000, 400]);
});

test("fetchWithRetry fails immediately on non-retryable 404 without retrying", async () => {
  let calls = 0;
  await assert.rejects(
    fetchWithRetry("https://example.test/missing", {
      attempts: 5,
      fetchImpl: async () => { calls++; return new Response("missing", { status: 404 }); },
      sleep: async () => { throw new Error("should not sleep"); },
      log: () => {},
    }),
    /download failed \(404\)/,
  );
  assert.equal(calls, 1);
});

test("downloadVerifiedFile retries transient 503 and truncated checksum mismatches, then writes verified file", async t => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-targets-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dest = join(dir, "archive.zip");
  const good = Buffer.from("verified archive contents");
  const expected = sha256(good);
  const delays = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Response("busy", { status: 503 });
    if (calls === 2) return new Response("truncated", { status: 200 });
    return new Response(good, { status: 200 });
  };
  await downloadVerifiedFile("https://example.test/archive.zip", dest, expected, {
    attempts: 4,
    baseDelayMs: 50,
    fetchImpl,
    sleep: async ms => { delays.push(ms); },
    log: () => {},
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [50, 100]);
  assert.deepEqual(readFileSync(dest), good);
});

test("downloadVerifiedFile removes corrupted file after exhausting retries and does not retry 404", async t => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-targets-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badDest = join(dir, "bad.zip");
  let badCalls = 0;
  await assert.rejects(
    downloadVerifiedFile("https://example.test/bad.zip", badDest, "0".repeat(64), {
      attempts: 3,
      baseDelayMs: 10,
      fetchImpl: async () => { badCalls++; return new Response("wrong bytes", { status: 200 }); },
      sleep: async () => {},
      log: () => {},
    }),
    /checksum mismatch/,
  );
  assert.equal(badCalls, 3);
  assert.equal(existsSync(badDest), false);

  const missingDest = join(dir, "missing.zip");
  let missingCalls = 0;
  await assert.rejects(
    downloadVerifiedFile("https://example.test/missing.zip", missingDest, "0".repeat(64), {
      attempts: 3,
      fetchImpl: async () => { missingCalls++; return new Response("not found", { status: 404 }); },
      sleep: async () => { throw new Error("should not sleep"); },
      log: () => {},
    }),
    /download failed \(404\)/,
  );
  assert.equal(missingCalls, 1);
  assert.equal(existsSync(missingDest), false);
});
