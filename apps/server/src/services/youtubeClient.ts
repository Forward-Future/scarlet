/**
 * Scarlet's own Google app for YouTube sign-in, built into packaged builds so that connecting a channel is one press
 * ("Connect YouTube") with nothing for the editor to set up.
 *
 * Google's OAuth token endpoint requires a Desktop app's client secret when exchanging or refreshing tokens, even with
 * PKCE. To keep the secret out of the public repository, `DEFAULT_YOUTUBE_CLIENT_SECRET` is empty in source and
 * `apps/server/scripts/build-sea.mjs` injects `SCARLET_YOUTUBE_CLIENT_SECRET` at build time when packaging the engine.
 *
 * When the built-in secret is absent (for example in a plain source build), `resolveClientConfig` skips the built-in
 * app so Scarlet asks for the editor's own Google app in Settings instead of failing after Google sign-in.
 * `SCARLET_YOUTUBE_CLIENT_ID` or the editor's own Google app saved in Settings still come first when set.
 */
declare const __SCARLET_BUILT_IN_YOUTUBE_CLIENT_SECRET__: string | undefined;

export const DEFAULT_YOUTUBE_CLIENT_ID = "875651898644-gg3gf3hpuou1chbt3l95eujchiul2h3j.apps.googleusercontent.com";
export const DEFAULT_YOUTUBE_CLIENT_SECRET =
  typeof __SCARLET_BUILT_IN_YOUTUBE_CLIENT_SECRET__ === "string"
    ? __SCARLET_BUILT_IN_YOUTUBE_CLIENT_SECRET__
    : "";
