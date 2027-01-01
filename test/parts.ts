/**
 * Spreads a long test file over several workers in a full run. Each part file calls `startPart`, imports the long
 * file, then calls `runPart`, which registers that part's contiguous share of its tests in the file's order. The long
 * file wraps its `it` in `partedIt`. Run on its own, it registers every test as it goes.
 *
 * Files with nested `describe` blocks and suite-scoped hooks call `startInterleavedPart` instead (with no `runPart`),
 * so each test registers immediately inside its enclosing `describe` (selected tests run; unselected ones are marked
 * skipped so Vitest preserves hooks without reporting empty suites).
 *
 * The long file stays the one place its tests are written, and the package's Vitest config runs it whole only when
 * it is named on the command line.
 */
type Register = () => void;
type Part = { index: number; count: number; tests: Register[]; inline?: boolean; seen: number };
const current = () => (globalThis as { __testPart?: Part }).__testPart;

function add(register: Register, skipRegister: Register) {
  const part = current();
  if (!part) register();
  else if (part.inline) {
    if (part.seen++ % part.count === part.index) register();
    else skipRegister();
  } else part.tests.push(register);
}

type Fn = (...args: unknown[]) => unknown;
type TestApi = Fn & Record<string, unknown>;

/** Modifiers that take an argument first and return the registering function: `it.each(table)(name, fn)`. */
const CURRIED = new Set(["each", "for"]);
/** Those that return another `it`: `it.skipIf(windows)(name, fn)`, `it.skipIf(windows).each(table)(name, fn)`. */
const CHAINED = new Set(["skipIf", "runIf"]);

function wrap(run: TestApi, skipApi: TestApi): TestApi {
  const call = (...args: unknown[]) => add(() => run(...args), () => skipApi(...args));
  return new Proxy(call, {
    get: (_, key: string) => CHAINED.has(key)
      ? (...first: unknown[]) => wrap((run[key] as Fn)(...first) as TestApi, skipApi)
      : CURRIED.has(key)
        ? (...first: unknown[]) => (...args: unknown[]) => add(
          () => ((run[key] as Fn)(...first) as Fn)(...args),
          () => ((skipApi[key] as Fn)(...first) as Fn)(...args),
        )
        : (...args: unknown[]) => add(() => (run[key] as Fn)(...args), () => skipApi(...args)),
  }) as TestApi;
}

/**
 * The long file's `it`: the caller's own, so this module needs no Vitest of its own. Every form waits for its part:
 * `it(...)`, `it.skip(...)` and the like, and `it.each(...)(...)`, `it.skipIf(...)(...)` and the like.
 */
export function partedIt<T extends object>(it: T): T {
  const run = it as unknown as TestApi;
  return wrap(run, run.skip as TestApi) as unknown as T;
}

/** In a part file, before importing the long file. */
export function startPart(index: number, count: number) {
  (globalThis as { __testPart?: Part }).__testPart = { index, count, tests: [], seen: 0 };
}

/** In a part file for a suite with nested `describe` hooks, before importing the long file (no `runPart` needed). */
export function startInterleavedPart(index: number, count: number) {
  (globalThis as { __testPart?: Part }).__testPart = { index, count, tests: [], inline: true, seen: 0 };
}

/** In a part file, after importing the long file. */
export function runPart() {
  const { index, count, tests } = current()!;
  const size = Math.ceil(tests.length / count);
  for (const register of tests.slice(index * size, (index + 1) * size)) register();
}
