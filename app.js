/* Frame annotator: mark the frames where a video matches a prompt.
 *
 * Input:  a block annotation JSON (same format as block_XXXX_frame_annotations*.json)
 *         plus the block's video files, both chosen from the user's computer.
 * Output: the same JSON format, with frame_ranges / matching_frames / frame_count
 *         filled in, plus completion status. Frames that aren't marked don't match.
 *
 * Frame indices are 0-based and every range is inclusive: [start, end].
 * The number of frames per video comes from the JSON's total_frames, never from the browser.
 * The frame rate and the time of the first frame are measured in the browser when each
 * video loads (see calibrate()), because container durations and start offsets make
 * total_frames / duration unreliable.
 */
(() => {
  "use strict";

  const TOOL_VERSION = "0.1.0";
  const $ = (id) => document.getElementById(id);
  const video = $("video");

  const S = {
    source: null,          // the JSON exactly as loaded
    block: "",
    annotator: "",
    blank: false,
    videoFiles: new Map(), // file name -> File
    ann: [],               // ann[vi][pi] = { ranges, note, completed, seen }
    vi: 0, pi: 0,
    N: 0, fps: 0, t0: 0,
    loadToken: 0,
    timingWarning: "",
    frame: 0,
    pending: null,
    loadedFile: null,
    objectUrl: null,
    playing: false,
    lastPlayed: null,
    saveTimer: null,
  };

  // ---------------------------------------------------------------- ranges
  // All range lists are kept normalized: sorted, merged, clamped to [0, N-1].
  function normalize(list, N) {
    const a = list
      .map(([s, e]) => [Math.max(0, Math.min(s, e)), Math.min(N - 1, Math.max(s, e))])
      .filter(([s, e]) => Number.isInteger(s) && Number.isInteger(e) && s <= e)
      .sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const [s, e] of a) {
      const last = out[out.length - 1];
      if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
      else out.push([s, e]);
    }
    return out;
  }
  const countFrames = (list) => list.reduce((n, [s, e]) => n + e - s + 1, 0);
  const expand = (list) => { const f = []; for (const [s, e] of list) for (let i = s; i <= e; i++) f.push(i); return f; };
  const fromFrames = (frames) => normalize(frames.map((f) => [f, f]), Infinity);
  const inRanges = (list, f) => list.some(([s, e]) => f >= s && f <= e);
  const coversAll = (list, N) => N > 0 && list.length === 1 && list[0][0] === 0 && list[0][1] === N - 1;

  // ---------------------------------------------------------------- setup
  const setupInputs = () => {
    $("json-input").addEventListener("change", onJsonChosen);
    $("folder-input").addEventListener("change", (e) => addVideoFiles(e.target.files));
    $("files-input").addEventListener("change", (e) => addVideoFiles(e.target.files));
    $("more-videos").addEventListener("change", (e) => { addVideoFiles(e.target.files); loadItem(S.vi, S.pi, true); });
    $("annotator").addEventListener("input", checkReady);
    $("start-blank").addEventListener("change", checkReady);
    $("btn-begin").addEventListener("click", () => begin(false));
    $("btn-restore").addEventListener("click", () => begin(true));
    $("btn-discard").addEventListener("click", () => { $("restore-banner").hidden = true; begin(false, true); });
  };

  async function onJsonChosen(e) {
    const file = e.target.files[0];
    $("setup-error").hidden = true;
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const problems = validateSource(data);
      if (problems.fatal) throw new Error(problems.fatal);
      S.source = data;
      S.block = String(data.block ?? "unknown");
      const nPrompts = data.videos.reduce((n, v) => n + v.prompts.length, 0);
      $("json-status").textContent = `Block ${S.block}: ${data.videos.length} videos, ${nPrompts} prompts.` +
        (problems.warnings.length ? ` ${problems.warnings.length} warning(s), see below.` : "");
      if (problems.warnings.length) showSetupError("Warnings in the file (the annotator will still open):\n" + problems.warnings.slice(0, 8).join("\n"));
    } catch (err) {
      S.source = null;
      $("json-status").textContent = "";
      showSetupError("This file can’t be used: " + err.message);
    }
    checkReady();
  }

  function validateSource(d) {
    const warnings = [];
    if (!d || !Array.isArray(d.videos)) return { fatal: "it has no \"videos\" list.", warnings };
    if (d.frame_indexing && d.frame_indexing !== "0-based") return { fatal: `frame_indexing is "${d.frame_indexing}", expected "0-based".`, warnings };
    for (const v of d.videos) {
      const name = v.annotated_file || v.video;
      if (!name) return { fatal: "a video entry has no file name.", warnings };
      if (!Number.isInteger(v.total_frames) || v.total_frames < 1) return { fatal: `${name} has no valid total_frames.`, warnings };
      if (!Array.isArray(v.prompts)) return { fatal: `${name} has no prompts list.`, warnings };
      v.prompts.forEach((p, i) => {
        if (typeof p.prompt !== "string") warnings.push(`${name} prompt ${i + 1}: no prompt text.`);
        const mf = p.matching_frames || [];
        if (mf.some((f) => f < 0 || f >= v.total_frames)) warnings.push(`${name} prompt ${i + 1}: frames outside 0–${v.total_frames - 1} (they will be dropped).`);
        if (p.frame_ranges && p.matching_frames) {
          const a = JSON.stringify(normalize(p.frame_ranges, v.total_frames));
          const b = JSON.stringify(fromFrames(mf.filter((f) => f >= 0 && f < v.total_frames)));
          if (a !== b) warnings.push(`${name} prompt ${i + 1}: frame_ranges and matching_frames disagree (frame_ranges is used).`);
        }
      });
    }
    return { fatal: null, warnings };
  }

  function addVideoFiles(fileList) {
    for (const f of fileList) if (/\.(mp4|webm|mov|m4v)$/i.test(f.name)) S.videoFiles.set(f.name, f);
    $("video-status").textContent = `${S.videoFiles.size} video file(s) chosen.`;
    checkReady();
  }

  function storageKey() { return `frame-annotator:${S.block}:${S.annotator}`; }

  function checkReady() {
    S.annotator = $("annotator").value.trim();
    S.blank = $("start-blank").checked;
    const ready = !!(S.source && S.annotator && S.videoFiles.size);
    $("btn-begin").disabled = !ready;
    $("restore-banner").hidden = true;
    if (ready) {
      const saved = readSaved();
      if (saved) {
        $("restore-text").textContent = `There is unsaved-to-file work for block ${S.block} by ${S.annotator} in this browser, last changed ${new Date(saved.savedAt).toLocaleString()}.`;
        $("restore-banner").hidden = false;
        $("btn-begin").disabled = true;
      }
    }
  }

  function readSaved() {
    try {
      const raw = localStorage.getItem(storageKey());
      if (!raw) return null;
      const s = JSON.parse(raw);
      // Only valid if it matches the loaded file's shape.
      if (!Array.isArray(s.ann) || s.ann.length !== S.source.videos.length) return null;
      if (s.ann.some((row, vi) => row.length !== S.source.videos[vi].prompts.length)) return null;
      return s;
    } catch (_) { return null; }
  }

  function showSetupError(msg) { const el = $("setup-error"); el.textContent = msg; el.style.whiteSpace = "pre-line"; el.hidden = false; }

  function begin(restore, discard) {
    if (discard) { try { localStorage.removeItem(storageKey()); } catch (_) {} }
    const saved = restore ? readSaved() : null;
    S.ann = S.source.videos.map((v, vi) => v.prompts.map((p, pi) => {
      if (saved) return saved.ann[vi][pi];
      const N = v.total_frames;
      let ranges = [];
      if (!S.blank) {
        if (Array.isArray(p.frame_ranges)) ranges = normalize(p.frame_ranges, N);
        else if (Array.isArray(p.matching_frames)) ranges = normalize(fromFrames(p.matching_frames), N);
      }
      // Files without a "completed" flag that already contain annotations (e.g. a verified file)
      // count as complete; blank starts and template files do not.
      const hasAnn = Array.isArray(p.frame_ranges) || Array.isArray(p.matching_frames);
      const completed = S.blank ? false : (typeof p.completed === "boolean" ? p.completed : hasAnn);
      return { ranges, note: S.blank ? "" : (p.note || ""), completed, seen: completed ? [[0, N - 1]] : [] };
    }));
    $("setup").hidden = true;
    $("main").hidden = false;
    buildVideoSelect();
    const first = firstIncomplete(0, 0, true) || { vi: 0, pi: 0 };
    loadItem(first.vi, first.pi);
    if (!saved) scheduleSave();
  }

  // ---------------------------------------------------------------- selection
  const vEntry = (vi) => S.source.videos[vi];
  const fileName = (vi) => vEntry(vi).annotated_file || vEntry(vi).video;
  const cur = () => S.ann[S.vi][S.pi];

  function statusOf(a) {
    if (a.completed) return "done";
    if (a.ranges.length || a.seen.length || a.note) return "started";
    return "todo";
  }
  const mark = { done: "✓", started: "•", todo: "○" };

  function buildVideoSelect() {
    const sel = $("video-select");
    sel.innerHTML = "";
    S.source.videos.forEach((v, vi) => {
      const o = document.createElement("option");
      o.value = vi;
      sel.appendChild(o);
    });
    sel.onchange = () => loadItem(+sel.value, 0);
    $("prompt-select").onchange = () => loadItem(S.vi, +$("prompt-select").value);
    refreshSelects();
  }

  function refreshSelects() {
    const vsel = $("video-select");
    [...vsel.options].forEach((o, vi) => {
      const sts = S.ann[vi].map(statusOf);
      const done = sts.filter((s) => s === "done").length;
      const missing = S.videoFiles.has(fileName(vi)) ? "" : "  (file not loaded)";
      o.textContent = `${fileName(vi)}   ${done}/${sts.length} done ${sts.map((s) => mark[s]).join("")}${missing}`;
    });
    vsel.value = S.vi;
    const psel = $("prompt-select");
    psel.innerHTML = "";
    vEntry(S.vi).prompts.forEach((p, pi) => {
      const o = document.createElement("option");
      o.value = pi;
      const cue = p.cue ? ` (${p.cue})` : "";
      const text = (p.prompt || "").length > 60 ? p.prompt.slice(0, 57) + "…" : p.prompt;
      o.textContent = `${mark[statusOf(S.ann[S.vi][pi])]} Prompt ${pi + 1}${cue}: ${text}`;
      psel.appendChild(o);
    });
    psel.value = S.pi;
    const all = S.ann.flat();
    $("progress").textContent = `Block ${S.block}: ${all.filter((a) => a.completed).length} of ${all.length} prompts complete`;
  }

  // Next incomplete prompt after (fromV, fromP), wrapping around; inclusive also checks that one first.
  function firstIncomplete(fromV, fromP, inclusive) {
    const list = [];
    S.ann.forEach((row, vi) => row.forEach((a, pi) => list.push({ vi, pi, a })));
    const start = list.findIndex((x) => x.vi === fromV && x.pi === fromP);
    for (let k = inclusive ? 0 : 1; k <= list.length; k++) {
      const x = list[(start + k) % list.length];
      if (!x.a.completed) return x;
    }
    return null;
  }

  // ---------------------------------------------------------------- loading a video
  function loadItem(vi, pi, forceReload) {
    pause();
    const sameVideo = vi === S.vi && S.loadedFile === fileName(vi) && !forceReload;
    S.vi = vi; S.pi = pi;
    S.pending = null;
    S.N = vEntry(vi).total_frames;
    $("slider").max = S.N - 1;
    const p = vEntry(vi).prompts[pi];
    $("prompt-text").textContent = p.prompt || "(no prompt text)";
    $("prompt-meta").textContent = `${fileName(vi)}, prompt ${pi + 1} of ${vEntry(vi).prompts.length}${p.cue ? `, ${p.cue}` : ""}. Does the video match this exactly?`;
    $("note").value = cur().note;
    refreshSelects();

    if (sameVideo && S.fps) { seekFrame(0); return; }

    const file = S.videoFiles.get(fileName(vi));
    if (S.objectUrl) URL.revokeObjectURL(S.objectUrl);
    S.objectUrl = null; S.loadedFile = null; S.fps = 0; S.t0 = 0; S.timingWarning = "";
    S.loadToken++;
    if (!file) {
      video.removeAttribute("src"); video.load();
      stageMsg(`The file ${fileName(vi)} isn’t loaded. Use “Add videos” to choose it.`);
      render();
      return;
    }
    stageMsg("Loading video…");
    S.objectUrl = URL.createObjectURL(file);
    S.loadedFile = file.name;
    video.src = S.objectUrl;
    video.load();
    render();
  }

  video.addEventListener("loadedmetadata", async () => {
    const token = S.loadToken;
    stageMsg("Measuring frame timing…");
    const t = await calibrate();
    if (token !== S.loadToken) return; // another video was chosen meanwhile
    S.fps = t.fps; S.t0 = t.t0; S.timingWarning = t.warning;
    stageMsg(null);
    seekFrame(0);
  });

  // ---------------------------------------------------------------- frame timing
  // Measures, from the frames the browser actually presents:
  //   fps: the frame interval during a short muted playback,
  //   t0:  the presentation time of the first frame (MP4 files often start a few
  //        hundredths of a second after 0),
  // and checks how many frames the browser shows against total_frames.
  const hasRVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;

  function nextFrameTime(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
      video.requestVideoFrameCallback((_now, meta) => {
        if (done) return;
        done = true; clearTimeout(timer); resolve(meta.mediaTime);
      });
    });
  }
  async function seekAndRead(t) {
    const p = nextFrameTime(1500);
    video.currentTime = t;
    return p;
  }
  function snapFps(f) {
    for (const cand of [f, f * 1.001]) {
      const r = Math.round(cand);
      if (Math.abs(cand - r) < 0.02) return cand === f ? r : r / 1.001;
    }
    return f;
  }

  async function calibrate() {
    const N = S.N;
    if (!hasRVFC) {
      return { fps: N / video.duration, t0: 0,
        warning: "This browser can’t report exact frames, so frame numbers may be off by one. Use a recent Chrome, Edge, Safari or Firefox." };
    }
    // 1. Frame interval from a short muted playback.
    const times = [];
    video.muted = true;
    video.playbackRate = 1;
    video.currentTime = 0;
    await new Promise((resolve) => {
      let finished = false;
      const finish = () => { if (!finished) { finished = true; video.pause(); resolve(); } };
      const cb = (_now, meta) => { times.push(meta.mediaTime); if (times.length >= 12) finish(); else video.requestVideoFrameCallback(cb); };
      video.requestVideoFrameCallback(cb);
      video.play().catch(finish);
      setTimeout(finish, 3000);
    });
    const deltas = times.slice(1).map((t, i) => t - times[i]).filter((d) => d > 1e-4);
    let fps = deltas.length ? snapFps(1 / Math.min(...deltas)) : N / video.duration;

    // 2. Time of the first frame: move away, then seek to 0 and read the frame shown.
    await seekAndRead(Math.min(0.5, video.duration / 2));
    let t0 = await seekAndRead(0);
    if (t0 === null) t0 = times.length ? Math.min(...times) : 0;

    // 3. How many frames does the browser show? Compare with total_frames.
    let warning = "";
    const tLast = await seekAndRead(Math.max(0, video.duration - 1e-3));
    if (tLast !== null) {
      const shown = Math.round((tLast - t0) * fps) + 1;
      if (shown !== N) {
        warning = `The browser shows ${shown} frames but the file lists ${N}. Frames are numbered from the first one shown; check a few against your reference before annotating.`;
      }
    }
    return { fps, t0, warning };
  }
  const timeOfFrame = (f) => Math.min(S.t0 + (f + 0.5) / S.fps, video.duration - 1e-3);
  video.addEventListener("error", () => { if (S.loadedFile) stageMsg(`${S.loadedFile} can’t be played in this browser. Try Chrome, or re-encode it as H.264 MP4.`); });

  function stageMsg(text) { $("stage-msg").hidden = !text; $("stage-msg").textContent = text || ""; }

  // ---------------------------------------------------------------- frame navigation
  // A frame i is shown by seeking to the middle of its display interval, t0 + (i + 0.5) / fps,
  // so rounding in the browser can't land on a neighbouring frame.
  function seekFrame(f) {
    if (!S.fps) return;
    if (S.playing) pause();
    f = Math.max(0, Math.min(S.N - 1, Math.round(f)));
    S.frame = f;
    video.currentTime = timeOfFrame(f);
    addSeen(f, f);
    render();
  }
  const step = (d) => seekFrame(S.frame + d);

  function play() {
    if (!S.fps) return;
    if (S.frame >= S.N - 1) seekFrame(0);
    S.playing = true;
    S.lastPlayed = S.frame;
    video.playbackRate = +$("speed").value;
    video.play().catch(() => { S.playing = false; render(); });
    if (hasRVFC) video.requestVideoFrameCallback(onVideoFrame);
    render();
  }
  function pause() {
    if (!S.playing) return;
    S.playing = false;
    video.pause();
    // Snap to the centre of the frame that was last on screen.
    video.currentTime = timeOfFrame(S.frame);
    render();
  }
  const togglePlay = () => (S.playing ? pause() : play());

  function frameFromTime(t) { return Math.max(0, Math.min(S.N - 1, Math.floor((t - S.t0) * S.fps + 1e-6))); }

  function onVideoFrame(_now, meta) {
    if (!S.playing) return;
    advanceTo(Math.max(0, Math.min(S.N - 1, Math.round((meta.mediaTime - S.t0) * S.fps))));
    video.requestVideoFrameCallback(onVideoFrame);
  }
  video.addEventListener("timeupdate", () => {
    if (S.playing && !hasRVFC) advanceTo(frameFromTime(video.currentTime));
  });
  video.addEventListener("ended", () => { if (S.playing) { advanceTo(S.N - 1); S.playing = false; render(); } });

  function advanceTo(f) {
    if (S.lastPlayed !== null && f >= S.lastPlayed) addSeen(S.lastPlayed, f); else addSeen(f, f);
    S.lastPlayed = f;
    S.frame = f;
    render();
  }

  function addSeen(a, b) {
    const c = cur();
    const before = countFrames(c.seen);
    c.seen = normalize([...c.seen, [a, b]], S.N);
    if (countFrames(c.seen) !== before) scheduleSave(true);
  }

  // ---------------------------------------------------------------- editing
  function changed() {
    const c = cur();
    if (c.completed) c.completed = false;
    scheduleSave();
    refreshSelects();
    render();
  }

  function markStart() { if (!S.fps) return; pause(); S.pending = S.frame; render(); }
  function markEnd() {
    if (S.pending === null) return;
    pause();
    const c = cur();
    c.ranges = normalize([...c.ranges, [S.pending, S.frame]], S.N);
    S.pending = null;
    changed();
  }
  function cancelPending() { S.pending = null; render(); }

  function setEdge(idx, which) {
    const c = cur();
    const r = c.ranges[idx].slice();
    r[which] = S.frame;
    c.ranges.splice(idx, 1);
    c.ranges = normalize([...c.ranges, r], S.N);
    changed();
  }
  function removeRange(idx) { cur().ranges.splice(idx, 1); changed(); }

  // ---------------------------------------------------------------- rendering
  function render() {
    const c = cur();
    const ready = S.fps > 0;
    $("btn-play").textContent = S.playing ? "Pause" : "Play";
    $("slider").value = S.frame;
    $("ro-frame").textContent = ready ? `${S.frame} of 0–${S.N - 1}` : "–";
    $("ro-time").textContent = ready ? `${(S.frame / S.fps).toFixed(3)} s` : "–";
    $("ro-fps").textContent = ready ? `${S.fps.toFixed(2)} fps, ${S.N} frames` : "–";
    $("timing-warning").hidden = !S.timingWarning;
    $("timing-warning").textContent = S.timingWarning;
    const inside = inRanges(c.ranges, S.frame);
    $("ro-state").textContent = !ready ? "–" : inside ? "Matches" : "Not marked";

    $("btn-start").disabled = !ready;
    $("btn-end").disabled = S.pending === null;
    $("btn-cancel").hidden = S.pending === null;
    $("pending-text").hidden = S.pending === null;
    if (S.pending !== null) {
      const [a, b] = [Math.min(S.pending, S.frame), Math.max(S.pending, S.frame)];
      $("pending-text").textContent = `Start marked at frame ${S.pending}. Move to the last matching frame and press Mark end (frames ${a}–${b}).`;
    }

    renderIntervals();
    drawTimeline();

    const seenN = countFrames(c.seen);
    const allSeen = coversAll(c.seen, S.N);
    $("coverage-text").textContent = allSeen
      ? `You’ve viewed all ${S.N} frames.`
      : `You’ve viewed ${seenN} of ${S.N} frames. Play or scrub through the rest before marking complete.`;
    $("btn-complete").disabled = !(allSeen && S.pending === null) || c.completed;
    const st = $("status-text");
    if (c.completed) {
      const m = countFrames(c.ranges);
      st.textContent = `Complete: ${m} of ${S.N} frames match.`;
      st.className = "status done";
    } else {
      st.textContent = "Not complete yet.";
      st.className = "status";
    }
  }

  function renderIntervals() {
    const c = cur();
    const ol = $("intervals");
    ol.innerHTML = "";
    c.ranges.forEach(([s, e], idx) => {
      const li = document.createElement("li");
      if (S.frame >= s && S.frame <= e) li.classList.add("flash");
      li.innerHTML = `<span class="range">${s}–${e} <small>(${e - s + 1} frames)</small></span>`;
      const mk = (label, title, fn) => {
        const b = document.createElement("button");
        b.className = "btn small"; b.textContent = label; b.title = title;
        b.addEventListener("click", fn);
        li.appendChild(b);
      };
      mk("Go", `Go to frame ${s}`, () => seekFrame(s));
      mk("Start here", "Move this interval’s start to the current frame", () => setEdge(idx, 0));
      mk("End here", "Move this interval’s end to the current frame", () => setEdge(idx, 1));
      mk("Delete", "Delete this interval", () => removeRange(idx));
      ol.appendChild(li);
    });
    $("intervals-empty").hidden = c.ranges.length > 0;
    $("interval-count").textContent = c.ranges.length ? `(${c.ranges.length}, ${countFrames(c.ranges)} frames)` : "";
  }

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function drawTimeline() {
    const cv = $("timeline");
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!S.N) return;
    const c = cur();
    const x = (f) => (f / S.N) * W;
    const barH = H - 12;

    g.fillStyle = css("--unknown");
    g.fillRect(0, 0, W, barH);
    g.fillStyle = css("--present");
    for (const [s, e] of c.ranges) g.fillRect(x(s), 0, Math.max(1, x(e + 1) - x(s)), barH);
    if (S.pending !== null) {
      const [a, b] = [Math.min(S.pending, S.frame), Math.max(S.pending, S.frame)];
      g.fillStyle = css("--pending");
      g.fillRect(x(a), 0, Math.max(1, x(b + 1) - x(a)), barH);
    }
    // Viewed strip
    g.fillStyle = css("--seen");
    for (const [s, e] of c.seen) g.fillRect(x(s), barH + 5, Math.max(1, x(e + 1) - x(s)), 4);
    // Playhead
    g.fillStyle = css("--ink");
    g.fillRect(Math.min(W - 2, x(S.frame + 0.5) - 1), 0, 2, barH);
  }

  function timelinePointer(e) {
    const cv = $("timeline");
    const r = cv.getBoundingClientRect();
    seekFrame(Math.floor(((e.clientX - r.left) / r.width) * S.N));
  }

  // ---------------------------------------------------------------- saving and export
  // Debounced autosave. A "quiet" request (viewing frames) never postpones a pending save.
  function scheduleSave(quiet) {
    if (S.saveTimer && quiet) return;
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(() => {
      S.saveTimer = null;
      try {
        localStorage.setItem(storageKey(), JSON.stringify({ ann: S.ann, savedAt: Date.now() }));
        $("save-status").textContent = `Saved in browser ${new Date().toLocaleTimeString()}`;
      } catch (_) {
        $("save-status").textContent = "Browser storage unavailable: export regularly";
      }
    }, quiet ? 1500 : 300);
  }

  function buildExport() {
    const out = JSON.parse(JSON.stringify(S.source));
    out.block = S.source.block;
    out.frame_indexing = "0-based";
    out.annotator = S.annotator;
    out.exported_at = new Date().toISOString();
    out.tool = `frame-annotator ${TOOL_VERSION}`;
    out.videos.forEach((v, vi) => {
      v.prompts.forEach((p, pi) => {
        const a = S.ann[vi][pi];
        p.matching_frames = expand(a.ranges);
        p.frame_count = countFrames(a.ranges);
        p.frame_ranges = a.ranges.map((r) => r.slice());
        if (a.note) p.note = a.note; else delete p.note;
        p.completed = a.completed;
        delete p.nonmatching_frame_ranges;
      });
    });
    return out;
  }

  function exportJson() {
    const data = buildExport();
    const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `block_${S.block}_frame_annotations_${S.annotator.replace(/[^\w.-]+/g, "_")}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    const left = S.ann.flat().filter((x) => !x.completed).length;
    $("save-status").textContent = left ? `Exported; ${left} prompt(s) still incomplete` : "Exported; all prompts complete";
  }

  // ---------------------------------------------------------------- wiring
  function wire() {
    document.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => step(+b.dataset.step)));
    $("btn-play").addEventListener("click", togglePlay);
    video.addEventListener("click", togglePlay);
    $("speed").addEventListener("change", () => { video.playbackRate = +$("speed").value; });
    $("slider").addEventListener("input", (e) => seekFrame(+e.target.value));

    const cv = $("timeline");
    let dragging = false;
    cv.addEventListener("pointerdown", (e) => { dragging = true; cv.setPointerCapture(e.pointerId); timelinePointer(e); });
    cv.addEventListener("pointermove", (e) => { if (dragging) timelinePointer(e); });
    cv.addEventListener("pointerup", () => { dragging = false; });
    window.addEventListener("resize", drawTimeline);
    if (window.matchMedia) window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", drawTimeline);

    $("btn-start").addEventListener("click", markStart);
    $("btn-end").addEventListener("click", markEnd);
    $("btn-cancel").addEventListener("click", cancelPending);
    $("btn-all").addEventListener("click", () => { S.pending = null; cur().ranges = [[0, S.N - 1]]; changed(); });
    $("btn-none").addEventListener("click", () => { S.pending = null; cur().ranges = []; changed(); });
    $("note").addEventListener("input", (e) => { cur().note = e.target.value; scheduleSave(); });
    $("btn-complete").addEventListener("click", () => {
      const c = cur();
      if (!coversAll(c.seen, S.N) || S.pending !== null) return;
      c.completed = true;
      scheduleSave();
      refreshSelects();
      render();
    });
    $("btn-next").addEventListener("click", () => {
      const n = firstIncomplete(S.vi, S.pi);
      if (n) loadItem(n.vi, n.pi); else $("status-text").textContent = "Every prompt in this block is complete. Export the JSON.";
    });
    $("btn-export").addEventListener("click", exportJson);

    document.addEventListener("keydown", (e) => {
      if ($("main").hidden) return;
      const t = e.target;
      if (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && t.type === "text") || t.tagName === "SELECT") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === " ") { e.preventDefault(); if (t.tagName === "BUTTON") t.blur(); togglePlay(); }
      else if (k === "ArrowRight") { e.preventDefault(); step(e.shiftKey ? 10 : 1); }
      else if (k === "ArrowLeft") { e.preventDefault(); step(e.shiftKey ? -10 : -1); }
      else if (k === "Home") { e.preventDefault(); seekFrame(0); }
      else if (k === "End") { e.preventDefault(); seekFrame(S.N - 1); }
      else if (k === "s" || k === "S") markStart();
      else if (k === "e" || k === "E") markEnd();
      else if (k === "Escape") cancelPending();
    });

    window.addEventListener("beforeunload", () => {
      if (!$("main").hidden) try { localStorage.setItem(storageKey(), JSON.stringify({ ann: S.ann, savedAt: Date.now() })); } catch (_) {}
    });
  }

  setupInputs();
  wire();
})();
