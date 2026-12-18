/** What YouTube means by an error reply, in words for the editor. */

interface ParsedGoogleError {
  reason?: string;
  message?: string;
}

export async function parseGoogleError(res: Response): Promise<ParsedGoogleError> {
  try {
    const json = (await res.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string; message?: string }> };
    };
    const first = json?.error?.errors?.[0];
    return {
      reason: first?.reason,
      message: first?.message ?? json?.error?.message,
    };
  } catch {
    return {};
  }
}

/** YouTube is failing or too busy for now: the same request can go through a moment later. */
export function isTemporaryStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

export function mapYouTubeApiError(status: number, parsed: ParsedGoogleError): { code: string; message: string } {
  const reason = (parsed.reason ?? "").toLowerCase();
  const msg = (parsed.message ?? "").toLowerCase();

  if (status === 401 || reason === "autherror" || reason === "unauthorized" || reason === "invalidcredentials") {
    return {
      code: "youtube_reconnect_required",
      message: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.",
    };
  }
  if (
    reason === "quotaexceeded"
    || reason === "dailylimitexceeded"
    || reason === "uploadlimitexceeded"
    || msg.includes("quota")
    || msg.includes("upload limit")
  ) {
    return {
      code: "youtube_quota_exceeded",
      message: "YouTube’s daily upload limit was reached. Try again tomorrow or upload directly in YouTube Studio.",
    };
  }
  if (reason === "youtubesignuprequired" || reason === "channelnotfound" || msg.includes("youtube account")) {
    return {
      code: "youtube_no_channel",
      message: "This Google account doesn’t have a YouTube channel yet. Create a channel on YouTube, then try again.",
    };
  }
  if (reason === "accessnotconfigured") {
    return {
      code: "youtube_api_disabled",
      message: "The YouTube Data API isn’t turned on for this Google app. Turn it on in Google Cloud, then try again.",
    };
  }
  if (status === 403) {
    return {
      code: "youtube_forbidden",
      message: "YouTube didn’t allow this upload. Check your channel permissions or reconnect in Settings.",
    };
  }
  const refused = ["title", "description"].find(field => msg.includes(field) || reason.includes(field));
  if (status === 400 && refused) {
    return {
      code: "youtube_invalid_metadata",
      message: `YouTube rejected the video ${refused}. Check for unsupported characters or length limits and try again.`,
    };
  }
  if (status === 413) {
    return {
      code: "youtube_file_too_large",
      message: "This video exceeds YouTube’s upload size limit for this account.",
    };
  }
  if (isTemporaryStatus(status)) {
    return {
      code: "youtube_server_error",
      message: "YouTube had a temporary error while receiving the video. Try again in a moment.",
    };
  }
  return {
    code: "youtube_upload_failed",
    message: "YouTube couldn’t complete the upload. Try again.",
  };
}
