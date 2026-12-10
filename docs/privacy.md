# Scarlet privacy policy

Scarlet is a desktop video editor. Your projects, recordings, transcripts and edits stay on your computer. Scarlet has no account and no servers of its own that store your work.

## Google Drive

When you connect Google Drive, choose which files to share in Google's picker. Scarlet requests per-file permission (`drive.file`). Google allows editing, creating and deleting files within that permission. Scarlet only reads and downloads media. It leaves the originals untouched. Scarlet uses your account email and identifier to display the connected account and keep sharing preferences separate. It reads file names, types, sizes, identifiers, download permissions and checksums to display and search shared media, open links and verify downloads. The computer with your project talks directly to Google. It stores the sign-in keys encrypted under your user account and keeps unfinished download details locally so it can resume them.

Earlier versions asked to see and download all Drive files. Scarlet no longer uses those saved credentials. To withdraw a previous grant, [revoke access at Google](https://myaccount.google.com/permissions) before reconnecting. This can also disconnect YouTube.

If you turn on **Allow imports from linked computers**, your other computers on the same account can browse shared media names and sizes and request imports into projects on this computer. Google sign-in keys stay here. Imported files become project media, with the same access and processing as other footage you add.

**Disconnect** in **Settings → Connectors** removes the saved Drive sign-in on this computer and cancels unfinished imports. Files already added to projects stay in them. To remove the copies, remove the media or delete the project in Scarlet. You can also [remove Scarlet’s access at Google](https://myaccount.google.com/permissions). When Drive and YouTube share the same Google app, revoking access with Google for either service can require reconnecting both.

## YouTube

If you press **Connect YouTube**, Scarlet asks Google for permission to:

- **upload videos** to your channel (`youtube.upload`), and
- **read your channel's basic details** (`youtube.readonly`), so it can show which channel is connected.

Scarlet uses that access only when you ask it to publish a video, and it talks to YouTube directly from your computer. The sign-in keys Google returns are stored encrypted on your computer, readable only by your user account, and are never sent to Scarlet's makers or anyone else. Scarlet doesn't read, change or delete your existing videos, comments, subscribers or other channel data.

Press **Disconnect** in Settings to delete the stored keys and revoke Scarlet's access with Google. You can also remove access at any time at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

Scarlet's use of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements. By connecting YouTube you also agree to the [YouTube Terms of Service](https://www.youtube.com/t/terms), and Google's handling of your data is covered by the [Google Privacy Policy](https://policies.google.com/privacy).

## AI models

When you ask Scarlet to edit, it sends the parts of your project the request needs (such as transcript text and frames) to the AI model you chose, under that provider's own terms. Scarlet never sends your YouTube keys or channel data to an AI model.

## Usage reports

Scarlet sends anonymous usage reports (which features are used and where requests fail). They never include your media, words, file names or YouTube data. [What is sent and how to turn it off](telemetry.md).

## Contact

Questions: mberman84@gmail.com
