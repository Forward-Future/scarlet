import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { defaultExec } from "../detect.js";
import { asRecord, jsonLine } from "./spawn.js";

type Value = Record<string, unknown>;
/** A provider OpenCode is signed in to: what it saved, the exact text of that, and its row in version 2's database. */
interface SignIn { provider: string; value: Value; text: string; row?: string }
/** Where a data folder keeps them: version 1 in the file, version 2 in the database. */
interface Store { file: string; database: string }

async function textIn(file: string): Promise<string> {
  return readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return "";
  });
}

/** The sign-ins in the text of version 1's `auth.json`. It reads one it can't parse as signed out. */
function entriesOf(text: string): SignIn[] {
  return Object.entries(jsonLine(text) ?? {}).flatMap(([provider, entry]) => {
    const value = asRecord(entry);
    return value ? [{ provider, value, text: JSON.stringify(value) }] : [];
  });
}

export async function inDatabase<T>(file: string, use: (db: DatabaseSync) => T, readOnly = false): Promise<T | undefined> {
  // Opening one that isn't there would make it.
  if (!existsSync(file)) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    return use(db);
  } finally {
    db.close();
  }
}

/**
 * The account version 2 uses for each provider: the last in its own order. Undefined before its first start, with no
 * database or only the one version 1 makes, which has no `kv` and no sign-ins.
 */
async function rowsIn(file: string): Promise<SignIn[] | undefined> {
  const rows = await inDatabase(file, db => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kv'").get()
    && db.prepare(`SELECT id AS row, integration_id AS provider, value AS text FROM credential
      WHERE integration_id IS NOT NULL ORDER BY active, time_created, id`).all() as Array<{ row: string; provider: string; text: string }>, true);
  return rows && [...new Map(rows.map(row => [row.provider, row] as const)).values()].flatMap(row => {
    const value = jsonLine(row.text);
    // Any other kind is another program's sign-in, which is in the user's home and not in this one.
    return value?.type === "key" || value?.type === "oauth" ? [{ ...row, value }] : [];
  });
}

/** A row as version 1 would have saved it: the only form version 2 takes in, once, as it makes a database. */
function asEntry({ provider, value: { type, key, refresh, access, expires, metadata, configuration } }: SignIn): Value {
  const more = { ...asRecord(metadata), ...asRecord(configuration) };
  if (type === "oauth") return { type, refresh, access, expires, accountId: more.accountID, enterpriseUrl: more.enterpriseUrl };
  // An organization's address, where OpenCode also gets its models.
  if (/^https?:/.test(provider)) return { type: "wellknown", key: "", token: key };
  return { type: "api", key, metadata: Object.fromEntries(Object.entries(more).filter(([, v]) => typeof v === "string")) };
}

/** Tells whether a sign-in is still the one an attempt was given, without keeping its tokens. */
const mark = ({ value }: SignIn) => createHash("sha256").update(JSON.stringify([value.refresh])).digest("hex");
const renewed = (value: Value, { refresh, access, expires }: Value): Value => ({ ...value, refresh, access, expires });
/** When a sign-in has to be renewed. OpenCode saves 0 where nobody said. */
const ends = ({ value }: SignIn) => Number(value.expires) || Infinity;
/** Whether `now` was renewed from `was`, and not the other way round: it has other tokens, which don't end sooner. */
const isRenewed = (now: SignIn, was: SignIn) => !!now.value.refresh && ends(now) >= ends(was)
  && (now.value.refresh !== was.value.refresh || now.value.access !== was.value.access);

/**
 * What the user has by now, as a row of version 2's in the place of `was`. Undefined for an account in `auth.json` that
 * was a key before: version 2 has to know how it was signed in to, and the file doesn't say.
 */
function asRow({ row, value }: SignIn, was: Value): Value | undefined {
  if (row) return value;
  if (value.type !== "oauth") return { type: "key", key: value.token ?? value.key, metadata: value.metadata };
  return was.type === "oauth" ? { ...renewed(was, value), metadata: { accountID: value.accountId, enterpriseUrl: value.enterpriseUrl } } : undefined;
}

/** Save `value` in the place of `was` in one step. False, with nothing saved, once that has changed or gone. */
async function replace({ file, database }: Store, was: SignIn, value: Value): Promise<boolean> {
  if (was.row) {
    return !!await inDatabase(database, db => db.prepare("UPDATE credential SET value = ?, time_updated = ? WHERE id = ? AND value = ?")
      .run(JSON.stringify(value), Date.now(), was.row!, was.text).changes);
  }
  const target = await realpath(file);
  const all = jsonLine(await readFile(target, "utf8"));
  if (!all || JSON.stringify(all[was.provider]) !== was.text) return false;
  const next = `${target}.${randomUUID()}`;
  try {
    await writeFile(next, JSON.stringify({ ...all, [was.provider]: value }, null, 2), { flag: "wx", mode: 0o600 });
    await rename(next, target);
  } finally {
    await rm(next, { force: true });
  }
  return true;
}

/** The database goes first: SQLite drops what is left beside one that is gone. */
async function removeDatabase(file: string): Promise<void> {
  for (const end of ["", "-wal", "-shm"]) await rm(file + end, { recursive: true, force: true, maxRetries: 5 });
}

/**
 * Give OpenCode's private data folder `to` the sign-ins in the user's own, `from`. Renewing one uses it up for everyone
 * else who has it, so call what this returns while OpenCode runs, and once it has ended: whichever side renewed one, it
 * gives to the other.
 */
export async function shareSignIns(bin: string, base: NodeJS.ProcessEnv, from: string, to: string, resumes: boolean): Promise<() => Promise<void>> {
  const theirs: Store = { file: join(from, "auth.json"), database: resolve(from, base.OPENCODE_DB || "opencode.db") };
  const own: Store = { file: join(to, "auth.json"), database: join(to, "opencode.db") };
  const marks = join(to, "given.json");
  // Version 1 reads the variable instead of its file for as long as that is set, and saves what came from there. Version 2
  // doesn't read it, so it gets those in the file too. There is nowhere to give one of them back.
  const set = entriesOf(base.OPENCODE_AUTH_CONTENT ?? "");
  const entries = async (file: string) => base.OPENCODE_AUTH_CONTENT ? [] : entriesOf(await textIn(file));

  const saved = await entries(theirs.file);
  const rows = (await rowsIn(theirs.database).catch(() => undefined))?.filter(({ provider }) => !set.some(signIn => signIn.provider === provider));
  let given = rows ?? saved;
  if (rows && saved.length) {
    // An upgrade leaves both, and the user can have gone back to version 1.
    const { stdout } = await defaultExec(bin, ["--version"], { env: base });
    if (/^\D*1\./.test(stdout)) given = saved;
  }

  /** Pass on what either side has renewed since both had `signIns`. */
  const share = async (signIns: SignIn[]) => {
    const accounts = signIns.filter(({ value }) => value.type === "oauth");
    if (!accounts.length) return;
    const run = await rowsIn(own.database) ?? await entries(own.file);
    // One is renewed as it ends. The user's database stays closed until then: opening it can hold up an OpenCode that starts.
    const soon = accounts.some(was => ends(was) < Date.now() + 10 * 60_000);
    const user = !soon ? [] : given === saved ? await entries(theirs.file) : await rowsIn(theirs.database).catch(() => undefined) ?? [];
    for (const was of accounts) {
      const its = run.find(({ provider }) => provider === was.provider);
      const now = user.find(({ provider, row }) => provider === was.provider && row === was.row);
      if (its && isRenewed(its, was)) {
        const value = renewed(was.value, its.value);
        // The user's stays as it is where they have renewed it as well, or signed out.
        await replace(theirs, was, value);
        Object.assign(was, { value, text: JSON.stringify(value) });
      } else if (its && now && isRenewed(now, was)) {
        const value = its.row ? asRow(now, its.value) : now.value;
        if (value && await replace(own, its, value)) Object.assign(was, now);
      }
    }
  };
  // An attempt cut short may have renewed one and not given it back.
  if (given !== saved) {
    const before = jsonLine(await textIn(marks)) ?? {};
    await share(given.filter(signIn => before[signIn.provider] === mark(signIn))).catch(() => {});
  }
  const all = [...given, ...set];

  await mkdir(to, { recursive: true });
  // Version 2 takes sign-ins in only as it makes its database, so a new session gets a new one. Windows can't remove one
  // that is still open: like a resumed session's, its sign-ins are brought up to date.
  if (!resumes) await removeDatabase(own.database).catch(() => {});
  const earlier = await rowsIn(own.database).catch(() => undefined);
  if (earlier?.length) await inDatabase(own.database, db => {
    for (const { provider, value, row } of earlier) {
      const now = all.find(signIn => signIn.provider === provider);
      const next = now && asRow(now, value);
      if (next) db.prepare("UPDATE credential SET value = ? WHERE id = ?").run(JSON.stringify(next), row!);
      else db.prepare("DELETE FROM credential WHERE id = ?").run(row!);
    }
  });
  await rm(own.file, { force: true });
  if (given !== saved || set.length) {
    await writeFile(marks, JSON.stringify(Object.fromEntries(given.map(signIn => [signIn.provider, mark(signIn)]))), { mode: 0o600 });
    await writeFile(own.file, JSON.stringify(Object.fromEntries(all.map(signIn => [signIn.provider, signIn.row ? asEntry(signIn) : signIn.value]))), { mode: 0o600 });
  } else if (saved.length) {
    // Through a link, version 1 renews the user's own. Windows can refuse a symbolic one, and a hard one stays on one drive.
    await symlink(theirs.file, own.file, "file").catch(() => link(theirs.file, own.file)).catch(() => copyFile(theirs.file, own.file));
  }

  // One at a time, since each goes by what the one before it left.
  let sharing = Promise.resolve();
  return () => {
    const next = sharing.then(() => share(given));
    sharing = next.catch(() => {});
    return next;
  };
}
