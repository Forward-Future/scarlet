# Sample project

The project a new editor opens with **Try the sample project** (see `apps/server/src/services/sampleProject.ts`). The desktop app ships this folder as its `sample` resource.

- `Scott Kelly on bullying.mp4`: 43.7 seconds from *Astronaut Scott Kelly Speaks Out Against Bullying* (NASA Johnson Space Center, 2014), re-encoded to 720p H.264/AAC with the NASA logo bumpers at the start and end removed.
  Source: https://commons.wikimedia.org/wiki/File:Astronaut_Scott_Kelly_Speaks_Out_Against_Bullying.webm
  License: public domain. This work was made by NASA, an agency of the United States government. NASA does not endorse Scarlet.
- `sample.json`: what the engine read from the video on a real import (its probe and its Whisper large-v3-turbo transcript with aligned word timings). It also holds the finished request, "Make it about 30 seconds", and that request's four cuts, in the video's own clock.

To replace the clip:

1. Import the new clip into a scratch library with the engine.
2. Copy its media fields and transcript into `sample.json`.
3. Write the request and cuts against the new transcript.
4. Run `apps/server/src/services/sampleProject.test.ts`.
