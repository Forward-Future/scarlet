/**
 * Scarlet's own Google app for YouTube sign-in, built into the packaged app so that connecting a channel is one press
 * ("Connect YouTube") with nothing for the editor to set up.
 *
 * A Desktop-app OAuth client ID is public by design: Google's installed-app flow has no confidential client, the value
 * ships inside every copy of the app, and the sign-in itself is protected by PKCE and the loopback redirect. The
 * "client secret" Google issues beside a Desktop client is not a secret in that sense either, and is optional.
 *
 * The maintainer supplies both values (Google Cloud Console → Credentials → OAuth client ID → Desktop app, with the
 * YouTube Data API v3 enabled). While the ID is empty this build has no app of its own: `SCARLET_YOUTUBE_CLIENT_ID`
 * or the editor's own Google app, saved in Settings, is used instead, and those two still come first when set.
 */
export const DEFAULT_YOUTUBE_CLIENT_ID = "875651898644-gg3gf3hpuou1chbt3l95eujchiul2h3j.apps.googleusercontent.com";
export const DEFAULT_YOUTUBE_CLIENT_SECRET = "";
