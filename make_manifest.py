"""Helpers for preparing files for the frame annotator.

Two commands:

  template  Build a blank annotation file for one block, in the same format as
            block_XXXX_frame_annotations_verified.json. Frame counts are the number
            of frames ffprobe decodes, which matches what browsers show and the
            existing block 0003 file. (decord can report one extra frame for some
            files: 500 instead of 499 for 0003/000.mp4.)

      python make_manifest.py template --stim stim_info.json \
          --videos videos/0003 --block 0003 \
          -o block_0003_frame_annotations_template.json

  add-cues  Add "cue": "foreground" / "background" to each prompt of an existing
            annotation file by matching the prompt text against stim_info.json
            (semantics-prompt0 = background, semantics-prompt1 = foreground).
            The prompt order inside existing files is not consistent, so the
            position of a prompt can't be used to tell which is which.

      python make_manifest.py add-cues --stim stim_info.json \
          block_0003_frame_annotations_verified.json -o block_0003_with_cues.json

Requirements: Python 3.9+; ffmpeg/ffprobe on the PATH for the template command only.
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

CUES = {"semantics-prompt0": "background", "semantics-prompt1": "foreground"}


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(obj, path):
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def probe(path):
    """Return (decoded frame count, average fps) using ffprobe."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
         "-show_entries", "stream=nb_read_frames,avg_frame_rate", "-of", "json", str(path)],
        check=True, capture_output=True, text=True).stdout
    st = json.loads(out)["streams"][0]
    num, den = (int(x) for x in st["avg_frame_rate"].split("/"))
    return int(st["nb_read_frames"]), (num / den if den else 0.0)


def cmd_template(args):
    stim = load_json(args.stim)
    if args.block not in stim:
        sys.exit(f"Block {args.block} is not in {args.stim}. Blocks: {', '.join(stim)}")
    video_dir = Path(args.videos)
    videos = []
    for name, info in stim[args.block].items():
        path = video_dir / name
        if not path.is_file():
            sys.exit(f"Missing video: {path}")
        n_frames, fps = probe(path)
        prompts = []
        # Foreground first, then background.
        for key in ("semantics-prompt1", "semantics-prompt0"):
            if key in info:
                prompts.append({"prompt": info[key], "cue": CUES[key], "completed": False})
        videos.append({
            "video": name,
            "video_number": Path(name).stem,
            "annotated_file": name,
            "total_frames": n_frames,
            "fps": round(fps, 3),
            "prompts": prompts,
        })
        print(f"{name}: {n_frames} frames, {fps:.3f} fps")
    write_json({"block": args.block, "frame_indexing": "0-based", "videos": videos}, args.output)
    print(f"Wrote {args.output} ({len(videos)} videos)")


def cmd_add_cues(args):
    stim = load_json(args.stim)
    data = load_json(args.annotations)
    block = str(data.get("block"))
    if block not in stim:
        sys.exit(f"Block {block} is not in {args.stim}.")
    unmatched = []
    for v in data["videos"]:
        info = stim[block].get(v.get("annotated_file") or v["video"], {})
        lookup = {info[k].strip(): cue for k, cue in CUES.items() if k in info}
        for p in v["prompts"]:
            cue = lookup.get(p["prompt"].strip())
            if cue:
                p["cue"] = cue
            else:
                unmatched.append(f'{v["video"]}: {p["prompt"][:60]}')
    write_json(data, args.output)
    print(f"Wrote {args.output}")
    if unmatched:
        print(f"{len(unmatched)} prompt(s) had no exact text match in stim_info.json:")
        print("\n".join("  " + u for u in unmatched))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    t = sub.add_parser("template", help="build a blank annotation file for a block")
    t.add_argument("--stim", required=True)
    t.add_argument("--videos", required=True, help="folder containing this block's .mp4 files")
    t.add_argument("--block", required=True)
    t.add_argument("-o", "--output", required=True)
    t.set_defaults(func=cmd_template)

    c = sub.add_parser("add-cues", help="label each prompt as foreground or background")
    c.add_argument("--stim", required=True)
    c.add_argument("annotations")
    c.add_argument("-o", "--output", required=True)
    c.set_defaults(func=cmd_add_cues)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
