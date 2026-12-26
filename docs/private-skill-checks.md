# Private picture checks for a skill

A check belongs to one skill ID in one local library. A skill with the same name in another library gets no checks. No clips, grading areas or protected passages are added to a shared skill, kit or project. Only the skill text itself syncs as usual.

## Setup

This is an opt-in, file-based setup. In the local Scarlet data directory, prepare a folder outside the skills mirror at `skill-checks/<skill ID>/`. Use the stable ID returned by the skill detail request. Make the directory private, with owner-only files. Prepare the whole folder before moving it into place. Remove the folder to opt out.

Choose short shots you can share with your signed-in Gemini account. On a local rewrite, that model gets the draft, case requests and a sheet of sample frames. It gets no project tools, file paths, expected areas or failure labels. One run at medium effort covers all cases and can use subscription quota or incur provider charges. A timeout, unavailable model, unreadable sample or incomplete result leaves the previous version active.

Use silent two-second MP4 clips at 960×540 and 12 fps. Keep each under 16 MB. In the same folder, put a `suite.json` like this, replacing the example model with a Gemini model available locally.

```json
{
  "version": 1,
  "model": "sample-model",
  "preserve": ["Keep the dial in view."],
  "cases": [{
    "request": "Show the speed change and the driver's reaction.",
    "layers": [
      {
        "file": "instrument.mp4",
        "visible": [{ "label": "Keep the dial visible.", "area": [0.1, 0.2, 0.5, 0.6], "minWidth": 0.25 }]
      },
      {
        "file": "reaction.mp4",
        "minAspect": { "ratio": 1.5, "label": "Keep the reaction in landscape." },
        "visible": [{ "label": "Show the driver.", "area": [0.3, 0.1, 0.7, 0.7] }]
      }
    ]
  }]
}
```

Each of one to four cases has one or two layers, back to front. Mark the parts of each source that must stay visible, using left, top, right and bottom fractions of the original picture. Split irregular shapes into several small rectangles. The optional minimum width is a fraction of the finished frame. A layer can also specify a minimum width-to-height ratio for its visible picture. This uses the fitted crop in pixels, even if the model supplies a wider box. Use a specific cue in the request and put the expected outcome in the checks.

The model chooses a steady crop and placement per layer. Scarlet renders the beginning, middle and last frame of the proposed shot, checks for clipping, obstruction and size, and compares the marked areas with the corresponding source pixels. These checks cover sampled moments in a short composition. They cannot assess every frame, speech, timing, or the outcome of a whole editing run.

The optional `preserve` list pins passages, ignoring case and whitespace differences. An entry can be a list of accepted alternatives, such as `[["Keep the dial in view.", "Show the entire dial."]]` for one rule with two wordings. Remove or revise a pin before intentionally changing that passage. A missing passage stops a rewrite before the model runs. Direct edits, approved learnings, Learn updates and kit replacements run picture checks on changed text. Linked imports and kit undo check pinned text only, avoiding a model call on another computer. Configure each editing computer separately. Changing a favorite, enabling a skill or retrying an identical save costs nothing.
