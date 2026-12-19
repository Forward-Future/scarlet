import assert from "node:assert/strict";
import test from "node:test";
import { checkLatestMainDesktopRun, handleDesktopWorkflowRun, WATCHDOG_MARKER, WATCHDOG_TITLE } from "./release-watchdog.mjs";

const headSha = "a".repeat(40);
const newerSha = "b".repeat(40);
const bot = { id: 41898282, login: "github-actions[bot]" };

const dispatch = {
  id: 73, run_number: 33, run_attempt: 1, event: "repository_dispatch",
  actor: { login: "mberman84" }, head_branch: "main", head_sha: headSha,
  display_title: `Scarlet stable ${headSha}`, status: "completed", conclusion: "failure",
  html_url: "https://github.com/Forward-Future/scarlet/actions/runs/73",
};

function makeFixture({ runs = [], jobs = [], issues = [], latestRelease = null, refuseRerun } = {}) {
  const calls = [];
  const state = { issues: structuredClone(issues), reruns: [] };
  const fetchImpl = async (url, { method = "GET", body } = {}) => {
    const route = new URL(url).pathname.replace("/repos/Forward-Future/scarlet", "");
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method, route, body: parsed, query: new URL(url).searchParams });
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
      if (refuseRerun) return Response.json({ message: refuseRerun }, { status: 403 });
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
      run: workflowRun,
      fetchImpl,
      retryDelayMs: 0,
      sleep: async () => {},
    }),
    checkLatest: () => checkLatestMainDesktopRun({
      repository: "Forward-Future/scarlet",
      token: "fixture-token",
      fetchImpl,
      retryDelayMs: 0,
      sleep: async () => {},
    }),
  };
}

test("a push alone cannot open or close an alert on a scheduled check", async () => {
  for (const conclusion of ["failure", "success"]) {
    const fx = makeFixture({
      runs: [{ ...dispatch, event: "push", run_attempt: 2, conclusion }],
      issues: [{ number: 501, state: "open", user: bot, body: WATCHDOG_MARKER }],
    });
    assert.deepEqual(await fx.checkLatest(), { action: "noop", reason: "no-runs" });
    assert.equal(fx.calls.some(call => call.method !== "GET"), false);
  }
});

test("auto-reruns failed jobs once on first Desktop failure or timeout", async () => {
  for (const conclusion of ["failure", "timed_out"]) {
    const fx = makeFixture();
    assert.deepEqual(await fx.run({ ...dispatch, conclusion }), { action: "rerun-failed-jobs", runId: 73 });
    assert.deepEqual(fx.state.reruns, ["/actions/runs/73/rerun-failed-jobs"]);
    assert.equal(fx.state.issues.length, 0);
  }
});

test("a run another watchdog has just restarted needs nothing more, but any other refusal is an error", async () => {
  // On 2026-12-14 two watchdogs ran three seconds apart, and GitHub's list of runs still showed the second one the failed attempt.
  const restarted = makeFixture({ runs: [dispatch], refuseRerun: "This workflow is already running" });
  assert.deepEqual(await restarted.run(dispatch), { action: "noop", reason: "already-running" });
  assert.equal(restarted.state.issues.length, 0);
  const refused = makeFixture({ runs: [dispatch], refuseRerun: "Resource not accessible by integration" });
  await assert.rejects(refused.run(dispatch), /returned 403: .*Resource not accessible by integration/);
});

test("cancelling an authorized dispatch does not restart it", async () => {
  const fx = makeFixture();
  assert.deepEqual(await fx.run({ ...dispatch, conclusion: "cancelled" }), { action: "noop", reason: "ignored-conclusion" });
  assert.equal(fx.calls.length, 0);
});

test("opens a single watchdog issue after attempt 2 still fails, and updates it without duplicating", async () => {
  const fx = makeFixture({
    jobs: [
      { name: "ci / Build and test (Windows)", conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/73/job/1" },
      { name: "build / Windows x64", conclusion: "success", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/73/job/2" },
    ],
    latestRelease: { tag_name: "v0.1.876", html_url: "https://github.com/Forward-Future/scarlet/releases/tag/v0.1.876" },
  });
  const failedRun = { ...dispatch, run_attempt: 2 };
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
  const result = await fx.run({ ...dispatch, conclusion: "success" });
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
  const failure = { ...dispatch, run_attempt: 2 };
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
    runs: [{ ...dispatch, status: "in_progress", conclusion: null }],
  });
  assert.deepEqual(await active.checkLatest(), { action: "noop", reason: "in-progress" });

  const stuck = makeFixture({
    runs: [{ ...dispatch, run_attempt: 2 }],
    jobs: [{ name: "publish", conclusion: "failure", html_url: "https://github.com/Forward-Future/scarlet/actions/runs/73/job/9" }],
  });
  assert.deepEqual(await stuck.checkLatest(), { action: "opened-issue", issueNumber: 501 });
  assert.equal(stuck.state.issues.length, 1);
});

test("a late successful retry leaves a newer failed run’s alert open", async () => {
  const failed = { ...dispatch, run_attempt: 2 };
  const fx = makeFixture({ runs: [failed] });
  await fx.run(failed);
  const result = await fx.run({ ...failed, id: 40, run_number: 10, conclusion: "success" });
  assert.equal(result.reason, "newer-alert");
  const previousAttempt = await fx.run({ ...failed, run_attempt: 1, conclusion: "success" });
  assert.equal(previousAttempt.reason, "newer-alert");
  assert.equal(fx.state.issues[0].state, "open");
  assert.equal(fx.calls.some(call => call.route.endsWith("/comments")), false);
});

test("only the coordinator's authorized dispatch counts as a batched release", async () => {
  const fx = makeFixture();
  for (const change of [
    { event: "push" }, { event: "push", conclusion: "success" }, { event: "workflow_dispatch" },
    { actor: { login: "another-user" } }, { actor: null }, { head_branch: "dev" },
    { display_title: `Scarlet stable ${newerSha}` }, { display_title: "Skipped dispatch", conclusion: "success" },
  ]) {
    assert.equal((await fx.run({ ...dispatch, ...change })).action, "noop");
  }
  assert.equal(fx.calls.length, 0);
});

test("a later landing on main does not suppress a batched release retry or its alert", async () => {
  const fx = makeFixture({ runs: [
    { ...dispatch, id: 74, run_number: 34, event: "push", head_sha: newerSha, conclusion: "success" },
    dispatch,
  ] });
  assert.deepEqual(await fx.run(dispatch), { action: "rerun-failed-jobs", runId: 73 });
  assert.deepEqual(await fx.run({ ...dispatch, run_attempt: 2 }), { action: "opened-issue", issueNumber: 501 });
  assert.deepEqual(await fx.run({ ...dispatch, run_attempt: 3, conclusion: "success" }),
    { action: "closed-issue", issueNumber: 501 });
  assert.deepEqual(fx.state.reruns, ["/actions/runs/73/rerun-failed-jobs"]);
  assert.equal(fx.calls.some(c => c.route === "/git/ref/heads/main"), false);
  assert.ok(fx.calls.filter(c => c.route.endsWith("/runs")).every(c => c.query.get("event") === "repository_dispatch"));
});

test("scheduled checks skip unrelated runs and never count a skipped push as a recovery", async () => {
  const fx = makeFixture({ runs: [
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
    const fx = makeFixture({ runs: [newer, dispatch] });
    assert.equal((await fx.run(dispatch)).action, "noop");
    assert.equal((await fx.run({ ...dispatch, run_attempt: 1, conclusion: "timed_out" })).action, "noop");
    assert.equal(fx.calls.some(c => c.method !== "GET"), false);
  }
});
