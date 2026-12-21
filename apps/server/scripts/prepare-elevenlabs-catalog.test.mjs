import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalog, readPinnedSource } from "./prepare-elevenlabs-catalog.mjs";

const openapi = {
  paths: { "/v1/speech-to-text": { post: { requestBody: { content: {
    "multipart/form-data": { schema: { $ref: "#/components/schemas/Recording" } },
  } } } } },
  components: { schemas: { Recording: { properties: {
    model_id: { examples: ["sample_standard", "sample_recording"] },
    numbers_format: { description: "Supported by sample_recording." },
    secondary_language_codes: { description: "Available for sample_recording." },
  } } } },
};
const guide = [
  "## Models",
  "| Model ID | Description | Best For |",
  "|---|---|---|",
  "| `sample_unavailable` | Unsupported by the API. | Other uses |",
  "| `sample_recording` | Records with word-level timing. | Full recordings |",
  "| `sample_live` | Streams short dictations. | Live dictation |",
  "| `sample_alternate` | Streams short dictations. | Live dictation |",
  "## Other",
  "| `sample_standard` | Unrelated table. | Other uses |",
].join("\n");

test("gets available recording choices, labels, capabilities and recommendations from the provider", () => {
  assert.deepEqual(readCatalog(openapi, guide, ["sample_alternate", "sample_live"]), {
    defaultModel: "sample_recording",
    liveModel: "sample_live",
    familyLabel: "Sample",
    models: [
      { id: "sample_recording", label: "Sample Recording", description: "Full recordings", numberFormat: true, languageHints: true },
      { id: "sample_standard", label: "Sample Standard", description: undefined, numberFormat: false, languageHints: false },
    ],
  });
});

test("uses the next guide choice when the SDK lacks the primary realtime recommendation", () => {
  assert.equal(readCatalog(openapi, guide, ["sample_alternate"]).liveModel, "sample_alternate");
});

test("fails preparation if the guide and realtime contract have no choice in common", () => {
  assert.throws(() => readCatalog(openapi, guide, ["sample_unknown"]), /identify recommended/);
});

const sourceContent = "Pinned provider fixture\n";
const source = {
  repository: "provider/catalog",
  revision: "fixture",
  path: "contract.json",
  sha256: createHash("sha256").update(sourceContent).digest("hex"),
};

test("downloads the exact revision through the fallback endpoint, then reuses verified bytes offline", async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), "scarlet-provider-catalog-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const urls = [];
  const result = await readPinnedSource(source, { cacheDir, fetchSource: async (url, options) => {
    urls.push(url);
    if (urls.length === 1) return new Response(null, { status: 503 });
    assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
    return new Response(sourceContent);
  } });
  assert.deepEqual(urls, [
    "https://raw.githubusercontent.com/provider/catalog/fixture/contract.json",
    "https://api.github.com/repos/provider/catalog/contents/contract.json?ref=fixture",
  ]);
  assert.equal(result, sourceContent);
  assert.equal(await readPinnedSource(source, { cacheDir, fetchSource: () => assert.fail("verified cache should work offline") }), result);
});

test("rejects a corrupt cache and downloads that disagree with the pin", async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), "scarlet-provider-catalog-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const cached = join(cacheDir, source.sha256);
  await writeFile(cached, "corrupt cache");
  await assert.rejects(readPinnedSource(source, { cacheDir, fetchSource: async () => new Response("unexpected bytes") }), error => {
    assert(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    error.errors.forEach(failure => assert.match(failure.message, /SHA-256 mismatch/));
    return true;
  });
  assert.equal(await readFile(cached, "utf8"), "corrupt cache");
  assert.equal(await readPinnedSource(source, { cacheDir, fetchSource: async () => new Response(sourceContent) }), sourceContent);
  assert.equal(await readFile(cached, "utf8"), sourceContent);
});

test("allows slow steady downloads past the idle limit and aborts stalled bodies", async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), "scarlet-provider-catalog-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const encoder = new TextEncoder();
  const pieces = ["Pinned ", "provider ", "fixture\n"];
  const steady = await readPinnedSource(source, {
    cacheDir,
    timeoutMs: 60,
    fetchSource: async () => new Response(new ReadableStream({
      async start(controller) {
        for (const piece of pieces) {
          await new Promise(resolve => setTimeout(resolve, 35));
          controller.enqueue(encoder.encode(piece));
        }
        controller.close();
      },
    })),
  });
  assert.equal(steady, sourceContent);

  const stalledCache = await mkdtemp(join(tmpdir(), "scarlet-provider-catalog-stall-"));
  t.after(() => rm(stalledCache, { recursive: true, force: true }));
  await assert.rejects(readPinnedSource(source, {
    cacheDir: stalledCache,
    timeoutMs: 40,
    fetchSource: async () => new Response(new ReadableStream({
      start() { /* Never sends a byte or closes. */ },
    })),
  }), error => {
    assert(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    return true;
  });
});
