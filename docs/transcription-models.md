# Transcription models

Choose your **Preferred model** under **Settings → Media → Speech transcription**. The selection applies to new transcriptions, including imports, dialogue analysis and voice notes. Opening an existing project keeps its saved transcript.

In **Media**, hover over the circular arrow beside **Transcribed**, or focus it with Tab, to see when that recording’s last successful transcription finished and which model produced it. Click the arrow to re-transcribe the original recording with your current settings.

**Whisper large-v3-turbo** is the default local choice and comes bundled with Scarlet (weights download on first use). You can also switch to **CrisperWhisper 2.0 large**, a custom local model, or OpenAI Whisper (cloud).

**CrisperWhisper 2.0 large** is an optional local choice whose verbatim mode keeps fillers, false starts and repeated takes. Its installer supports Apple silicon on macOS 14 or later, 64-bit Windows and Ubuntu 24.04 x86-64. On Ubuntu install `python3.12-venv` for the optional Python runtime. Install 64-bit Python 3.12 and obtain a copy of the checkpoint you have permission to use. Select **CrisperWhisper 2.0** in General, then in the CrisperWhisper setup section choose **Install from folder…** and select the folder containing the checkpoint. Scarlet verifies the model files and installs the Python runtime dependencies. Command-line setup is also available. CrisperWhisper’s published terms allow noncommercial research. Commercial use of its weights or generated transcripts requires a separate license from nyra health. [Setup instructions](../integrations/transcription/crisperwhisper/README.md) · [Model license](https://huggingface.co/nyralabs/CrisperWhisper2.0_large/blob/main/LICENSE.md)

## ElevenLabs cloud transcription

Open **Settings → Connectors → ElevenLabs** and choose **Sign in with ElevenLabs**. In your browser, choose the workspace that will pay for transcription. When ElevenLabs supplies a workspace ID, Scarlet shows its last six characters beside the billing notice. **Switch workspace** authorizes a different workspace. **Disconnect** removes the saved connection from this computer.

To start using the connection, choose **ElevenLabs** under **Settings → Media → Speech transcription**. This section has the recording options and a link back to the connection. The installed app includes the sign-in helper and recording choices. If authorization expires, use **Sign in again**, then retry the recording.

**Label speakers** starts on for full recordings. Enable **Infer speaker names** to use names spoken in the recording. Unnamed speakers get numbered labels. For a recording with several languages, choose **Other languages in this recording** when available and search by language name.

If an upload is interrupted before Scarlet can confirm the result, check your ElevenLabs usage before you retry. Scarlet won’t automatically repeat an upload that may have been billed. After switching workspaces, retry a waiting recording only if you want to send it to the new workspace.

Turn on **Live dictation** to see your words in chat while speaking to Scarlet. Stop to review the final draft, or press Esc to discard it. If the live preview drops, keep speaking. Scarlet can transcribe the recording when you stop.

For source builds, the engine accepts an optional `ELEVENLABS_API_KEY`. Deployments can supply their own recording list in `ELEVENLABS_TRANSCRIPTION_MODELS` and override the default with `ELEVENLABS_TRANSCRIPTION_MODEL`. Use `ELEVENLABS_TRANSCRIPTION_FAMILY` for the picker label and `ELEVENLABS_LIVE_DICTATION_MODEL` for dictation.

The package build reads the recording contract and transcription guide from pinned ElevenLabs sources and uses the realtime choices in its locked SDK. The build checks downloaded files against their SHA-256 hashes and can reuse verified files offline. Installed copies already contain the results.

## Use your own local model

Select **Custom local model** in General, then open its configuration. For a whisper.cpp GGML model, select the model file and use Scarlet’s bundled executable. For another runtime, select a local adapter executable. Supply a model file if the adapter expects one. An adapter that locates its own weights can use the executable field alone. On Windows, choose a native executable such as an .exe. Choose an executable you trust with the audio you transcribe. Scarlet launches it directly on your computer.

For example, to use an unquantized Whisper large-v3 GGML checkpoint, point the model field at your local `ggml-large-v3.bin`. A NeMo or Transformers checkpoint needs an executable that loads it and returns timed words in the format below. The CrisperWhisper adapter in this repository is a working example. [Adapter source](../integrations/transcription/crisperwhisper/crisper_cli.py)

### Adapter interface

Scarlet decodes each input to mono, 16 kHz PCM WAV. It starts the executable with individual arguments. Paths may contain spaces. A typical invocation is shown below.

```text
my-adapter -m MODEL_FILE -f INPUT.wav -ojf -of OUTPUT_PREFIX -np -l auto -t 8 -mc 0 -pp
```

- Read the WAV from `-f`. When the editor selects a checkpoint or configuration file, Scarlet passes it in `-m`. An explicitly selected custom adapter with an empty model field receives no `-m` argument. A runtime that owns several files can use the selected model file to locate its siblings.
- Honor the language in `-l` or detect it when the value is `auto`. The thread count in `-t` depends on the machine.
- Full transcriptions include `-mc 0`. A dialogue re-read can instead include `--prompt TEXT`. Produce the words actually spoken in the supplied clip.
- Write UTF-8 JSON to `OUTPUT_PREFIX.json` and exit successfully only after the file is complete. With `-pp`, you can report `progress = 40%` on stderr. Exit with a nonzero status on failure and stop inference if Scarlet cancels the process.
- Set the optional `result.model` string to the display name of the model that produced the words. This lets Media identify the model even when the adapter manages its own weights.
- Return segment and word offsets in **milliseconds from the beginning of this WAV**, including for short dialogue windows. Give each complete word a leading space in `tokens[].text`. A token with no leading space continues the previous word. Punctuation can stay on its word, and `p` is optional when the runtime has a confidence estimate.
- Keep each repeated word and spoken filler as its own timed token. Use plain `uh` and `um` for speech. An input with no speech can return an empty `transcription` array.

For synthetic audio in which someone says “I, I agree,” the adapter can return the following JSON.

```json
{
  "result": { "language": "en" },
  "transcription": [
    {
      "text": "I, I agree.",
      "offsets": { "from": 120, "to": 1040 },
      "tokens": [
        { "text": " I,", "offsets": { "from": 120, "to": 230 } },
        { "text": " I", "offsets": { "from": 380, "to": 470 } },
        { "text": " agree.", "offsets": { "from": 510, "to": 1040 } }
      ]
    }
  ]
}
```

Scarlet uses those times for editing and can refine English and Spanish word boundaries from the audio. The first Spanish alignment downloads a 356 MB model, which Scarlet reuses locally. Words the model cannot confidently place keep their provider times. To refine a previously saved Spanish transcript, transcribe the recording again. New local transcripts record which model option produced them. [Spanish alignment model and attribution](https://huggingface.co/parseh/aligner-es/tree/d2b70028033dac453897da0cafaa98ce3a6121b9)
