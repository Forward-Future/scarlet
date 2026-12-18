import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { toolAnnotations } from "@scarlet/mcp/annotations";
import { readTokenFile, withStandaloneTools } from "@scarlet/mcp/cli";
import { apiPathId, ScarletClient } from "@scarlet/shared";

const usage = `scarlet-engine cli [--server URL] [--data DIR | --token-file FILE] <command>

  projects                            List projects and their IDs
  create NAME                         Start an empty project
  import PATH|URL --project ID         Import an approved absolute path or a public media URL
  status [--project ID]                Check the engine or a project's work and renders
  export --project ID --out NAME.mp4  Save the current edit in the engine's approved export folder
  export --project ID (--mix NAME ... | --all-mixes) --name "{project} - {mix}"
                                      Save several mixes there, each named from the template, and measure each file
  tools                               List standalone MCP tool names
  tool NAME --help                    Show one tool's description and JSON schema
  tool NAME [--json OBJECT] [--project ID]
                                      Call a tool. Changes require a project ID.
Read-only tools default to the most recently updated project. Each command starts a new session.
The engine defaults to http://127.0.0.1:4000 and the token to ./data/access-token.`;

export function parseEngineCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals, tokens } = parseArgs({
    args: argv, allowPositionals: true, tokens: true,
    options: {
      server: { type: "string" }, data: { type: "string" }, "token-file": { type: "string" },
      out: { type: "string" }, project: { type: "string" }, json: { type: "string" }, help: { type: "boolean", short: "h" },
      mix: { type: "string", multiple: true }, "all-mixes": { type: "boolean" }, name: { type: "string" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name) && token.name !== "mix") throw new Error(`Give --${token.name} only once.`);
    if (token.value?.trim() === "") throw new Error(`--${token.name} needs a value.`);
    seen.add(token.name);
  }
  const [command = "help", ...args] = positionals;
  if (!["projects", "create", "import", "export", "status", "tools", "tool", "help"].includes(command)) {
    throw new Error(`Unknown command: ${command}. Run scarlet-engine cli --help.`);
  }
  if (values.data && values["token-file"]) throw new Error("Choose either --data or --token-file.");
  if (values.json !== undefined && (command !== "tool" || values.help)) throw new Error("Use --json only when calling a tool.");
  if (values.project !== undefined) {
    if (values.project.trim() !== values.project || values.project.toLowerCase() === "latest") {
      throw new Error("Use an explicit --project ID from projects.");
    }
    apiPathId(values.project);
    if (command === "create") throw new Error("Leave out --project when creating a new project.");
  }
  const help = !!values.help || command === "help";
  if (values.out !== undefined && command !== "export") throw new Error("Use --out only with export.");
  const several = !!values.mix || !!values["all-mixes"] || values.name !== undefined;
  if (several && command !== "export") throw new Error("Use --mix, --all-mixes and --name only with export.");
  if (command === "export" && !help) {
    if (!values.project || (!several && !values.out)) throw new Error("Use export --project ID --out NAME.mp4.");
    if (several && (values.out || !values.name || !values.mix === !values["all-mixes"])) {
      throw new Error("Use export --project ID with --mix NAME, repeated, or --all-mixes, and --name \"{project} - {mix}\".");
    }
  }
  const expected = ["create", "import", "tool"].includes(command) ? 1 : 0;
  if (args.length > expected || (!help && args.length < expected) || args.some(arg => !arg.trim())) {
    throw new Error(`Invalid arguments for ${command}. Run scarlet-engine cli --help.`);
  }
  const url = new URL(values.server ?? env.SCARLET_SERVER ?? `http://127.0.0.1:${env.SCARLET_PORT ?? 4000}`);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use a loopback engine URL such as http://127.0.0.1:4000.");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  const tokenFile = values["token-file"] ?? (values.data ? undefined : env.SCARLET_TOKEN_FILE)
    ?? resolve(values.data ?? env.SCARLET_DATA ?? "./data", "access-token");
  return { command, args, help, server: url.origin, tokenFile, project: values.project, out: values.out, json: values.json,
    several: several ? { mixes: values.mix ?? "all" as const, name: values.name! } : undefined };
}

type Options = ReturnType<typeof parseEngineCliArgs>;

export function engineCliClient(options: Options): ScarletClient {
  return new ScarletClient({ baseUrl: options.server, token: readTokenFile(options.tokenFile) });
}

function toolArguments(json: string | undefined): Record<string, unknown> {
  if (json === undefined) return {};
  try {
    const value = JSON.parse(json);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Do not print a script's potentially private arguments in a parse error. */ }
  throw new Error("Give --json a valid JSON object.");
}

/** Several mixes in one request. The files that were saved are reported even when others failed. */
async function exportMixes(client: ScarletClient, project: string, several: NonNullable<Options["several"]>) {
  const result = await client.post<{ projectId: string; files: Array<{ mix: string; out: string; renderId?: string; error?: { message: string } }>; error?: { message: string } }>(
    `/projects/${apiPathId(project)}/headless-export`, several);
  if (result?.error) throw new Error(result.error.message);
  if (result?.projectId !== project || !Array.isArray(result.files) || !result.files.length || result.files.some(file => !file.renderId === !file.error)) {
    throw new Error("Export was not confirmed. Check the output folder before retrying.");
  }
  const failed = result.files.filter(file => file.error);
  if (failed.length) {
    console.error(`[scarlet-engine cli] ${failed.length} of ${result.files.length} mixes were not exported.`);
    process.exitCode = 1;
  }
  return result;
}

async function execute(options: Options): Promise<unknown> {
  const { command, args: [arg], project, help, json } = options;
  const discovery = command === "tools" || help;
  const input = toolArguments(json);
  if (!discovery && !project && (command === "import" || (command === "tool" && !toolAnnotations(arg!).readOnlyHint))) {
    throw new Error("Choose a project with --project ID. Run projects to find its ID.");
  }
  // Schema discovery is local, including before the engine has started or a library exists.
  const client = discovery ? new ScarletClient({ baseUrl: options.server }) : engineCliClient(options);
  if (command === "create") return client.createProject({ name: arg! });
  if (command === "status" && !project) return { ok: true, projectCount: (await client.projects()).projects.length };
  if (options.several) return exportMixes(client, project!, options.several);
  if (command === "export") {
    const result = await client.post<{ projectId: string; version: string; renderId: string; out: string; error?: { message: string } }>(
      `/projects/${apiPathId(project!)}/headless-export`, { out: options.out });
    if (result?.error) throw new Error(result.error.message);
    if (typeof result?.renderId !== "string" || !result.renderId.trim() ||
        typeof result.version !== "string" || !result.version.trim() || result.projectId !== project || result.out !== options.out) {
      throw new Error("Export was not confirmed. Check the output folder before retrying.");
    }
    return result;
  }
  if (project && !discovery) await client.projectHeader(project);

  return withStandaloneTools(client, project, async mcp => {
    if (discovery) {
      const { tools } = await mcp.listTools();
      if (command === "tools") return { tools: tools.map(tool => tool.name) };
      const tool = tools.find(tool => tool.name === arg);
      if (!tool) throw new Error(`Unknown tool: ${arg}. Run tools to list the available names.`);
      return tool;
    }

    async function call(name: string, parameters: Record<string, unknown>) {
      const result = await mcp.callTool({ name, arguments: parameters });
      const blocks = Array.isArray(result.content) ? result.content : [];
      const first = blocks[0];
      if (result.isError) throw new Error(first?.text ?? `${name} failed.`);
      // Preserve non-text and multipart results, including frames and their accompanying timecodes.
      if (blocks.length !== 1 || first?.type !== "text") return result;
      try { return JSON.parse(first.text); } catch { return first.text; }
    }

    if (command === "projects") return call("project_list", {});
    if (command === "status") return call("scarlet_status", { sections: ["workspace", "renders"] });
    if (command === "tool") return call(arg!, input);

    // Leave local paths exactly as given for the engine's folder checks. A URL is always downloaded by
    // the engine's media importer, which applies the same public-address and size checks as the editor.
    let result;
    if (isAbsolute(arg!)) {
      result = await call("media_import", { paths: [arg] });
    } else {
      if (!/^https?:\/\//i.test(arg!)) throw new Error("Give import an absolute local path or an HTTP(S) URL.");
      const { media } = await client.importMedia(project!, { url: arg });
      result = await call("media_wait", { mediaIds: [media.id] });
    }
    const file = result.media?.[0];
    if (!file?.mediaId || file.status === "failed") throw new Error(file?.reason ?? "Scarlet could not import this file.");
    return result;
  });
}

export async function runEngineCli(argv: string[]): Promise<void> {
  const options = parseEngineCliArgs(argv);
  if (options.help && !(options.command === "tool" && options.args.length)) {
    console.log(usage);
    return;
  }
  console.log(JSON.stringify(await execute(options)));
}
