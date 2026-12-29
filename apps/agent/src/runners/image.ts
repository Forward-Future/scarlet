import { ScarletClient } from "@scarlet/shared";
import { OPENROUTER_HEADERS } from "../providers.js";
import type { RunAgentResult } from "./types.js";

interface ImageRun {
  agent: string;
  model: string;
  url: string;
  token: string;
  mcp: Record<string, string>;
}

const failed = (error: string): RunAgentResult => ({ ok: false, summary: "", error });

/** Accept embedded bytes only. A provider-controlled URL must never cause a second request. */
async function imageData(response: Response) {
  if (!response.body) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 46 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const data = body?.data?.[0]?.b64_json;
  if (typeof data === "string") return data;
  const url = body?.choices?.[0]?.message?.images?.[0]?.image_url?.url;
  if (typeof url === "string" && /^data:image\/(png|jpeg|webp);base64,/i.test(url)) return url.slice(url.indexOf(",") + 1);
}

/** Direct image endpoints need neither a chat session nor tool calling. The engine still owns the job and checks the result. */
export async function runImage({ agent, model, url, token, mcp }: ImageRun, signal?: AbortSignal): Promise<RunAgentResult> {
  const { SCARLET_SERVER: baseUrl, SCARLET_TOKEN, SCARLET_PROJECT: project, SCARLET_TASK: taskId, SCARLET_TASK_STARTED_AT: startedAt } = mcp;
  const stale = failed("The image request is no longer active.");
  if (!baseUrl || !project || !taskId || !startedAt || !model || !url) return stale;
  try {
    const client = new ScarletClient({ baseUrl, token: SCARLET_TOKEN }).forProject(project, { taskId, startedAt });
    const { task } = await client.task(taskId, "none");
    const job = task.context.imageGenerate;
    if (!job || task.kind !== "image_generate" || task.id !== taskId || task.projectId !== project ||
        task.startedAt !== startedAt || !["claimed", "running"].includes(task.state) ||
        task.agent !== agent || task.model !== model || !task.outputModalities?.includes("image")) return stale;
    const prompt = [job.prompt, job.aspectRatio && `Aspect ratio: ${job.aspectRatio}`,
      job.transparent && "Use a transparent RGBA PNG background.",
      ...(job.references ?? []).map((ref, i) => ref.note && `Reference ${i + 1}: ${ref.note}`)].filter(Boolean).join("\n");
    const refs = [];
    for (const ref of job.references ?? []) {
      const bytes = await client.generatedImageReferenceBytes(project, job.jobId, ref.id);
      const type = ref.filename.endsWith(".png") ? "image/png" : ref.filename.endsWith(".webp") ? "image/webp" : "image/jpeg";
      refs.push({ bytes, type, filename: ref.filename });
    }
    const chat = agent === "openrouter" || task.outputModalities.includes("text");
    const headers = new Headers(agent === "openrouter" ? OPENROUTER_HEADERS : {});
    if (token && token !== agent) headers.set("Authorization", `Bearer ${token}`);
    let body: string | FormData;
    if (chat) {
      const content = [{ type: "text", text: prompt }, ...refs.map(({ type, bytes }) => ({
        type: "image_url", image_url: { url: `data:${type};base64,${Buffer.from(bytes).toString("base64")}` },
      }))];
      body = JSON.stringify({ model, messages: [{ role: "user", content }],
        modalities: task.outputModalities.includes("text") ? ["image", "text"] : ["image"],
        ...(job.aspectRatio && { image_config: { aspect_ratio: job.aspectRatio } }) });
    } else if (refs.length) {
      body = new FormData();
      body.set("model", model);
      body.set("prompt", prompt);
      for (const { bytes, type, filename } of refs) body.append("image[]", new Blob([new Uint8Array(bytes)], { type }), filename);
    } else {
      body = JSON.stringify({ model, prompt });
    }
    if (typeof body === "string") headers.set("Content-Type", "application/json");
    const path = chat ? "chat/completions" : refs.length ? "images/edits" : "images/generations";
    const deadline = AbortSignal.timeout(300_000);
    const response = await fetch(`${url}/v1/${path}`, {
      method: "POST", headers, body, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return failed(`The image provider declined the request (HTTP ${response.status}).`);
    }
    const data = await imageData(response);
    if (!data) return failed("The provider did not return an embedded image.");
    await client.submitGeneratedImage(project, job.jobId, { taskId, data });
    return { ok: true, summary: "Generated the image." };
  } catch {
    return failed(signal?.aborted ? "Image generation stopped." : "Could not generate or save the image. Check the provider and model.");
  }
}

/** The desktop supplies credentials only through this private pipe. */
export async function runImageDesktop() {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const parent = process.ppid;
  const stop = new AbortController();
  const watch = setInterval(() => { if (process.ppid !== parent) stop.abort(); }, 1000).unref();
  try {
    const result = await runImage(JSON.parse(input), stop.signal);
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } finally {
    clearInterval(watch);
  }
}
