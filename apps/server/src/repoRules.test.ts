/**
 * Rules of the repository that a tool can check, checked here instead of being left to whoever reads AGENTS.md.
 * Each one held when it was written, so a failure names a change that broke it: fix the change, or, when the rule
 * itself should change, change it here and where it is written, with the maintainer's word.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const posix = (path: string) => relative(root, path).split(sep).join("/");
const isTest = (name: string) => /\.test\.(ts|tsx|mjs)$|\.testkit\.tsx?$|\.d\.ts$/.test(name);

function files(dir: string, extensions: RegExp, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "target", "gen", ".turbo"].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, extensions, out);
    else if (extensions.test(entry.name)) out.push(path);
  }
  return out;
}

/** Every workspace package: its folder, its name and the workspace packages it says it depends on. */
const workspaces = ["apps", "packages"].flatMap(group => readdirSync(join(root, group), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && existsSync(join(root, group, entry.name, "package.json")))
  .map(entry => {
    const dir = join(root, group, entry.name);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as
      { name: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const uses = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(name => name.startsWith("@scarlet/"));
    return { group, dir, name: manifest.name, uses };
  }));

const sources = (dir: string) => existsSync(join(dir, "src")) ? files(join(dir, "src"), /\.(ts|tsx|mts|mjs)$/) : [];
/** What a file imports, wherever the specifier is written: `from "x"`, `import "x"`, `import("x")`, `require("x")`. */
const imports = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g)].map(match => match[1]!);

describe("the interface", () => {
  const renderer = files(join(root, "apps", "web", "src"), /\.(ts|tsx)$/).filter(path => !isTest(path));

  it("uses the shared PreferenceSelect for every dropdown, never a bare <select>", () => {
    const bare = renderer.filter(path => /<select[\s>]/.test(readFileSync(path, "utf8"))).map(posix);
    expect(bare).toEqual([]);
  });

  it("names every × in the app on hover", () => {
    // A button that holds nothing but the × icon, and what its opening tag says.
    const cross = /<button\b((?:(?!<[A-Za-z/])[\s\S])*?)>\s*<(?:CloseIcon|Icon name="x")[^>]*\/>\s*<\/button>/g;
    const found = renderer.filter(path => path.endsWith(".tsx"))
      .flatMap(path => [...readFileSync(path, "utf8").matchAll(cross)].map(match => ({ file: posix(path), tag: match[1]! })));
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter(button => !/\b(?:title|aria-describedby)=/.test(button.tag)).map(button => button.file)).toEqual([]);
  });

  it("says Cut and Styles, in its words and in the notes beside them", () => {
    // "Cut" for footage taken out (never "Took out", "Takes out", "Take out"); "Styles", renamed from "Style guides".
    const old = /\b(Took out|Takes out|Take out|Style guides?)\b/;
    const stale = renderer.filter(path => !posix(path).includes("/lib/mock/"))
      .flatMap(path => readFileSync(path, "utf8").split("\n").flatMap((line, index) => old.test(line) ? [`${posix(path)}:${index + 1}`] : []));
    expect(stale).toEqual([]);
  });
});

/**
 * Imports that reach past a package's name into its built files, as they stood when this check was written. The
 * list only shrinks: a new one fails, and one that is fixed comes off.
 */
const KNOWN_INNER_IMPORTS = [
  "apps/server/src/cli.ts: @scarlet/agent/dist/modelCatalog.js",
  "apps/server/src/cli.ts: @scarlet/agent/dist/quota.js",
  "apps/server/src/privateStorage.ts: @scarlet/agent/dist/private-files.js",
];

describe("package boundaries", () => {
  it("lets a package depend only on packages, never on an app", () => {
    const apps = new Set(workspaces.filter(workspace => workspace.group === "apps").map(workspace => workspace.name));
    const wrong = workspaces.filter(workspace => workspace.group === "packages")
      .flatMap(workspace => workspace.uses.filter(name => apps.has(name)).map(name => `${workspace.name} → ${name}`));
    expect(wrong).toEqual([]);
  });

  it("keeps the renderer on the packages a browser can run", () => {
    // The renderer is a web page inside the desktop shell: it reaches the engine over its API, never by importing it.
    const web = workspaces.find(workspace => workspace.name === "@scarlet/web")!;
    expect([...web.uses].sort()).toEqual(["@scarlet/shared", "@scarlet/timeline"]);
  });

  it("imports another package by its name, and only one it declares", () => {
    const wrong: string[] = [];
    for (const workspace of workspaces) {
      for (const path of sources(workspace.dir)) {
        for (const specifier of imports(readFileSync(path, "utf8"))) {
          if (specifier.startsWith(".")) {
            // A relative import never lands in another package's code. (Files the whole repository shares, such as
            // test/parts.ts and CHANGELOG.md, and another package's pictures, are not code of a package.)
            const target = resolve(dirname(path), specifier);
            const other = workspaces.find(candidate => candidate !== workspace && !relative(join(candidate.dir, "src"), target).startsWith(".."));
            if (other) wrong.push(`${posix(path)}: ${specifier} reaches into ${other.name}`);
          } else if (specifier.startsWith("@scarlet/")) {
            const name = specifier.split("/").slice(0, 2).join("/");
            if (name !== workspace.name && !workspace.uses.includes(name)) wrong.push(`${posix(path)}: ${name} is not in ${workspace.name}'s package.json`);
            const inner = /^@scarlet\/[^/]+\/(src|dist)\//.test(specifier) && `${posix(path)}: ${specifier}`;
            if (inner && !KNOWN_INNER_IMPORTS.includes(inner)) wrong.push(`${inner} reaches into a package's files`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("lists no inner import that is gone", () => {
    const gone = KNOWN_INNER_IMPORTS.filter(known => {
      const [path, specifier] = known.split(": ") as [string, string];
      return !existsSync(join(root, path)) || !imports(readFileSync(join(root, path), "utf8")).includes(specifier);
    });
    expect(gone).toEqual([]);
  });

  it("keeps Node's own modules out of code the renderer runs", () => {
    // The renderer, and the two packages it imports, run in a browser: `node:fs` there is a build that breaks.
    const browser = ["apps/web", "packages/shared", "packages/timeline"].flatMap(dir => sources(join(root, dir))).filter(path => !isTest(path));
    const wrong = browser.flatMap(path => imports(readFileSync(path, "utf8")).filter(specifier => specifier.startsWith("node:")).map(specifier => `${posix(path)}: ${specifier}`));
    expect(wrong).toEqual([]);
  });
});
