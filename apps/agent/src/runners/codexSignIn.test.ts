import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCodex } from "./codex.js";
import { codexLinks, copyCodexSignIn, releaseCodexSignIn, settleCodexSignIn, settleCodexSignIns } from "./codexSignIn.js";

let root: string, user: string, tasks: string, run: string;
const links = { ...codexLinks };
const ends: Array<() => Promise<void>> = [];

const jwt = (id: string) => `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_user_id: id } })).toString("base64url")}.sig`;
const signIn = (token: string, minute: number, more: object = {}) => ({
  auth_mode: "chatgpt", OPENAI_API_KEY: null,
  tokens: { id_token: jwt("u1"), access_token: `a-${token}`, refresh_token: `r-${token}`, account_id: "acc", login_owner_id: "owner", ...more },
  last_refresh: `2026-12-01T10:0${minute}:00.123456789Z`,
});
const auth = (home: string) => join(home, "auth.json");
const note = (home: string) => join(home, "scarlet-sign-in.json");
const save = (home: string, value: object) => writeFileSync(auth(home), JSON.stringify(value, null, 2));
const saved = (home: string) => JSON.parse(readFileSync(auth(home), "utf8"));
const token = (home: string) => saved(home).tokens.refresh_token.slice(2);
const folder = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const copy = (home = run) => { const end = copyCodexSignIn(user, home); ends.push(end); return end; };
const soon = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 50 });

/** What a crash leaves in `home`: the files a run had, and nobody keeping them in step. */
async function leftByCrash(home: string, renewed: object) {
  const scratch = folder(join(tasks, "scratch.codex"));
  const end = copy(scratch);
  writeFileSync(note(home), readFileSync(note(scratch)));
  await end();
  save(home, renewed);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codex-sign-in-")));
  user = folder(join(root, "user"));
  tasks = join(root, "tasks-v2");
  run = folder(join(tasks, "a.codex"));
  save(user, signIn("one", 1));
});
afterEach(async () => {
  await Promise.all(ends.splice(0).map(end => end()));
  Object.assign(codexLinks, links);
  rmSync(root, { recursive: true, force: true });
});

describe("a copied Codex sign-in", () => {
  it("passes renewals both ways while the run lasts, and goes after it", async () => {
    const end = copy();
    expect(lstatSync(auth(run)).isFile()).toBe(true);
    expect(statSync(auth(user)).nlink).toBe(1);
    expect(readFileSync(note(run), "utf8")).not.toContain("r-one");
    save(run, signIn("two", 2));
    await soon(() => expect(token(user)).toBe("two"));
    expect(readFileSync(auth(user), "utf8")).toBe(readFileSync(auth(run), "utf8"));
    save(user, signIn("three", 3));
    await soon(() => expect(token(run)).toBe("three"));
    save(run, signIn("four", 4));
    await end();
    expect(token(user)).toBe("four");
    expect(readdirSync(run)).toEqual([]);
    expect(readdirSync(user)).toEqual(["auth.json"]);
  });

  it("keeps the other accounts in the user's file", async () => {
    save(user, { ...signIn("one", 1), other_sessions: [signIn("other", 1)] });
    const end = copy();
    save(run, signIn("two", 2));
    await end();
    expect(saved(user)).toEqual({ ...signIn("two", 2), other_sessions: [signIn("other", 1)] });
  });

  const key = { auth_mode: "apikey", OPENAI_API_KEY: "sk-sample" };
  it.each([signIn("theirs", 3), signIn("theirs", 3, { account_id: "elsewhere" }), signIn("theirs", 3, { login_owner_id: "again" }), key])(
    "leaves the user's changed sign-in alone (%#)", async theirs => {
      const end = copy();
      save(user, theirs);
      save(run, signIn("mine", 4));
      await soon(() => expect(saved(run)).toEqual(theirs));
      await end();
      expect(saved(user)).toEqual(theirs);
    });

  it.each([signIn("x", 5, { account_id: "elsewhere" }), signIn("x", 5, { login_owner_id: "again" }), signIn("x", 5, { id_token: jwt("u2") }), signIn("x", 0), key])(
    "gives back nothing that isn't a renewal (%#)", async mine => {
      const end = copy();
      save(run, mine);
      await end();
      expect(saved(user)).toEqual(signIn("one", 1));
    });

  it("doesn't bring back a sign-in the user removed", async () => {
    const end = copy();
    rmSync(auth(user));
    save(run, signIn("two", 2));
    await soon(() => expect(existsSync(auth(run))).toBe(false));
    expect(existsSync(auth(user))).toBe(false);
    save(user, signIn("again", 3));
    await soon(() => expect(token(run)).toBe("again"));
    rmSync(auth(user));
    save(run, signIn("four", 4));
    await end();
    expect(existsSync(auth(user))).toBe(false);
  });

  it("shares each renewal among runs at the same time", async () => {
    const [b, c] = [folder(join(tasks, "b.codex")), folder(join(tasks, "c.codex"))];
    copy();
    copy(b);
    save(b, signIn("two", 2));
    copy(c);
    expect([token(user), token(run), token(c)]).toEqual(["two", "two", "two"]);
    settleCodexSignIns(tasks);
    expect(existsSync(auth(b))).toBe(true);
  });

  it("leaves a newer attempt in the same home its copy", async () => {
    const old = copy();
    save(run, signIn("two", 2));
    const next = copy();
    await old();
    expect([token(user), token(run)]).toEqual(["two", "two"]);
    await next();
    expect(existsSync(auth(run))).toBe(false);
  });

  it("gives back a renewal a crash left behind", async () => {
    await leftByCrash(run, signIn("two", 2));
    settleCodexSignIns(tasks);
    expect(token(user)).toBe("two");
    expect(readdirSync(run)).toEqual([]);

    await leftByCrash(run, signIn("three", 3));
    await copy()();
    expect(token(user)).toBe("three");

    await leftByCrash(run, signIn("four", 4));
    save(user, signIn("theirs", 5));
    settleCodexSignIn(run);
    expect(token(user)).toBe("theirs");
    expect(readdirSync(run)).toEqual([]);
  });

  it("leaves another running host's copy alone", async () => {
    await leftByCrash(run, signIn("two", 2));
    writeFileSync(note(run), JSON.stringify({ ...JSON.parse(readFileSync(note(run), "utf8")), owner: process.ppid }));
    settleCodexSignIns(tasks);
    expect([token(user), token(run)]).toEqual(["one", "two"]);
  });

  it("keeps a renewal it can't give back yet", async () => {
    const end = copy();
    save(run, signIn("two", 2));
    writeFileSync(auth(user), "{");
    await end();
    expect(token(run)).toBe("two");
    expect(() => releaseCodexSignIn(run)).toThrow();
    save(user, signIn("one", 1));
    settleCodexSignIns(tasks);
    expect(token(user)).toBe("two");
  });

  it("clears hard links older versions left", () => {
    const other = folder(join(tasks, "b.codex"));
    linkSync(auth(user), auth(other));
    const own = folder(join(tasks, ".codex"));
    save(own, signIn("own", 1));
    if (process.platform !== "win32") symlinkSync(auth(user), auth(run));
    settleCodexSignIns(tasks);
    expect(existsSync(auth(other))).toBe(false);
    expect([token(user), token(own)]).toEqual(["one", "own"]);
    if (process.platform !== "win32") expect(lstatSync(auth(run)).isSymbolicLink()).toBe(true);
  });
});

// A stand-in Codex that renews its copy of the sign-in, then ends as FAKE_END says.
const FAKE = `
const fs = require("node:fs");
const file = process.env.CODEX_HOME + "/auth.json";
const end = process.env.FAKE_END;
const server = process.argv[2] === "app-server";
if (server === (end === "exec")) process.exit(2);
if (!fs.lstatSync(file).isFile() || fs.statSync(file).nlink !== 1) process.exit(8);
const renew = () => fs.writeFileSync(file, process.env.FAKE_NEXT);
if (!server) { renew(); console.log('{"type":"turn.completed"}'); process.exit(0); }
const send = m => console.log(JSON.stringify(m));
const emit = (method, params) => send({ method, params: { threadId: "t1", turnId: "turn1", ...params } });
const over = status => emit("turn/completed", { turn: { id: "turn1", status } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: { thread: { id: "t1", ephemeral: false }, model: "sample-model", approvalPolicy: "never", activePermissionProfile: { id: "scarlet" } } });
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "turn1" } } });
    renew();
    if (end === "done") over("completed");
    if (end === "question") emit("item/completed", { item: { type: "mcpToolCall", id: "q", server: "scarlet", tool: "task_question", arguments: { text: "Keep it?" }, status: "completed" } });
  }
  if (method === "turn/interrupt") { send({ id, result: {} }); over("interrupted"); }
}).on("close", () => process.exit(0));
`;

describe.skipIf(process.platform === "win32")("a Codex run where links are refused", () => {
  it.each([
    ["done", { ok: true }],
    ["question", { ok: true, question: "Keep it?" }],
    ["cancel", { aborted: true }],
    ["exec", { ok: true }],
  ])("gives back a renewal (%s)", async (end, expected) => {
    Object.assign(codexLinks, { copyInstead: true, link: async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } });
    const other = folder(join(tasks, "b.codex"));
    linkSync(auth(user), auth(other));
    writeFileSync(join(root, "fake.cjs"), FAKE);
    const bin = join(root, "fake-codex");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "fake.cjs")}" "$@"\n`, { mode: 0o755 });
    const stop = new AbortController();
    const running = runCodex({
      agent: "codex", cwd: folder(join(tasks, "a")), bin, systemPrompt: "SYS", instruction: "Go", timeoutMs: 15_000, signal: stop.signal,
      mcp: { command: "node", args: [], env: {} }, onEvent: () => {},
      env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: user, FAKE_END: end, FAKE_NEXT: JSON.stringify(signIn("two", 2)) },
    });
    if (end === "cancel") {
      await soon(() => expect(token(user)).toBe("two"));
      stop.abort();
    }
    expect(await running).toMatchObject(expected);
    expect(token(user)).toBe("two");
    expect(existsSync(auth(run)) || existsSync(auth(other))).toBe(false);
  });
});
