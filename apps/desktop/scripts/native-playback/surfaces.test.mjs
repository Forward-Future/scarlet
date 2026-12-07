import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const window = {};
vm.runInNewContext(await read("surfaces.js"), { window });
const { tabs, run } = window.scarletPlaybackBench;

test("requires the disposable native window and a local project", async () => {
  await assert.rejects(run({ project: "/p/example" }), /private muted native window/);
  Object.assign(window, { __scarletBenchMuted: true, __TAURI_INTERNALS__: {} });
  await assert.rejects(run({ project: "//external.invalid" }), /local fixture/);
});

test("every Settings tab has a benchmark in navigation order", async () => {
  const source = await read("../../../web/src/pages/SettingsPage.tsx");
  const items = [...source.matchAll(/label:\s*"([^"]+)",\s*to:\s*"(\/settings[^"]*)"/g)];
  assert.deepEqual(Array.from(tabs, ({ name, path }) => [name, path]), items.map(([, name, path]) => [name, path]));
});

test("every non-redirect route has a native visit, including new and saved editors", async () => {
  const source = await read("../../../web/src/App.tsx");
  const app = ts.createSourceFile("App.tsx", source, ts.ScriptTarget.Latest, true);
  const routes = new Set();
  function visit(node, parent = "/") {
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
    if (tag?.tagName.getText() === "Route") {
      const attrs = new Map(tag.attributes.properties.map(attr => [attr.name?.getText(), attr.initializer]));
      if (/<(Navigate|LegacyStyleRedirect|ProjectHome)\b/.test(attrs.get("element")?.getText() ?? "")) return;
      if (attrs.has("path")) {
        const path = attrs.get("path");
        assert.ok(ts.isStringLiteral(path), "Check coverage of a computed route path");
        parent = path.text.startsWith("/") ? path.text : parent.replace(/\/$/, "") + "/" + path.text;
      }
      if (attrs.has("index") || attrs.has("path")) routes.add(parent.replace(/:\w+/g, ":id"));
    }
    ts.forEachChild(node, child => visit(child, parent));
  }
  visit(app);
  const covered = new Set(["/", "/p/:id"]);
  for (const { path, editor } of tabs) {
    covered.add(path.split("#")[0]);
    if (editor) covered.add(path + "/new").add(path + "/:id");
  }
  assert.deepEqual(covered, routes);
});
