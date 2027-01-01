#!/usr/bin/env node
/**
 * scarlet-engine — one executable for everything that is not the UI:
 *
 *   scarlet-engine serve [--port 4000] [--data ./data] [--solo | --headless [--import-dir DIR] [--export-dir DIR]]
 *   scarlet-engine cli <command> [options]
 *   scarlet-engine mcp [--server URL] [--token-file PATH] [--project ID|latest] [--data DIR] [...]
 *
 * `serve` is the default when no subcommand is given (so `scarlet-server` keeps
 * working). Scarlet is single-user: there is no login, just an access token
 * for the local user (kept in `<data>/access-token`). The desktop app uses
 * `--solo` to bind the API to loopback and receive the startup handshake:
 *
 *   SCARLET_READY {"port":N,"url":"http://127.0.0.1:N","token":"sct_...","editorToken":"sct_...","userId":"usr_...","dataDir":"..."}
 */
import { closeSync, existsSync, fstatSync, readdirSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    // `--data=/a/b=c`: the value is everything after the first "=".
    const eq = a.indexOf("=");
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else out[key] = true;
  }
  return out;
}

const HELP = `scarlet-engine <command> [options]

  serve   [--port 4000] [--data ./data] [--solo | --headless [--import-dir DIR] [--export-dir DIR]] [--no-background-prep]
          Run the headless Scarlet engine (default command).
          --solo   loopback only, print SCARLET_READY {...} when up (the desktop app).
          --headless  run with no desktop app on 127.0.0.1 only: clients use the access token,
                      and import only files inside --import-dir DIR (none without it).
          --export-dir DIR  allow cli export to save new MP4 files in this folder only.
          --no-background-prep  skip speculative source proxies, read-ahead picture/dialogue scans,
                                and startup backup checkpoints (explicit requests still run).
  cli     <command> [options]
          Run a single command against a local engine. Use cli --help for commands.
  mcp     [--server URL] [--token-file PATH] [--project ID|latest] [--data DIR] [--task ID] [--agent X] [--model M] [--workdir DIR]
          Run the Scarlet MCP server over stdio (what AI CLIs connect to). Defaults to the running Scarlet desktop app and its latest project.

Environment: SCARLET_PORT, SCARLET_DATA, SCARLET_SKILLS_SEED,
             SCARLET_HEADLESS=1, SCARLET_IMPORT_DIR, SCARLET_EXPORT_DIR,
             SCARLET_BACKGROUND_PREP=0 (same as --no-background-prep),
             SCARLET_HOST (bind address, default 127.0.0.1),
             OPENAI_API_KEY, ELEVENLABS_API_KEY, ELEVENLABS_TRANSCRIPTION_MODEL (transcription),
             FFMPEG_PATH / FFPROBE_PATH,
             YT_DLP_PATH (a yt-dlp to read videos on the web with, in place of the one Scarlet fetches),
             SCARLET_TELEMETRY_ENABLED (false turns off anonymous usage reports; see docs/telemetry.md)`;

async function runMcp(argv: string[]) {
  // Inside the single-file bundle the MCP module would otherwise also run its
  // own auto-main; this flag tells it the engine is in charge.
  process.env.SCARLET_ENGINE_EMBEDDED = "1";
  const { main: runMcpCli } = await import("@scarlet/mcp/cli");
  await runMcpCli(argv);
}

// The desktop supervisor treats 78 as permanent startup damage. Retrying cannot repair a library.
function stopForDamage(): never {
  console.error("[db] SQLITE_CORRUPT: Scarlet stopped opening the damaged library. Preserve it and its backups for recovery.");
  process.exit(78);
}

// The desktop can distinguish a privacy policy rejection from a temporary Windows lock.
// Never print the failed PowerShell command, its stack or the name of a private file.
function stopForPrivacy(error: import("./privateStorage.js").WindowsPrivacyError): never {
  const stage = error.exitCode === 85 ? "startup" : error.exitCode === 80 ? "session" : "library";
  console.error(`[lifecycle] startup-access stage=${stage} operation=${error.exitCode === 85 ? "access" : "privacy"} code=${error.exitCode}`);
  process.exit(error.exitCode);
}

async function runServe(argv: string[]) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.web !== undefined) {
    console.error("The engine serves the API only. Open the Scarlet desktop app to edit a project.");
    process.exitCode = 2;
    return;
  }
  // Analysis workers and agent tool connections use the same executable.
  // Initialize the HTTP engine only in the process that will serve requests.
  const [
    { DeviceLinks, devices }, { logMachine, settingsLine }, { serve }, { createApp },
    { accessToken, editorToken, localUser, publishDesktopSession }, { attachWebSocket }, { DEFAULT_POSTHOG_KEY, SCARLET_VERSION }, { humanDuration }, { libraryDamaged }, { windowsStartupAccess },
    { importFolder }, { watchLoad }, { isOutOfDiskError },
    { resolveLocalRuntime },
  ] = await Promise.all([
    import("./devices/links.js"), import("./services/machine.js"),
    import("@hono/node-server"), import("./app.js"), import("./auth.js"), import("./ws.js"),
    import("./telemetry/config.js"), import("./logText.js"), import("./libraryRecovery.js"), import("./privateStorage.js"),
    import("./headless.js"), import("./services/computerLoad.js"), import("./services/diskSpace.js"),
    import("./transcribe/localRuntime.js"),
  ]);
  const solo = args.solo === true;
  const headless = args.headless === true || process.env.SCARLET_HEADLESS === "1";
  let backgroundPrep = true;
  let importDir: string | undefined;
  let exportDir: import("./headless.js").HeadlessOptions["exportDir"];
  try {
    if (args["no-background-prep"] !== undefined && args["no-background-prep"] !== true) {
      throw new Error("--no-background-prep takes no value.");
    }
    const bgEnv = process.env.SCARLET_BACKGROUND_PREP?.trim().toLowerCase();
    backgroundPrep = args["no-background-prep"] !== true && bgEnv !== "0" && bgEnv !== "false";
    if (args.headless !== undefined && args.headless !== true) throw new Error("--headless takes no value. Use --import-dir DIR to choose a folder.");
    if (headless && solo) throw new Error("--headless runs the engine without the desktop app. Leave out --solo.");
    if (args["import-dir"] !== undefined && !headless) throw new Error("--import-dir is for a headless engine. Add --headless.");
    const folder = headless ? args["import-dir"] ?? process.env.SCARLET_IMPORT_DIR : undefined;
    if (folder === true || folder === "") throw new Error("--import-dir needs a folder.");
    if (folder) importDir = importFolder(folder);
    if (args["export-dir"] !== undefined && !headless) throw new Error("--export-dir requires --headless.");
    const output = headless ? args["export-dir"] ?? process.env.SCARLET_EXPORT_DIR : undefined;
    if (output === true || output === "") throw new Error("--export-dir needs a folder.");
    if (output) exportDir = (await import("./services/headlessOutput.js")).outputFolder(output);
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 2;
    return;
  }
  const port = Number(args.port ?? process.env.SCARLET_PORT ?? (solo ? 0 : 4000));
  const dataDir = resolve(String(args.data ?? process.env.SCARLET_DATA ?? "./data"));
  // When running from source the repo's skills/ dir is preferred; the compiled
  // engine falls back to the set bundled at build time.
  let defaultSeed: string | undefined;
  try {
    defaultSeed = resolve(dirname(fileURLToPath(import.meta.url)), "../../../skills");
  } catch {
    defaultSeed = undefined;
  }
  const skillsSeedDir =
    process.env.SCARLET_SKILLS_SEED ?? (defaultSeed && hasSkills(defaultSeed) ? defaultSeed : undefined);
  // The sample project ships beside the desktop app; from source it is the checkout's samples/ folder.
  const checkoutSample = defaultSeed && resolve(defaultSeed, "../samples/first-project");
  const sampleDir = process.env.SCARLET_SAMPLE_DIR ?? (checkoutSample && existsSync(resolve(checkoutSample, "sample.json")) ? checkoutSample : undefined);

  // Nothing else catches these, and either one stops the engine. Say so in the log's own form as it goes.
  let ready = false, toldFull = -Infinity;
  const fatal = (what: string) => (err: unknown) => {
    // Database reads in the listening callback happen after runServe has already returned.
    const blocked = !ready && windowsStartupAccess(err);
    if (blocked) return stopForPrivacy(blocked);
    if (!ready && libraryDamaged(err)) return stopForDamage();
    const said = `${what}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`;
    // A full disk refuses every save until there is room again. A request says so in its answer, and a save nobody
    // waits for is tried again by its own timer. An engine started in this one's place would only stop on the next.
    if (ready && isOutOfDiskError(err)) {
      if (performance.now() - toldFull < 60_000) return;
      toldFull = performance.now();
      return ctx.log(`[error] out of disk space for ${said}`);
    }
    console.error(`[error] engine stopped on ${said}`);
    process.exit(1);
  };
  process.on("uncaughtException", fatal("an uncaught error"));
  process.on("unhandledRejection", fatal("an unhandled rejection"));

  const managedServer = !solo && !headless && process.env.SCARLET_MANAGED_SERVER === "1";
  const rawSupervisorFd = managedServer ? process.env.SCARLET_SUPERVISOR_FD : undefined;
  delete process.env.SCARLET_SUPERVISOR_FD;
  const supervisorFd = rawSupervisorFd && /^\d+$/.test(rawSupervisorFd) ? Number(rawSupervisorFd) : undefined;
  const { app, ctx } = createApp({
    dataDir,
    skillsSeedDir,
    sampleDir,
    managedServer,
    desktopPid: solo ? process.ppid : undefined,
    headless: headless ? { importDir, exportDir } : undefined,
    prepareSourceProxies: backgroundPrep,
    readPicturesAhead: backgroundPrep,
    scanDialogueAhead: backgroundPrep,
    backgroundCheckpoints: backgroundPrep,
    // A server operator must opt in. Do not change the desktop library’s saved reporting preference.
    telemetry: { posthogKey: isSea() && (!headless || process.env.SCARLET_TELEMETRY_ENABLED === "1") ? DEFAULT_POSTHOG_KEY : undefined },
    modelPrices: { fetch },
  });

  watchLoad(ctx);

  // A headless engine answers only this computer until remote access gets its own option.
  const hostname = solo || headless ? "127.0.0.1" : (process.env.SCARLET_HOST ?? "127.0.0.1");
  // One line saying what this engine is and how it is set up, so a log read later knows what it came from.
  const logReady = (boundPort: number) => {
    let transcription = "unknown";
    try {
      transcription = ctx.settings().transcription.provider;
    } catch (err) {
      transcription = `unreadable (${(err as Error).message})`;
    }
    const telemetry = ctx.telemetry.unavailable ? "unavailable" : ctx.telemetry.active ? "on" : "off";
    ctx.log(`[lifecycle] ready port=${boundPort} version=${SCARLET_VERSION} node=${process.version} solo=${solo} transcription=${transcription} telemetry=${telemetry} startup=${humanDuration(process.uptime() * 1000)} data=${dataDir}`);
    logMachine(line => ctx.log(line), ctx.shutdown, undefined, { dataDir });
    try {
      const current = ctx.settings();
      ctx.log(`[lifecycle] settings ${settingsLine(current, resolveLocalRuntime(ctx, current.transcription).selected)}`);
    } catch { /* Unreadable settings are said in the ready line. */ }
  };
  // A kit's address names each item in it. Those of a big library take more than the 16 KB Node reads by default.
  const server = serve({ fetch: app.fetch, port, hostname, serverOptions: { maxHeaderSize: 64 * 1024 } }, (info: AddressInfo) => {
    if (!headless) new DeviceLinks(ctx, info.port);
    const user = localUser(ctx);
    const token = accessToken(ctx);
    if (solo) {
      publishDesktopSession(ctx, info.port);
      const handshake = { port: info.port, url: `http://127.0.0.1:${info.port}`, token, editorToken: editorToken(ctx), userId: user.id, dataDir, version: SCARLET_VERSION };
      console.log(`SCARLET_READY ${JSON.stringify(handshake)}`);
      ready = true;
      logReady(info.port);
      return;
    }
    const settings = ctx.settings();
    if (supervisorFd !== undefined && supervisorFd >= 3 && Number.isSafeInteger(supervisorFd)) {
      try {
        if (fstatSync(supervisorFd).isFIFO()) {
          writeSync(supervisorFd, `${JSON.stringify({ editorToken: editorToken(ctx) })}\n`);
        }
      } catch { /* Supervisor closed the handshake pipe. */ } finally {
        try { closeSync(supervisorFd); } catch { /* Already closed. */ }
      }
    }
    ready = true;
    console.log(`Scarlet engine listening on ${hostname}:${info.port}`);
    console.log(`  data:          ${dataDir}`);
    console.log(`  transcription: ${settings.transcription.provider}`);
    console.log(`  access token:  ${ctx.paths.accessToken} (agent host / MCP: --token-file)`);
    if (headless) console.log(`  import folder: ${importDir ?? "none, so imports are refused"}`);
    if (headless) console.log(`  export folder: ${exportDir?.root ?? "none, so exports are refused"}`);
    if (headless && process.env.SCARLET_HOST) console.log(`  SCARLET_HOST ${process.env.SCARLET_HOST} is ignored: a headless engine listens on 127.0.0.1 only.`);
    logReady(info.port);
  }) as Server;

  // Multi-GB uploads can outlast Node's default five-minute request deadline.
  server.requestTimeout = 6 * 60 * 60 * 1000;
  // Node closes a connection idle for five seconds, and the desktop's agent host reuses one for a minute and a half:
  // an event posted after a quiet stretch met the closed end and was lost ("post event failed: error sending request",
  // seven times in a week of logs). The engine keeps a connection longer than any of its clients does.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  attachWebSocket(server, ctx, headless ? undefined : (req,socket,head) => { void devices(ctx).websocket(req,socket,head); });

  let stopping = false;
  const shutdown = async (via: string) => {
    if (stopping) return;
    stopping = true;
    if (!solo) console.log("shutting down...");
    ctx.log(`[lifecycle] shutting down via=${via}`);
    server.close();
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // The desktop app closes our stdin when it exits; treat that as a stop signal
  // so a crashed parent never leaves an orphan engine running.
  if (solo && stdinIsPipe()) {
    process.stdin.resume();
    process.stdin.on("end", () => shutdown("stdin"));
    process.stdin.on("close", () => shutdown("stdin"));
  }
}

/**
 * True when stdin is a pipe/socket from a parent process. Windows reports pipes
 * with no type flag at all, so test for what it is not: a TTY, a null/character
 * device, or a regular file.
 */
function stdinIsPipe(): boolean {
  try {
    const st = fstatSync(0);
    if (process.stdin.isTTY) return false;
    return !st.isCharacterDevice() && !st.isFile() && !st.isDirectory();
  } catch {
    return false;
  }
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "serve";
const rest = command === argv[0] ? argv.slice(1) : argv;

if (command === "review-spots") {
  if (rest.length !== 3) process.exit(2);
  import("./services/spotWorker.mjs").catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
} else if (command === "audio-worker") {
  // The aligner and the filler model, kept loaded for the engine that started this process.
  import("./transcribe/audioWorker.js").then(({ serveAudioWorker }) => serveAudioWorker()).catch(err => {
    console.error(`[audio] ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
} else if (command === "diarize-audio") {
  // Optional trailing flags: "cpu" skips the GPU runtime; "--min-duration-on=<seconds>" raises the minimum turn length;
  // "--sessions=<count>" shares the work among so many sessions, and a message { sessions } sets how many are at work.
  if (rest.length < 3 || rest.length > 6) process.exit(2);
  let cpuOnly = false;
  let minDurationOn = 0.25;
  let hasMinDuration = false;
  let sessions = 1;
  for (const flag of rest.slice(3)) {
    if (flag === "cpu" && !cpuOnly) {
      cpuOnly = true;
    } else if (flag.startsWith("--min-duration-on=") && !hasMinDuration) {
      const value = Number(flag.slice("--min-duration-on=".length));
      if (!Number.isFinite(value) || value <= 0 || value > 10) process.exit(2);
      minDurationOn = value;
      hasMinDuration = true;
    } else if (/^--sessions=[2-8]$/.test(flag) && sessions === 1) {
      sessions = Number(flag.slice("--sessions=".length));
    } else {
      process.exit(2);
    }
  }
  import("./transcribe/speakerWorker.js").then(async ({ runSpeakerWorker }) => {
    const onProgress = (progress: unknown) => process.send?.(progress);
    const onLimit = (limit: (sessions: number) => void) => {
      process.on("message", (message: { sessions?: unknown } | null) => { if (Number.isInteger(message?.sessions)) limit(message!.sessions as number); });
      // Listening alone would keep this process from ending.
      process.channel?.unref();
    };
    const turns = sessions > 1
      ? await runSpeakerWorker(rest[0]!, rest[1]!, rest[2]!, onProgress, cpuOnly, minDurationOn, { sessions, onLimit })
      : hasMinDuration
      ? await runSpeakerWorker(rest[0]!, rest[1]!, rest[2]!, onProgress, cpuOnly, minDurationOn)
      : await runSpeakerWorker(rest[0]!, rest[1]!, rest[2]!, onProgress, cpuOnly);
    process.stdout.write(JSON.stringify(turns));
  }).catch(err => {
    console.error(`[speakers] ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  });
} else if (command === "image-run") {
  import("@scarlet/agent").then(({ runImageDesktop }) => runImageDesktop())
    .catch(() => { process.exitCode = 1; });
} else if (command === "opencode-run") {
  // Desktop-to-engine private pipe. Never print a malformed request, which carries the task access token.
  import("@scarlet/agent").then(({ runOpenCodeDesktop }) => runOpenCodeDesktop())
    .catch(() => { process.exitCode = 1; });
} else if (command === "model-catalog") {
  const [agent, file, ...custom] = rest;
  if ((agent !== "claude" && agent !== "codex" && agent !== "gemini" && agent !== "opencode") || !file) process.exit(2);
  import("@scarlet/agent/dist/modelCatalog.js")
    .then(({ discoverModels }) => discoverModels(agent, file, process.env, custom))
    .then((catalog) => console.log(JSON.stringify(catalog ?? null)))
    .catch(err => {
      console.error(`[models] ${agent}: ${err instanceof Error ? err.message : err}`);
      const detail = err && typeof err === "object" && "detail" in err && typeof err.detail === "string" ? err.detail : "";
      if (detail) console.error(`[models] ${agent} detail: ${detail}`);
      process.exitCode = 1;
    });
} else if (command === "subscription-quota") {
  const [agent, file] = rest;
  if ((agent !== "claude" && agent !== "codex" && agent !== "gemini") || !file) process.exit(2);
  import("@scarlet/agent/dist/quota.js")
    .then(({ probeSubscriptionQuota }) => probeSubscriptionQuota(agent, file, process.env, msg => console.error(`[quota] ${agent}: ${msg}`)))
    .then((quota) => console.log(JSON.stringify(quota ?? null)))
    .catch(err => {
      console.error(`[quota] ${agent}: ${err instanceof Error ? err.message : err}`);
      process.exitCode = 1;
    });
} else if (command === "cli") {
  // The single executable also includes the MCP entry point. Only the selected command should run.
  process.env.SCARLET_ENGINE_EMBEDDED = "1";
  import("./engineCli.js").then(({ runEngineCli }) => runEngineCli(rest)).catch(err => {
    console.error(`[scarlet-engine cli] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
} else if (command === "mcp") {
  runMcp(rest).catch((err) => {
    console.error(`[scarlet-engine mcp] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
} else if (command === "serve") {
  runServe(rest).catch(async err => {
    const { windowsStartupAccess } = await import("./privateStorage.js");
    const blocked = windowsStartupAccess(err);
    if (blocked) return stopForPrivacy(blocked);
    const { libraryDamaged } = await import("./libraryRecovery.js");
    if (libraryDamaged(err)) return stopForDamage();
    console.error(err instanceof Error ? err.stack : err);
    process.exit(1);
  });
} else if (command === "--help" || command === "help") {
  console.log(HELP);
} else {
  console.error(`unknown command: ${command}\n\n${HELP}`);
  process.exit(2);
}

/** Whether a folder holds skills: any `<name>/SKILL.md`, whatever the skills are called. */
function hasSkills(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some(entry => entry.isDirectory() && existsSync(resolve(dir, entry.name, "SKILL.md")));
  } catch {
    return false;
  }
}
