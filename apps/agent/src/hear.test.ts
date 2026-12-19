import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
// `tools/hear.mjs` is one file with nothing to install, so it can be copied to any computer. It is tested here because
// this package's tests run on Linux, macOS and Windows. It has no types of its own.
// @ts-ignore
import * as tool from "../../../tools/hear.mjs";

const hear: any = tool;
const HEAR = fileURLToPath(new URL("../../../tools/hear.mjs", import.meta.url));
const ffmpeg: string | undefined = hear.findOnPath("ffmpeg");
/** Always the first word of each group: "purple lanterns visited the sleepy accountant". */
const first = () => 0;
const SENTENCE = "Purple lanterns visited the sleepy accountant.";

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hear-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A mono 16 kHz WAV of a quiet tone. */
function tone(seconds: number): Buffer {
  const count = Math.round(seconds * 16000);
  const file = Buffer.alloc(44 + count * 2);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(36 + count * 2, 4);
  file.write("WAVEfmt ", 8, "ascii");
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(16000, 24);
  file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36, "ascii");
  file.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) file.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 220 * i) / 16000)), 44 + i * 2);
  return file;
}

interface Asked { args: string[]; content: string; bytes: number; room: string[] }

/**
 * A stand-in for `agy` that answers with `says` and writes down what it was asked. On Windows it is a .cmd launcher,
 * as an npm-installed command is there.
 */
async function listener(says: string): Promise<{ env: NodeJS.ProcessEnv; asked: () => Promise<Asked[]> }> {
  const dir = await tempDir();
  const log = join(dir, "asked.jsonl");
  const script = join(dir, "fake-agy.mjs");
  await writeFile(script, `
import { appendFileSync, readdirSync, statSync } from "node:fs";
let input = "";
process.stdin.setEncoding("utf8");
for await (const piece of process.stdin) input += piece;
const content = JSON.parse(input).message.content;
const file = /audio file at (.+?) with your file viewer/.exec(content)[1];
appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args: process.argv.slice(2), content, bytes: statSync(file).size, room: readdirSync(process.cwd()) }) + "\\n");
console.log(JSON.stringify({ event: "init", init: { model: "fake" } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: process.env.FAKE_AGY_SAYS, usage: { total_tokens: 1234 } } }));
`);
  const launcher = join(dir, process.platform === "win32" ? "agy.cmd" : "agy");
  await writeFile(launcher, process.platform === "win32" ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(launcher, 0o755);
  vi.stubEnv("FAKE_AGY_LOG", log);
  vi.stubEnv("FAKE_AGY_SAYS", says);
  return {
    env: { ...process.env, HEAR_AGY: launcher, HEAR_MODEL: undefined },
    asked: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Asked),
  };
}

async function run(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await hear.main(argv, { env, print: (line: string) => lines.push(line), pick: first });
  return { code, text: lines.join("\n") };
}

const seconds = (bytes: number) => (bytes - 44) / 32000;

afterEach(() => vi.unstubAllEnvs());

describe("hear", () => {
  it.skipIf(!ffmpeg)("reports what the listener heard once it repeats the check sentence", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    await writeFile(clip, tone(1));
    const agy = await listener(`Goal: listen | Last: opened the file\n\n**CHECK:** ${SENTENCE}\n**HEARD:** He says hello twice.\nThe second one is clipped.`);

    const whole = await run([clip, "-q", "What is said?"], agy.env);
    expect(whole.code).toBe(0);
    expect(whole.text).toContain("== clip.wav\nHEARD (by gemini-4-neon-medium");
    expect(whole.text).toContain("1,234 tokens");
    expect(whole.text).toContain("He says hello twice.\nThe second one is clipped.");

    const check = await run(["--check"], agy.env);
    expect(check).toEqual({ code: 0, text: "HEARD: gemini-4-neon-medium repeated a made-up spoken sentence, so it can hear." });

    const part = await run([clip, "--from", "0.25", "--to=0.75"], agy.env);
    expect(part.text).toContain("== clip.wav 0.25-0.75 s\nHEARD");

    const [withClip, checkOnly, passage] = await agy.asked();
    // The request goes in on standard input, and the command line holds nothing a shell could misread.
    expect(withClip!.args).toEqual(["-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-neon-medium", "--mode", "plan", "--print-timeout", "240s"]);
    expect(withClip!.content).toContain("Question about the clip: What is said?");
    expect(checkOnly!.content).not.toContain("Question about the clip");
    // The sentence is only in the sound: the listener's folder holds the one file, named for nothing.
    expect(withClip!.room).toEqual(["listen.wav"]);
    expect(withClip!.content).not.toMatch(/purple|lanterns|accountant/i);
    // The file is the check sentence, a beep, then the clip, or the passage asked for.
    expect(seconds(checkOnly!.bytes)).toBeGreaterThan(2.5);
    expect(seconds(withClip!.bytes) - seconds(checkOnly!.bytes)).toBeCloseTo(1, 1);
    expect(seconds(passage!.bytes) - seconds(checkOnly!.bytes)).toBeCloseTo(0.5, 1);
  });

  it.skipIf(!ffmpeg)("counts nothing when the sound did not reach the listener, after asking once more", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    await writeFile(clip, tone(0.5));
    const deaf = await listener('DID NOT HEAR\nbinary file type "audio/wav" is not supported by the current model');
    const got = await run([clip], deaf.env);
    expect(got.code).toBe(2);
    expect(got.text).toContain("DID NOT HEAR: gemini-4-neon-medium did not repeat the check sentence");
    expect(got.text).toContain("Nothing here counts as listening.");
    expect(got.text).not.toContain("\nHEARD");
    expect(await deaf.asked()).toHaveLength(2);
  });

  it.skipIf(!ffmpeg)("is not taken in by a listener that guesses the sentence or describes the clip without it", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    await writeFile(clip, tone(0.5));
    const guesser = await listener("CHECK: Purple lanterns visited the sleepy lighthouse.\nHEARD: It sounds clean.");
    expect((await run([clip], guesser.env)).code).toBe(2);
    const confident = await listener("HEARD: I listened closely and the join is clean.");
    const got = await run([clip], confident.env);
    expect(got.code).toBe(2);
    expect(got.text).toContain("DID NOT HEAR");
  });

  it.skipIf(!ffmpeg)("turns down what it cannot play without asking the listener", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    const words = join(dir, "notes.txt");
    await writeFile(clip, tone(0.5));
    await writeFile(words, "not a recording");
    const agy = await listener(`CHECK: ${SENTENCE}\nHEARD: fine`);
    const got = await run([join(dir, "missing.wav"), words, clip, "--from", "0", "--to", "500"], agy.env);
    expect(got.code).toBe(2);
    expect(got.text).toContain("== missing.wav 0-500 s\nDID NOT HEAR: there is no file at");
    expect(got.text).toMatch(/== notes\.txt 0-500 s\nDID NOT HEAR: (ffmpeg could not read it|it has no sound)/);
    expect(got.text).toContain("== clip.wav 0-500 s\nDID NOT HEAR: 500 s is too long to judge by ear in one listen");
    expect((await run([clip, "--from", "2"], agy.env)).text).toContain("--from and --to leave nothing of it (it is 0.5 s long)");
    expect(await agy.asked()).toEqual([]);
  });

  it.skipIf(!ffmpeg)("counts only a passage the clip has, and names that one", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    await writeFile(clip, tone(1));
    const agy = await listener(`CHECK: ${SENTENCE}\nHEARD: Nothing plays after the beep.`);
    // Past the end only the check sentence would play, which any listener can repeat.
    const past = await run([clip, "--from", "2", "--to", "3"], agy.env);
    expect(past.code).toBe(2);
    expect(past.text).toContain("== clip.wav 2-3 s\nDID NOT HEAR: --from and --to leave nothing of it (it is 1.0 s long)");
    expect(await agy.asked()).toEqual([]);
    const over = await run([clip, "--from", "0.5", "--to", "3"], agy.env);
    expect(over.text).toContain("== clip.wav 0.5-1 s\nHEARD (by");
  });

  it.skipIf(!ffmpeg)("counts nothing when the listener says the clip did not reach it, though it repeated the sentence", { timeout: 120_000 }, async () => {
    const dir = await tempDir();
    const clip = join(dir, "clip.wav");
    await writeFile(clip, tone(0.5));
    const half = await listener(`CHECK: ${SENTENCE}\nHEARD: **DID NOT HEAR**: the clip after the beep did not play.`);
    const got = await run([clip], half.env);
    expect(got.code).toBe(2);
    expect(got.text).not.toContain("\nHEARD (by");
    // An answer to a question in those words is an answer.
    const answer = await listener(`CHECK: ${SENTENCE}\nHEARD: Did not hear a click at the join.`);
    expect((await run([clip, "-q", "Is there a click?"], answer.env)).code).toBe(0);
  });

  it("looks for a clip in the folder it is run in, or the one `pnpm hear` was typed in", async () => {
    const typedIn = await tempDir();
    const refusal = async (script: string) => (await run(["gone.wav"], { HEAR_FFMPEG: "ffmpeg", HEAR_AGY: "agy", INIT_CWD: typedIn, npm_lifecycle_event: script })).text;
    expect(await refusal("hear")).toContain(`there is no file at ${join(typedIn, "gone.wav")}`);
    // A shell some other script started: INIT_CWD is where that script was typed.
    expect(await refusal("dev")).toContain(`there is no file at ${resolve("gone.wav")}`);
  });

  it("says what is missing when ffmpeg or the listener is not installed", async () => {
    const nowhere = await tempDir();
    const none = await run(["clip.wav"], { PATH: nowhere });
    expect(none).toEqual({ code: 2, text: "DID NOT HEAR: ffmpeg is not installed or not on PATH (HEAR_FFMPEG can name it). Nothing was listened to." });
    const noListener = await run(["--check"], { PATH: nowhere, HEAR_FFMPEG: "ffmpeg" });
    expect(noListener.code).toBe(2);
    expect(noListener.text).toContain("DID NOT HEAR: `agy`, the Gemini command-line tool that listens, is not installed or not on PATH");
  });

  it("answers a wrong command with DID NOT HEAR, never silence", async () => {
    for (const argv of [[], ["--from"], ["clip.wav", "--to", "soon"], ["clip.wav", "--loud"], ["clip.wav", "--model", "neon; rm -rf ."]]) {
      const got = await run(argv, {});
      expect(got.code).toBe(2);
      expect(got.text).toMatch(/^DID NOT HEAR: .+ Nothing was listened to\./);
    }
    expect((await run(["--help"], {})).code).toBe(0);
  });

  it("matches a repeat by its words, in order", () => {
    const words = hear.pickWords(first);
    expect(words).toEqual(["purple", "lanterns", "visited", "the", "sleepy", "accountant"]);
    expect(hear.readReply("CHECK: purple lanterns visited a sleepy accountant\nHEARD: two words", words)).toEqual({ repeated: true, heard: "two words" });
    expect(hear.readReply("Goal: x\n\n**CHECK:** “Purple lanterns, visited the sleepy accountant!”", words)).toEqual({ repeated: true, heard: undefined });
    expect(hear.readReply("CHECK: lanterns purple visited the sleepy accountant", words).repeated).toBe(false);
    expect(hear.readReply("CHECK: purple lanterns visited the accountant", words).repeated).toBe(false);
    expect(hear.readReply("The sentence was purple lanterns visited the sleepy accountant", words).repeated).toBe(false);
    // Every sentence is one word from each group, so no two groups share a word.
    const all: string[] = hear.SLOTS.flat();
    expect(new Set(all).size).toBe(all.length);
    for (let i = 0; i < 50; i++) {
      const any: string[] = hear.pickWords();
      expect(hear.readReply(`CHECK: ${any.join(" ")}.`, any).repeated).toBe(true);
    }
  });

  it("starts a Windows launcher through cmd.exe and any other program directly", () => {
    expect(hear.spawnSpec("C:\\Program Files\\agy\\agy.cmd", ["-p=", "--model", "gemini-4-neon-medium"], "win32", { ComSpec: "C:\\Windows\\cmd.exe" })).toEqual({
      file: "C:\\Windows\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\agy\\agy.cmd" -p= --model gemini-4-neon-medium"'],
      verbatim: true,
    });
    expect(hear.spawnSpec("C:\\agy\\agy.exe", ["-p="], "win32")).toEqual({ file: "C:\\agy\\agy.exe", args: ["-p="], verbatim: false });
    expect(hear.spawnSpec("/usr/local/bin/agy.cmd", ["-p="], "linux")).toEqual({ file: "/usr/local/bin/agy.cmd", args: ["-p="], verbatim: false });
  });

  it("runs as a command", async () => {
    const command = (args: string[]) => new Promise<{ code: number; out: string }>(done =>
      execFile(process.execPath, [HEAR, ...args], { env: { ...process.env, PATH: "" } }, (error, out) => done({ code: typeof error?.code === "number" ? error.code : 0, out })));
    const help = await command(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("hear clip.wav");
    const bare = await command([]);
    expect(bare.code).toBe(2);
    expect(bare.out).toMatch(/^DID NOT HEAR: give a file to listen to, or --check/);
  });
});
