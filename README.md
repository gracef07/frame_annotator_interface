# Frame annotator

A browser tool for marking the frames in which a video matches a prompt exactly. It reads and writes the same JSON format as `block_XXXX_frame_annotations_verified.json`, so its output drops straight into the existing pipeline.

Everything runs locally: open `index.html` in Chrome (or Edge or Firefox). No server, no install, nothing uploaded.

## Using it

1. Open `index.html`.
2. Enter your annotator ID, choose the block's annotation JSON, and choose the folder that holds that block's videos.
3. Tick **Start blank** if you're annotating independently. The prompts and frame counts are kept, but the existing frame annotations and notes are hidden.
4. Choose a video and a prompt from the two dropdowns at the top. Each option shows its status: ✓ complete, • started, ○ not started.
5. Play the video, or step through it frame by frame. When the video starts matching the prompt, press **Mark start**; at the last matching frame, press **Mark end**. Repeat for every matching stretch. **Matches the whole video** and **Never matches** cover the two common cases in one click.
6. Once every frame has been viewed, press **Mark complete**. Frames you didn't mark are taken not to match.
7. Press **Export JSON** to download the results.

Work is saved in the browser automatically, per block and annotator. If you reopen the same block with the same ID, you'll be offered your saved work. Export regularly anyway: browser storage is not a backup.

**Keyboard:** Space play or pause, ← → one frame, Shift+← → ten frames, Home and End for the first and last frame, S mark start, E mark end, Esc cancel a start.

## What counts as a match

A frame matches when the video **exactly** matches the prompt at that frame. If any part of the description is false (for example, a wrench where the prompt says screwdriver), the frame doesn't match. You only mark the matching frames; anything left unmarked doesn't match. Use the note field to record judgment calls, such as "the glass fills gradually; counted as full from about frame 440".

## Data format

Input and output share one format. Fields the tool doesn't know about are kept as they are.

```json
{
  "block": "0003",
  "frame_indexing": "0-based",
  "annotator": "GF",                     // added on export
  "exported_at": "2026-12-14T…Z",        // added on export
  "tool": "frame-annotator 0.1.0",       // added on export
  "videos": [
    {
      "video": "002.mp4",
      "video_number": "002",
      "annotated_file": "002.mp4",
      "total_frames": 602,
      "prompts": [
        {
          "prompt": "A man stretches one arm upward while holding a hammer in the other.",
          "cue": "foreground",                       // optional; shown if present
          "matching_frames": [0, 1, 2, …],
          "frame_count": 453,
          "frame_ranges": [[0, 362], [444, 533]],
          "note": "…",                               // only if non-empty
          "completed": true                          // added
        }
      ]
    }
  ]
}
```

Every range is inclusive and 0-based. `frame_ranges` is authoritative on input; `matching_frames` and `frame_count` are regenerated from it on export. Any frame not in `frame_ranges` doesn't match.

A file with existing annotations but no `completed` field (like the verified block 0003 file) loads as complete. Editing a complete prompt marks it incomplete again until it's re-confirmed.

## Preparing files (`tools/make_manifest.py`)

`template` builds a blank file for a new block from `stim_info.json`, counting each video's frames with ffprobe (needs ffmpeg installed). ffprobe's count matches what the browser shows and your existing block 0003 file. Note that decord, used in `scene_cut_video.ipynb`, reports 500 frames for 0003/000.mp4 where ffprobe, the browser and your file have 499, so check which count your analysis code uses.

```
python tools/make_manifest.py template --stim stim_info.json --videos videos/0011 --block 0011 -o block_0011_frame_annotations_template.json
```

`add-cues` labels each prompt in an existing file as foreground or background by matching its text against `stim_info.json`. Prompt order in the existing files isn't consistent (in block 0003, sometimes the foreground prompt comes first and sometimes the background one), so position can't be used.

```
python tools/make_manifest.py add-cues --stim stim_info.json block_0003_frame_annotations_verified.json -o block_0003_with_cues.json
```

## For whoever extends this

The code is plain HTML, CSS and JavaScript with no build step: `index.html` (layout), `style.css` (light and dark themes), and `app.js` (everything else, in commented sections).

**Frame accuracy.** The frame count always comes from the JSON's `total_frames`, never from the browser. When a video loads, `calibrate()` measures two things from the frames the browser actually presents, using `requestVideoFrameCallback`: the frame rate (from a short muted playback) and the time of the first frame. The second matters because MP4 files often start a little after zero; 0003/000.mp4's first frame is at 0.037 s, and its container duration (10.037 s) makes `total_frames / duration` wrong. An earlier version used that formula and was off by up to two frames. Showing frame *i* seeks to the middle of that frame, `t0 + (i + 0.5) / fps`. The tool also counts the frames the browser shows and warns if that differs from `total_frames`.

This was checked on 0003/000.mp4 in Chrome: every one of the 499 frames, reached by slider, by arrow keys, and after play and pause, showed the right frame. The check used a copy of the video with each frame's index encoded as a barcode, with the same timing as the original. The method assumes a constant frame rate. Block 0003 has a wide spread of frame counts for clips of the same length (241 to 602 frames), so check any video that the tool warns about. For fast, reliable stepping, the web copies can be re-encoded with every frame a keyframe:

```
ffmpeg -i in.mp4 -c:v libx264 -g 1 -fps_mode cfr -pix_fmt yuv420p -an out.mp4
```

**Completion rules.** A prompt can only be marked complete after every frame has been shown, by playback or by stepping. Ranges are always kept sorted and merged; overlapping or touching ranges join automatically.

**Saving.** The draft lives in `localStorage` under `frame-annotator:<block>:<annotator>`. It isn't shared between browsers or computers.

## Ideas for later iterations

- A side-by-side view of the previous and current frame when marking a boundary, as in the scene-cut notebook.
- Optional scene-cut ticks on the timeline, from the detected cut files.
- Dragging interval edges directly on the timeline.
- Assigning items to participants and collecting results centrally (for example on Prolific with DataPipe) instead of choosing from a dropdown.
- An aggregation script that compares annotators frame by frame.
