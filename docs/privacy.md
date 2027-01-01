# Scarlet privacy policy

Scarlet is a desktop video editor. Scarlet stores your projects, recordings, transcripts and edits on your computer. You can choose to share files with linked computers or use services that process parts of your project. Scarlet has no account and no servers of its own that store your work.

## Google Drive

When you connect Google Drive, choose which files to share in Google's picker. Scarlet requests per-file permission (`drive.file`). Google allows editing, creating and deleting files within that permission. Scarlet only reads and downloads media. It leaves the originals untouched. Scarlet uses your account email and identifier to display the connected account and keep sharing preferences separate. It reads file names, types, sizes, identifiers, download permissions and checksums to display and search shared media, open links and verify downloads. The computer with your project talks directly to Google. It stores the sign-in keys encrypted under your user account and keeps unfinished download details locally so it can resume them.

Earlier versions asked to see and download all Drive files. Scarlet no longer uses those saved credentials. To withdraw a previous grant, [revoke access at Google](https://myaccount.google.com/permissions) before reconnecting. This can also disconnect YouTube.

If you turn on **Allow imports from linked computers**, your other computers on the same account can browse shared media names and sizes and request imports into projects on this computer. Google sign-in keys stay here. Imported files become project media, with the same access and processing as other footage you add.

**Disconnect** in **Settings → Connectors** removes the saved Drive sign-in on this computer and cancels unfinished imports. Files already added to projects stay in them. To remove the copies, remove the media or delete the project in Scarlet. You can also [remove Scarlet’s access at Google](https://myaccount.google.com/permissions). When Drive and YouTube share the same Google app, revoking access with Google for either service can require reconnecting both.

## Google Photos

If you press **Connect Google Photos** in **Settings → Connectors** or in Media, Scarlet asks Google only for the [Photos Picker permission](https://developers.google.com/photos/overview/authorization#picker-api-scopes) (`photospicker.mediaitems.readonly`). This lets you bring photos and videos you choose into a project to edit them. Scarlet can read only the items you pick in Google’s picker. It can’t browse your library or albums, or change or delete your originals. The sign-in is separate from Drive and YouTube. Scarlet stores its sign-in keys encrypted on this computer under your user account and never sends them to its makers or to an AI model.

Your computer talks directly to Google. Scarlet reads the selected items’ names, IDs, creation dates, file types, dimensions and processing status to show you the selection. Google’s download links stay in memory on this computer. Scarlet downloads only the files you confirm and keeps the copies, with each item’s Google Photos ID and creation date, in the project on this computer. It uses the ID to recognize files you already imported. Google supplies transcoded videos and leaves location details out of photos.

Imported files become project media, with the same access and processing as other footage you add. When Scarlet works on an edit, including one that was waiting for footage, it can send parts of these files and details about them to the AI models you chose. That can include file names, transcripts, frames, audio and video clips, and images used as references. If you use cloud transcription, audio from imported videos goes to that service. Each provider handles what it receives under its own terms. See [AI models](#ai-models). An external tool you connect to Scarlet can ask for a picker link and wait for the IDs of the imported files. It can’t see or approve your selection, but it can read imported files like other project media. If you open, copy or move the project with a linked computer, the imported files can go to that computer. Scarlet’s makers don’t receive these files or use them for advertising or to train AI models.

**Disconnect** in **Settings → Connectors** removes the saved Google Photos sign-in on this computer and cancels unfinished imports. Files already added to projects stay in them. Removing a file in Media hides it and keeps the copy on disk. To delete the copies, delete the project and empty Trash. You can also [remove Scarlet’s access at Google](https://myaccount.google.com/permissions). When Google Photos shares the same Google app with Drive or YouTube, revoking access with Google for one service can require reconnecting the others.

Scarlet’s use and transfer of information received from Google Photos APIs will adhere to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the [Limited Use requirements](https://developers.google.com/terms/api-services-user-data-policy#additional_requirements_for_specific_api_scopes).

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
