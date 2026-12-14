import assert from "node:assert/strict";
import test from "node:test";
import { checkLatestMainDesktopRun, handleDesktopWorkflowRun, WATCHDOG_MARKER, WATCHDOG_TITLE } from "./release-watchdog.mjs";

const headSha = "a".repeat(40);
const newerSha = "b".repeat(40);
const bot = { id: 41898282, login: "github-actions[bot]" };

function makeFixture({ batched = false, mainSha = headSha, runs = [], jobs = [], issues = [], latestRelease = null } = {}) {
  const calls = [];
  const state = { issues: structuredClone(issues), reruns: [] };
  const fetchImpl = async (url, { method = "GET", body } = {}) => {
    const route = new URL(url).pathname.replace("/repos/Forward-Future/scarlet", "");
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method, route, body: parsed, query: new URL(url).searchParams });
    if (method === "GET" && route === "/git/ref/heads/main") return Response.json({ object: { sha: mainSha } });
    if (method === "GET" && route === "/actions/workflows/desktop.yml/runs") return Response.json({ workflow_runs: runs });
    if (method === "GET" && /^\/actions\/runs\/\d+$/.test(route)) {
      const found = runs.find(run => String(run.id) === route.split("/").at(-1));
      return found ? Response.json(found) : new Response(null, { status: 404 });
    }
    if (method === "GET" && route.endsWith("/jobs")) return Response.json({ jobs });
    if (method === "GET" && route === "/releases/latest") {
      return latestRelease ? Response.json(latestRelease) : new Response(null, { status: 404 });
    }
    if (method === "GET" && route === "/issues") return Response.json(state.issues.filter(i => i.state === "open"));
    if (method === "POST" && route.endsWith("/rerun-failed-jobs")) {
      state.reruns.push(route);
      return new Response(null, { status: 201 });
    }
    if (method === "POST" && route === "/issues") {
      const created = { number: 501, state: "open", user: bot, ...parsed };
      state.issues.push(created);
      return Response.json(created, { status: 201 });
    }
    if (method === "PATCH" && route.startsWith("/issues/")) {
      const num = Number(route.split("/").pop());
      const target = state.issues.find(i => i.number === num);
      Object.assign(target, parsed);
      return Response.json(target);
    }
    if (method === "POST" && route.endsWith("/comments")) return Response.json({ id: 1 }, { status: 201 });
    throw new Error(`Unexpected request: ${method} ${route}`);
  };
  return {
    calls,
    state,
    fetchImpl,
    run: workflowRun => handleDesktopWorkflowRun({
      repository: "Forward-Future/scarlet",
      token: "fixture-token",
      batched,
      run: workflowRun,
      fetchImpl,
      retryDelayMs: 0,
      sleep: async () => {},
    }),
    checkLatest: () => checkLatestMainDesktopRun({
      repository: "Forward-Future/scarlet",
      token: "fixture-token",
      batched,
      fetchImpl,
      retryDelayMs: 0,
      sleep: async () => {},
    }),
  };
}

test("ignores non-push and non-main Desktop runs", async () => {
  const fx = makeFixture();
  assert.deepEqual(await fx.run({ id: 1, event: "workflow_dispatch", head_branch: "main", conclusion: "failure" }),
    { action: "noop", reason: "not-release" });
  assert.deepEqual(await fx.run({ id: 2, event: "push", head_branch: "other", conclusion: "failure" }),
    { action: "noop", reason: "not-release" });
  assert.equal(fx.calls.length, 0);
});

test("auto-reruns failed jobs once on first Desktop failure for latest main", async () => {
  const fx = makeFixture();
  const result = await fx.run({
    id: 42,
    event: "push",
    head_branch: "main",
    head_sha: headSha,
    conclusion: "failure",
    run_attempt: 1,
    created_at: "2026-12-01T18:00:00Z",
    html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42",
  });
  assert.deepEqual(result, { action: "rerun-failed-jobs", runId: 42 });
  assert.deepEqual(fx.state.reruns, ["/actions/runs/42/rerun-failed-jobs"]);
  assert.equal(fx.state.issues.length, 0);
});

test("skips rerunning an older superseded commit on main", async () => {
  const fx = makeFixture({ mainSha: newerSha });
  const result = await fx.run({
    id: 42,
    event: "push",
    head_branch: "main",
    head_sha: headSha,
    conclusion: "failure",
    run_attempt: 1,
    created_at: "2026-12-01T18:00:00Z",
  });
  assert.deepEqual(result, { action: "noop", reason: "superseded" });
  assert.equal(fx.state.reruns.length, 0);
});

test("opens a single watchdog issue after attempt 2 still fails, and updates it without duplicating", async () => {
  const fx = makeFixture({
    jobs: [
      { name: "ci / Build and test (Windows)", conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42/job/1" },
      { name: "build / Windows x64", conclusion: "success", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42/job/2" },
    ],
    latestRelease: { tag_name: "v0.1.876", html_url: "https://github.com/Forward-Future/scarlet/releases/tag/v0.1.876" },
  });
  const failedRun = {
    id: 42,
    event: "push",
    head_branch: "main",
    head_sha: headSha,
    display_title: "Merge PR #999",
    conclusion: "failure",
    run_attempt: 2,
    created_at: "2026-12-01T18:00:00Z",
    html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42",
  };
  assert.deepEqual(await fx.run(failedRun), { action: "opened-issue", issueNumber: 501 });
  assert.equal(fx.state.issues.length, 1);
  assert.equal(fx.state.issues[0].title, WATCHDOG_TITLE);
  assert.match(fx.state.issues[0].body, new RegExp(WATCHDOG_MARKER));
  assert.match(fx.state.issues[0].body, /ci \/ Build and test \(Windows\)/);
  assert.match(fx.state.issues[0].body, /v0\.1\.876/);

  // A subsequent repeated failure updates the same open issue instead of creating a second one.
  assert.deepEqual(await fx.run({ ...failedRun, run_attempt: 3 }), { action: "updated-issue", issueNumber: 501 });
  assert.equal(fx.state.issues.length, 1);
});

test("closes the open watchdog issue when a Desktop run succeeds on main", async () => {
  const fx = makeFixture({
    issues: [{ number: 501, state: "open", user: bot, title: WATCHDOG_TITLE, body: `${WATCHDOG_MARKER}\nold alert` }],
    latestRelease: { tag_name: "v0.1.880", html_url: "https://github.com/Forward-Future/scarlet/releases/tag/v0.1.880" },
  });
  const result = await fx.run({
    id: 43,
    event: "push",
    head_branch: "main",
    head_sha: newerSha,
    conclusion: "success",
    run_attempt: 1,
    created_at: "2026-12-01T18:30:00Z",
    html_url: "https://github.com/Forward-Future/scarlet/actions/runs/43",
  });
  assert.deepEqual(result, { action: "closed-issue", issueNumber: 501 });
  assert.equal(fx.state.issues[0].state, "closed");
});

test("only the workflow bot's own issue can receive a failure or a recovery", async () => {
  const alert = { state: "open", title: WATCHDOG_TITLE, body: WATCHDOG_MARKER };
  const others = [
    { ...alert, number: 20, user: { ...bot, id: 123 } },
    { ...alert, number: 21, user: null },
    { ...alert, number: 22, user: bot, pull_request: {} },
    { ...alert, number: 23, user: bot, body: "Another automated issue" },
  ];
  const failure = { id: 42, run_attempt: 2, event: "push", head_branch: "main", head_sha: headSha,
    conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42" };
  const recovery = { ...failure, conclusion: "success" };
  const fx = makeFixture({ issues: others });
  assert.deepEqual(await fx.run(recovery), { action: "noop", reason: "healthy" });
  assert.deepEqual(await fx.run(failure), { action: "opened-issue", issueNumber: 501 });
  assert.deepEqual(await fx.run(failure), { action: "updated-issue", issueNumber: 501 });
  assert.deepEqual(await fx.run(recovery), { action: "closed-issue", issueNumber: 501 });
  assert.deepEqual(fx.state.issues.slice(0, others.length), others);
  assert.deepEqual(fx.calls.filter(call => call.method !== "GET").map(call => call.route),
    ["/issues", "/issues/501", "/issues/501/comments", "/issues/501"]);
});

test("scheduled check skips an in-progress run and opens an issue if attempt 2 failed", async () => {
  const active = makeFixture({
    runs: [{ id: 50, status: "in_progress", event: "push", head_branch: "main", head_sha: headSha }],
  });
  assert.deepEqual(await active.checkLatest(), { action: "noop", reason: "in-progress" });

  const stuck = makeFixture({
    runs: [{
      id: 51,
      status: "completed",
      conclusion: "failure",
      run_attempt: 2,
      event: "push",
      head_branch: "main",
      head_sha: headSha,
      display_title: "Merge PR #1002",
      created_at: "2026-12-01T18:00:00Z",
      html_url: "https://github.com/Forward-Future/scarlet/actions/runs/51",
    }],
    jobs: [{ name: "publish", conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/51/job/9" }],
  });
  assert.deepEqual(await stuck.checkLatest(), { action: "opened-issue", issueNumber: 501 });
  assert.equal(stuck.state.issues.length, 1);
});

test("a late successful retry leaves a newer failed run’s alert open", async () => {
  const failed = { id: 42, run_number: 12, run_attempt: 2, event: "push", head_branch: "main",
    head_sha: headSha, conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/42" };
  const fx = makeFixture({ runs: [failed] });
  await fx.run(failed);
  const result = await fx.run({ ...failed, id: 40, run_number: 10, conclusion: "success" });
  assert.equal(result.reason, "newer-alert");
  const previousAttempt = await fx.run({ ...failed, run_attempt: 1, conclusion: "success" });
  assert.equal(previousAttempt.reason, "newer-alert");
  assert.equal(fx.state.issues[0].state, "open");
  assert.equal(fx.calls.some(call => call.route.endsWith("/comments")), false);
});

const dispatch = {
  id: 73, run_number: 33, run_attempt: 1, event: "repository_dispatch",
  actor: { login: "mberman84" }, head_branch: "main", head_sha: headSha,
  display_title: `Scarlet stable ${headSha}`, status: "completed", conclusion: "failure",
  html_url: "https://github.com/Forward-Future/scarlet/actions/runs/73",
};

test("only the coordinator's authorized dispatch counts as a batched release", async () => {
  const fx = makeFixture({ batched: true });
  for (const change of [
    { event: "push" }, { event: "push", conclusion: "success" }, { event: "workflow_dispatch" },
    { actor: { login: "another-user" } }, { actor: null }, { head_branch: "dev" },
    { display_title: `Scarlet stable ${newerSha}` }, { display_title: "Skipped dispatch", conclusion: "success" },
  ]) {
    assert.equal((await fx.run({ ...dispatch, ...change })).action, "noop");
  }
  assert.equal(fx.calls.length, 0);
  const legacy = makeFixture();
  assert.equal((await legacy.run(dispatch)).action, "noop");
  assert.equal(legacy.calls.length, 0);
});

test("a later landing on main does not suppress a batched release retry or its alert", async () => {
  const fx = makeFixture({ batched: true, mainSha: newerSha, runs: [dispatch] });
  assert.deepEqual(await fx.run(dispatch), { action: "rerun-failed-jobs", runId: 73 });
  assert.deepEqual(await fx.run({ ...dispatch, run_attempt: 2 }), { action: "opened-issue", issueNumber: 501 });
  assert.deepEqual(await fx.run({ ...dispatch, run_attempt: 3, conclusion: "success" }),
    { action: "closed-issue", issueNumber: 501 });
  assert.deepEqual(fx.state.reruns, ["/actions/runs/73/rerun-failed-jobs"]);
  assert.equal(fx.calls.some(c => c.route === "/git/ref/heads/main"), false);
  assert.ok(fx.calls.filter(c => c.route.endsWith("/runs")).every(c => c.query.get("event") === "repository_dispatch"));
});

test("scheduled checks skip unrelated runs and never count a skipped push as a recovery", async () => {
  const fx = makeFixture({ batched: true, mainSha: newerSha, runs: [
    { ...dispatch, id: 75, run_number: 35, event: "push", conclusion: "success" },
    { ...dispatch, id: 74, run_number: 34, display_title: "Skipped dispatch", conclusion: "success" },
    { ...dispatch, run_attempt: 2 },
  ] });
  assert.deepEqual(await fx.checkLatest(), { action: "opened-issue", issueNumber: 501 });
  assert.equal(fx.calls[0].query.get("event"), "repository_dispatch");
  assert.equal(fx.calls[0].query.get("branch"), "main");
});

test("a newer authorized dispatch or attempt supersedes old failure notifications", async () => {
  const next = { ...dispatch, id: 74, run_number: 34, head_sha: newerSha, display_title: `Scarlet stable ${newerSha}` };
  for (const newer of [
    { ...next, conclusion: "success" }, { ...next, status: "in_progress", conclusion: null },
    { ...dispatch, run_attempt: 2, status: "queued", conclusion: null }, { ...next, run_attempt: 2 },
  ]) {
    const fx = makeFixture({ batched: true, runs: [newer, dispatch] });
    assert.equal((await fx.run(dispatch)).action, "noop");
    assert.equal((await fx.run({ ...dispatch, run_attempt: 1, conclusion: "timed_out" })).action, "noop");
    assert.equal(fx.calls.some(c => c.method !== "GET"), false);
  }
});
