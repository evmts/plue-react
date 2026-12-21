# Regenerate the Smithers Flows walkthrough

Run this from the repository root on a Mac with the prerequisites below. Choose a new destination on each run. The command records the current editor and ships a searchable guide, a narrated 1080p video with chapters and captions, a combined GIF, one GIF per chapter, one GIF per library card, example downloads and a ZIP.

```sh
python3 apps/patterns-site/tour/build.py "../Flows-tour-$(date +%Y%m%d-%H%M%S)"
```

Open `index.html` in the printed destination or play `Flows.mp4`. This is a fresh capture. It needs no previous recordings, screenshots, sign-in or project credentials. Expect several minutes for the full run. An error leaves the previous tour intact. Inspect the failing scene in the terminal before rerunning.

## One-time setup

Use a trusted checkout with its normal workspace dependencies installed, Node 24, macOS Python 3.12 with a virtual environment, Git, curl and FFmpeg with libx264 and ffprobe. The default narrator is Kokoro Heart. Speech synthesis runs locally. Timing and captions follow the new recording on every build.

```sh
pnpm exec playwright install chromium
python3 -m venv ../flows-tour-env
source ../flows-tour-env/bin/activate
python3 -m pip install Pillow==11.3.0 kokoro-onnx==0.4.7
```

Activate the environment again in a new terminal. Playwright uses its bundled Chromium by default. Set `TOUR_CHROMIUM` to a compatible executable to reuse an existing browser. The first run downloads about 850 MB of model, voice and inference assets. The build checks each SHA-256 digest before use. These files stay in `~/Library/Caches/smithers-flows-tour` unless overridden with `--cache`.

## Narration

The build uses [Kokoro ONNX model files v1.0](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0) and the `af_heart` voice at 0.98 speed. It caches clips by model, voice, speed and spoken text. Changing narration regenerates the affected clips. Delete the cache’s `narration` folder to regenerate every clip.

Choose another US English voice with `--voice kokoro:af_bella`. To opt into system speech, pass an installed macOS voice such as `--voice Samantha`. Only the system option skips the Kokoro download and dependency.

## Reuse an existing browser runtime

The default command runs the site's own build to refresh the catalog, program sources and browser runtime. When a trusted, compatible browser bundle already exists, skip that step with `--runtime`. After the model cache has been populated, this command works offline.

```sh
python3 apps/patterns-site/tour/build.py ../Flows-tour-offline \
  --runtime apps/patterns-site/site/smithers-runtime.mjs --offline
```

An offline capture still reads editor files from the checkout. Refresh the runtime and generated sources after changing engine code, catalog data or installed programs. The manifest records the base commit, source fingerprint, model digests, selected voice and runtime digest. For comparable runs, use a clean checkout and keep it unchanged during recording. Timing, session IDs, model results and rendered bytes can vary.

## What the recording verifies

- Chromium runs real editor interactions in fresh profiles. Waits are compressed and the renderer adds a pointer. Catalog capture opens each card and checks the Markdown round trip.
- The session client and editor share a local worker harness with the MCP browser suite. The walkthrough highlights a step, checks that takeover rejects an edit, resumes control, and leaves an approval to the person. Live connection details stay collapsed and masked.
- The local model and API adapter use pinned Qwen weights. If the routing example changes its answer, the recording fails so the narration cannot silently contradict the result. Cloud execution and saved-agent planning stop at setup. No paid run, GitHub write, real skill installation or deployment is required.
- The build checks media decoding, chapter titles and times, audio synchronization, subtitle presence, animated GIF frames, export contents, guide navigation, compact layout, local links and ZIP integrity before publishing the new directory.

## Update a scene

Edit the capture actions in `editor.cjs`, `extras.cjs`, `corners.cjs`, `model.cjs`, `route.cjs` or `examples.cjs`. Update the matching descriptions in `inventory.txt` and check the narration and timing overrides in `polish.py`. The chapter order lives in `timeline.py`. New library cards enter the atlas automatically. A new installed program also needs a hands-on example, which the final verification enforces.
