/**
 * The build-time transform calls `__t("...")` for static interface strings. It is a global, set by lib/i18n.ts in the
 * app and by lib/domTestSetup.ts in tests, so the transform never has to add imports to a module.
 */
declare const __t: (source: string) => string;
