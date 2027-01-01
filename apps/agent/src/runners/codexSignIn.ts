/**
 * A run's own copy of the user's Codex sign-in, where Windows allows no symbolic link. Codex refuses to save a renewed
 * sign-in to a hard-linked `auth.json`, and only after it has spent the refresh token, so the run gets a copy and
 * whichever side renews it, the other is given it. `runner_codex/sign_in.rs` does the same in the desktop host.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, errMsg, jsonLine } from "./spawn.js";

type Value = Record<string, unknown>;
interface SignIn { text: string; value?: Value; tokens?: Value; mark: string }
/** What is kept beside a copy, so a later launch can give back what its run renewed: no tokens, only their mark. */
interface Note { from: string; given: string; owner?: number }
interface Copy { from: string; home: string; given: string }

/** How a run's Codex home is linked to the user's sign-in. Tests refuse links here as a standard Windows account does. */
export const codexLinks = {
  link: (from: string, to: string): Promise<void> => symlink(from, to, "file"),
  copyInstead: process.platform === "win32",
};

const NOTE = "scarlet-sign-in.json";
const EVERY_MS = 500;
const active = new Map<string, Copy>();

const authIn = (home: string) => join(home, "auth.json");
const text = (v: unknown) => (typeof v === "string" ? v : "");
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** The sign-in in `file`, or undefined where there is none. */
function read(file: string): SignIn | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return undefined;
    throw err;
  }
  const value = jsonLine(raw);
  const tokens = asRecord(value?.tokens);
  const managed = !!value && !!tokens && !!text(tokens.refresh_token) && (value.auth_mode == null
    ? ["OPENAI_API_KEY", "personal_access_token", "bedrock_api_key", "bedrock_access_keys"].every(k => value[k] == null)
    : value.auth_mode === "chatgpt");
  const id = managed ? JSON.stringify([tokens.refresh_token, tokens.access_token]) : `file:${raw}`;
  return { text: raw, value, tokens: managed ? tokens : undefined, mark: createHash("sha256").update(id).digest("hex") };
}

function userOf(tokens: Value): string {
  const claims = asRecord(jsonLine(Buffer.from(text(tokens.id_token).split(".")[1] ?? "", "base64url").toString())?.["https://api.openai.com/auth"]);
  return text(claims?.chatgpt_user_id) || text(claims?.user_id);
}

/** Whether `now` is `was` renewed, by what Codex itself holds a renewal to. */
function renews(now: SignIn, was: SignIn): boolean {
  const [a, b] = [now.tokens, was.tokens];
  if (!a || !b) return false;
  const [after, before] = [Date.parse(text(now.value?.last_refresh)), Date.parse(text(was.value?.last_refresh))];
  return !Number.isNaN(after) && !(after < before)
    && text(a.login_owner_id) === text(b.login_owner_id) && text(a.account_id) === text(b.account_id) && userOf(a) === userOf(b);
}

/** Replace `file` in one step. With `was`, only while it still holds that: false, with nothing saved, otherwise. */
function replace(file: string, content: string, was?: SignIn): boolean {
  const target = was ? realpathSync(file) : file;
  if (was && !(statSync(target).mode & 0o200)) throw new Error("the sign-in file is read-only");
  const next = join(dirname(target), `.auth-${randomUUID()}`);
  try {
    const fd = openSync(next, "wx", 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Node can't take Codex's own lock, so look once more as late as possible.
    if (was && read(target)?.text !== was.text) return false;
    renameSync(next, target);
    return true;
  } finally {
    rmSync(next, { force: true });
  }
}

function note({ from, home, given }: Copy, owned = true): void {
  replace(join(home, NOTE), JSON.stringify({ from, given, ...(owned && { owner: process.pid }) } satisfies Note));
}

function noteIn(home: string): Note | undefined {
  try {
    const n = jsonLine(readFileSync(join(home, NOTE), "utf8"));
    return n && isAbsolute(text(n.from)) ? { from: text(n.from), given: text(n.given), owner: Number(n.owner) || undefined } : undefined;
  } catch {
    return undefined;
  }
}

function discard(home: string): void {
  rmSync(authIn(home), { force: true });
  rmSync(join(home, NOTE), { force: true });
}

/**
 * Pass on what either side renewed since both had `given`. True when the user's file got it. Once the run is over
 * (`last`), only the user's side matters. Synchronous throughout, so no other run of this host comes in between.
 */
function share(copy: Copy, last = false): boolean {
  const [theirs, own] = [authIn(copy.from), authIn(copy.home)];
  const agree = (given: string) => {
    if (copy.given === given) return;
    copy.given = given;
    if (!last) note(copy);
  };
  const changed = () => { throw new Error("the sign-in changed while it was being passed on"); };
  const run = read(own);
  if (last && (!run || run.mark === copy.given)) return false;
  const user = read(theirs);
  if (!user) {
    // The user signed out. Nothing brings that back.
    if (!last) {
      rmSync(own, { force: true });
      agree("");
    }
    return false;
  }
  if (!user.value) {
    if (run?.tokens && run.mark !== copy.given) throw new Error("the user's sign-in can't be read");
    return false;
  }
  if (run && !run.value) return false;
  if (run?.mark === user.mark) {
    agree(user.mark);
    return false;
  }
  if (run && user.mark === copy.given && renews(run, user)) {
    // Only the tokens move: the other accounts Codex may keep in the user's file stay.
    const next = { ...user.value, tokens: run.tokens, last_refresh: run.value!.last_refresh };
    if (!replace(theirs, JSON.stringify(next) === JSON.stringify(run.value) ? run.text : JSON.stringify(next, null, 2), user)) changed();
    agree(run.mark);
    return true;
  }
  // The user's side changed, or changed as well: theirs stands, as it does for Codex. A copy Codex itself removed stays gone.
  if (last || (!run && copy.given !== "")) return false;
  if (!replace(own, user.text, run)) changed();
  agree(user.mark);
  return false;
}

function shareAll(first?: Copy, last = false): void {
  let gave = false;
  for (const copy of first ? [first] : [...active.values()]) {
    if (first) gave = share(copy, last);
    else try { gave = share(copy) || gave; } catch { /* Its own turn tries again. */ }
  }
  // Other runs hold a spent token until they have this one.
  if (gave) for (const copy of active.values()) if (copy !== first) try { share(copy); } catch { /* As above. */ }
}

function heldElsewhere(owner?: number): boolean {
  if (!owner || owner === process.pid) return false;
  try {
    process.kill(owner, 0);
    return true;
  } catch (err) {
    return codeOf(err) === "EPERM";
  }
}

/**
 * Clear what an earlier run left of a sign-in in its Codex home: a copy, once what it renewed is given back, or the
 * hard link older versions made, which keeps the user's own Codex from saving a renewal. A symbolic link stays.
 */
export function settleCodexSignIn(home: string, log: (msg: string) => void = () => undefined): void {
  if (active.has(home)) return;
  try {
    const left = lstatSync(authIn(home), { throwIfNoEntry: false });
    const kept = noteIn(home);
    if (left ? !left.isFile() : !kept) return;
    if (heldElsewhere(kept?.owner)) return;
    if (kept) shareAll({ from: kept.from, home, given: kept.given }, true);
    discard(home);
  } catch (err) {
    log(`could not settle a sign-in an earlier Codex run left: ${errMsg(err)}`);
  }
}

/** The same for every run's Codex home in `tasks`. */
export function settleCodexSignIns(tasks: string, log?: (msg: string) => void): void {
  let names: string[];
  try { names = readdirSync(tasks); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".codex") || name === ".codex") continue;
    const home = join(tasks, name);
    try {
      if (lstatSync(home).isDirectory()) settleCodexSignIn(home, log);
    } catch { /* Gone meanwhile. */ }
  }
}

/** Before a run's Codex home gets its sign-in anew: give back what an earlier attempt there renewed. Throws if it can't. */
export function releaseCodexSignIn(home: string): void {
  // An attempt this one replaces in the same home hands over what it has.
  const earlier = active.get(home);
  if (earlier) {
    shareAll(earlier, true);
    active.delete(home);
  } else {
    const kept = noteIn(home);
    if (kept && lstatSync(authIn(home), { throwIfNoEntry: false })?.isFile()) shareAll({ from: kept.from, home, given: kept.given }, true);
  }
  rmSync(join(home, NOTE), { force: true });
}

/**
 * Give the run's Codex home a copy of the sign-in in the user's, and keep the two in step until what this returns is
 * called. That passes on a last renewal and removes the copy.
 */
export function copyCodexSignIn(from: string, home: string, log: (msg: string) => void = () => undefined): () => Promise<void> {
  releaseCodexSignIn(home);
  shareAll();
  const user = read(authIn(from));
  if (!user) throw new Error("the user's sign-in is gone");
  const copy: Copy = { from, home, given: user.mark };
  // Codex locks its own copy with locks of its own.
  for (const name of ["auth.json", "auth.lock", "auth.json.lock"]) rmSync(join(home, name), { force: true });
  note(copy);
  replace(authIn(home), user.text);
  active.set(home, copy);
  const timer = setInterval(() => {
    if (active.get(home) !== copy) return clearInterval(timer);
    try { shareAll(copy); } catch { /* Tried again on the next turn. */ }
  }, EVERY_MS).unref();
  return async () => {
    clearInterval(timer);
    for (let attempt = 1; active.get(home) === copy; attempt++) {
      try {
        shareAll(copy, true);
        discard(home);
      } catch (err) {
        if (attempt < 5) {
          await delay(100 * attempt);
          continue;
        }
        // Left for the next run or launch to give back.
        log(`couldn't pass on a renewed sign-in: ${errMsg(err)}`);
        try { note(copy, false); } catch { /* The note there is still good. */ }
      }
      active.delete(home);
    }
  };
}
