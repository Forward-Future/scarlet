# Scarlet privacy policy

Scarlet is a desktop video editor. Scarlet stores your projects, recordings, transcripts and edits on your computer. You can choose to share files with linked computers or use services that process parts of your project. Scarlet has no account and no servers of its own that store your work.

## Google Drive

When you connect Google Drive, choose which files to share in Google's picker. Scarlet requests per-file permission (`drive.file`). Google allows editing, creating and deleting files within that permission. Scarlet only reads and downloads media. It leaves the originals untouched. Scarlet uses your account email and identifier to display the connected account and keep sharing preferences separate. It reads file names, types, sizes, identifiers, download permissions and checksums to display and search shared media, open links and verify downloads. The computer with your project talks directly to Google. It stores the sign-in keys encrypted under your user account and keeps unfinished download details locally so it can resume them.

Earlier versions asked to see and download all Drive files. Scarlet no longer uses those saved credentials. To withdraw a previous grant, [revoke access at Google](https://myaccount.google.com/permissions) before reconnecting. This can also disconnect YouTube.

If you turn on **Allow imports from linked computers**, your other computers on the same account can browse shared media names and sizes and request imports into projects on this computer. Google sign-in keys stay here. Imported files become project media, with the same access and processing as other footage you add.

**Disconnect** in **Settings → Connectors** removes the saved Drive sign-in on this computer and cancels unfinished imports. Files already added to projects stay in them. To remove the copies, remove the media or delete the project in Scarlet. You can also [remove Scarlet’s access at Google](https://myaccount.google.com/permissions). When Drive and YouTube share the same Google app, revoking access with Google for either service can require reconnecting both.

## Google Photos

In **Settings → Connectors**, Google Photos requests only the [Photos Picker permission](https://developers.google.com/photos/picker/guides/authorization) (`photospicker.mediaitems.readonly`). The sign-in is separate from Drive and YouTube. Scarlet stores its credentials encrypted on this computer. It can read only the photos and videos you choose in Google’s picker. It cannot browse your albums or change your originals.

Scarlet reads the selected items’ names, IDs, creation dates, types, dimensions and processing status to show the selection. The download links stay in memory on this computer. Scarlet downloads only the files you confirm and saves each imported item’s ID and creation time with the project to recognize duplicates. Google supplies transcoded videos. A standalone tool can request a picker link and wait for the resulting media IDs. It cannot inspect or approve your selection.

Disconnecting cancels unfinished downloads and forgets the local sign-in. Previously imported media stays in the project.

## YouTube

If you press **Connect YouTube**, Scarlet asks Google for permission to:

- **upload videos** to your channel (`youtube.upload`), and
- **read your channel's basic details** (`youtube.readonly`), so it can show which channel is connected.

Scarlet talks directly to Google to show the connected channel and upload videos you ask it to publish. Scarlet encrypts newly saved YouTube sign-in keys on your computer and restricts the files to your user account. Older sign-ins may remain unencrypted until Scarlet next saves them. Scarlet never sends the keys to its makers. Scarlet doesn't read, change or delete your existing videos, comments, subscribers or other channel data.

Press **Disconnect** in Settings to remove your YouTube sign-in from this computer. Scarlet also asks Google to revoke access. If the local removal fails, Scarlet tells you so you can try again. You can sign out locally while offline. If Google doesn't confirm revocation, check Scarlet's access in [your Google Account](https://myaccount.google.com/permissions). If Drive and YouTube use the same Google app, revoking access can require reconnecting both.

Scarlet's use of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements. By connecting YouTube you also agree to the [YouTube Terms of Service](https://www.youtube.com/t/terms), and Google's handling of your data is covered by the [Google Privacy Policy](https://policies.google.com/privacy).

## AI models

When you ask Scarlet to edit, it can send project information such as transcript text and video frames to the AI model you chose, under that provider's own terms. For a general edit request, Scarlet may include up to six sample frames from the visible footage and their color readings in the first message. This can happen even if your message only mentions sound. Selecting only audio in the request's scope excludes these automatic pictures.

Scarlet never sends your YouTube keys or channel data to an AI model.

If you select OpenAI or ElevenLabs for speech transcription, Scarlet sends audio from the recordings you transcribe to the service you chose. If you enable ElevenLabs live dictation, Scarlet sends microphone audio to ElevenLabs as you speak during dictation. You can review the words before sending a message. Local transcription processes audio on your computer. These choices are separate from usage reporting.

## Usage reports

Scarlet releases send usage reports to PostHog in the US by default. A random installation ID links events from the same installation. For YouTube uploads, reports include whether the upload succeeded, failed or was cancelled, the selected visibility (public, unlisted or private), whether Scarlet reused a rendered video and a failure category when applicable. Usage reports exclude media, transcripts, prompts, file names, video titles, descriptions, video IDs and channel details.

Turn off **Send usage reports** in **Settings → About** to stop reporting. If you turn it back on, Scarlet uses a new ID. [See the full list of events](telemetry.md).

Problem reports are separate. Scarlet sends one only when you ask. You can leave out diagnostic logs and the installation ID by unchecking **Include diagnostic logs**. The team automatically creates a public GitHub issue with a rewritten summary of the problem, the app version and operating system. Your original message, attachments, follow-up notes, report reference and diagnostic logs stay private. [See what a problem report contains](telemetry.md#problem-reports).

## Contact

Questions: mberman84@gmail.com
