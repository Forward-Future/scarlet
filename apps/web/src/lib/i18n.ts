/**
 * Interface language for the renderer.
 *
 * Static strings are wrapped as `__t("...")` at build time (see i18n-babel.cjs), so every literal in JSX text and in
 * the attributes we translate goes through here. Dynamic values (project names, chat, transcripts) are never wrapped:
 * they are the editor's own words and stay exactly as typed.
 *
 * There is no context or hook: a language change reloads the window, and every wrapped string is translated on the
 * next render. English is the source language, so an English window renders exactly the strings in the source.
 */
import { zhCN } from "./locales/zh-CN";

export type Locale = "en" | "zh-CN";

const STORAGE_KEY = "scarlet.locale";

export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  "zh-CN": "简体中文",
};

function stored(): Locale | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "en" || value === "zh-CN" ? value : null;
  } catch {
    return null;
  }
}

/** The language the computer asks for, when the editor hasn't chosen one. */
function systemLocale(): Locale {
  try {
    const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
    return languages.some((language) => language?.toLowerCase().startsWith("zh")) ? "zh-CN" : "en";
  } catch {
    return "en";
  }
}

let locale: Locale = stored() ?? systemLocale();

export function getLocale(): Locale {
  return locale;
}

/** Translate one source string. Unknown strings stay as they are, so a partly translated window is still readable. */
export function t(source: string): string {
  if (locale === "en") return source;
  return zhCN[source] ?? source;
}

/** Save the editor's choice and reload, so every wrapped string is rendered in the new language. */
export function setLocale(next: Locale): void {
  locale = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* a locked-down webview keeps the choice for this window only */
  }
  window.location.reload();
}

// The name the build-time transform calls. A global (rather than an import in every file) keeps the transform from
// rewriting module paths, and tests get it from domTestSetup.ts.
(globalThis as unknown as { __t: (source: string) => string }).__t = t;
