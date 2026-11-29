import { useRef } from "react";
import type { ChatActions, OpenPass } from "./types";

type Fn = (...args: unknown[]) => unknown;
type Members = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Members =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

/** Two values the same for a draw: the same value, two functions (reached through the latest), or plain objects whose members are. */
function sameShallow(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "function" && typeof b === "function") return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => key in b && (Object.is(a[key], b[key]) || (typeof a[key] === "function" && typeof b[key] === "function")));
}

/** Whether two open passes draw the same: their figures and calls the same, whatever their closures. */
export function samePass(a: OpenPass, b: OpenPass): boolean {
  const x = a as unknown as Members, y = b as unknown as Members;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  return keys.every(key => {
    if (!(key in y)) return false;
    const p = x[key], q = y[key];
    if (Object.is(p, q) || (typeof p === "function" && typeof q === "function")) return true;
    if (Array.isArray(p) && Array.isArray(q)) return p.length === q.length && p.every((item, i) => sameShallow(item, q[i]));
    if (p instanceof Map && q instanceof Map) return p.size === q.size && [...p].every(([k, v]) => q.has(k) && sameShallow(v, q.get(k)));
    return sameShallow(p, q);
  });
}

/** `value` with each function member replaced by one that calls that member of the latest value (`latest`). */
function reachingLatest<T extends object>(value: T, latest: { current: T | undefined }, wrappers: Map<string, Fn>, seen: Map<string, Fn>): T {
  const out = { ...value } as Members;
  for (const [key, member] of Object.entries(value)) {
    if (typeof member !== "function") continue;
    let wrapper = wrappers.get(key);
    if (!wrapper) {
      wrapper = (...args: unknown[]) => {
        const now = (latest.current as Members | undefined)?.[key];
        return (typeof now === "function" ? now as Fn : seen.get(key)!)(...args);
      };
      wrappers.set(key, wrapper);
    }
    out[key] = wrapper;
  }
  return out as T;
}

function rememberFunctions(value: object | undefined, seen: Map<string, Fn>) {
  if (value) for (const [key, member] of Object.entries(value)) if (typeof member === "function") seen.set(key, member as Fn);
}

function sameMembers(a: ChatActions, b: ChatActions): boolean {
  const x = a as unknown as Members, y = b as unknown as Members;
  const keys = Object.keys(x).filter(key => key !== "pass");
  if (keys.length !== Object.keys(y).filter(key => key !== "pass").length) return false;
  return keys.every(key => key in y && (Object.is(x[key], y[key]) || (typeof x[key] === "function" && typeof y[key] === "function")));
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, i) => Object.is(item, b[i]));

/**
 * The chat's actions as one object that stays the same from draw to draw while nothing the chat draws from it changes,
 * so a request's turn isn't drawn again for a redraw of the workspace that has nothing to do with it.
 *
 * Every function member (and every function of `pass`) is reached through the latest draw's, so a press always acts on
 * what is there now. The object changes when a value member changes (what's showing, what's being listened to, the
 * request Scarlet takes up next…), when `pass` draws differently, or when `drawnFrom` changes: what the members a turn
 * calls while it draws (`waitsOn`, `cutName`) answer from.
 */
export function useStableChatActions(latest: ChatActions, drawnFrom: readonly unknown[]): ChatActions {
  const latestRef = useRef<ChatActions | undefined>(latest);
  latestRef.current = latest;
  const passRef = useRef<OpenPass | undefined>(latest.pass);
  passRef.current = latest.pass;
  const [wrappers] = useRefOnce(() => new Map<string, Fn>());
  const [seen] = useRefOnce(() => new Map<string, Fn>());
  const [passWrappers] = useRefOnce(() => new Map<string, Fn>());
  const [passSeen] = useRefOnce(() => new Map<string, Fn>());
  rememberFunctions(latest, seen);
  rememberFunctions(latest.pass, passSeen);
  const held = useRef<{ value: ChatActions; source: ChatActions; drawnFrom: readonly unknown[] }>(undefined);
  const before = held.current;
  const pass = !latest.pass ? undefined
    : before?.value.pass && before.source.pass && samePass(before.source.pass, latest.pass) ? before.value.pass
    : reachingLatest(latest.pass, passRef, passWrappers, passSeen);
  if (before && pass === before.value.pass && sameMembers(before.source, latest) && sameList(before.drawnFrom, drawnFrom)) {
    held.current = { ...before, source: latest };
    return before.value;
  }
  const value = reachingLatest(latest, latestRef, wrappers, seen);
  if ("pass" in latest) value.pass = pass;
  held.current = { value, source: latest, drawnFrom };
  return value;
}

function useRefOnce<T>(make: () => T): [T] {
  const ref = useRef<T | undefined>(undefined);
  if (ref.current === undefined) ref.current = make();
  return [ref.current];
}
