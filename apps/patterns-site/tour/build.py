"""Record the local Flows product and publish only a fully checked tour."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import voice

HERE = Path(__file__).resolve().parent
APP = HERE.parent
CDN = "https://cdn.jsdelivr.net/npm/@wllama/wllama@2.4.0/esm/"
ASSETS = {
    "index.min.js": (
        CDN + "index.min.js",
        "552e0b48704fe7d407ee4c9cf44177e34cbf46f78f63711cf65d7a3e3c6f5537",
    ),
    "wllama.wasm": (
        CDN + "single-thread/wllama.wasm",
        "aced0c759f668e17d618114b8688bf55b32289dbdbd08b6e3254b0bc75838ad5",
    ),
    "qwen.gguf": (
        "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf",
        "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
    ),
}


def digest(path):
    h = sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(cache, offline, assets):
    cache.mkdir(parents=True, exist_ok=True)
    for name, (url, expected) in assets.items():
        target = cache / name
        if not target.exists() and not offline:
            print("Downloading", name, flush=True)
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                staged = Path(tmp) / name
                subprocess.run(
                    [
                        "curl",
                        "--proto",
                        "=https",
                        "--proto-redir",
                        "=https",
                        "--retry",
                        "2",
                        "-fsSL",
                        url,
                        "-o",
                        staged,
                    ],
                    check=True,
                )
                if digest(staged) != expected:
                    raise RuntimeError(f"Invalid download {name}")
                staged.replace(target)
        if not target.is_file() or digest(target) != expected:
            raise RuntimeError(f"Missing or invalid pinned asset {target}")


def run(*args):
    print(*args, flush=True)
    subprocess.run(args, check=True)


def node(name, *args):
    run("node", HERE / name, *args)


def python(name, *args):
    run(sys.executable, HERE / name, *args)


def parallel(*jobs):
    with ThreadPoolExecutor(max_workers=4) as ex:
        for future in [ex.submit(job) for job in jobs]:
            future.result()


def capture():
    def editor():
        node("editor.cjs", "intro", "library", "build", "logic", "generate")
        node("extras.cjs", "files")

    def library():
        node("atlas.cjs")
        python("atlasgif.py")

    def extras():
        for chapter in ("mcp", "mobile", "export", "end"):
            node("extras.cjs", chapter)
        node("corners.cjs")
        for group in ("connect", "observe", "compare"):
            node("release.cjs", group)
        for group in ("children", "actions", "sourceedit"):
            node("new.cjs", group)

    def local():
        node("model.cjs")
        node("route.cjs")

    node("metadata.mjs")
    parallel(library, editor, extras, local, lambda: node("examples.cjs"))


def render():
    python("polish.py")
    python("voice.py")
    python("timeline.py")
    parallel(lambda: run("bash", HERE / "encode.sh"), lambda: python("render.py", "gif"))
    run(
        "ffmpeg",
        "-v",
        "error",
        "-xerror",
        "-i",
        "../Flows.mp4",
        "-map",
        "0:v",
        "-map",
        "0:a",
        "-f",
        "null",
        "-",
    )
    run(
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        "1",
        "-i",
        "../Flows.mp4",
        "-frames:v",
        "1",
        "-q:v",
        "2",
        "../Cover.jpg",
    )
    python("guide.py")
    node("guidecheck.cjs")
    python("verify.py")
    python("pack.py")


def source_hash():
    paths = [*APP.glob("*.mjs"), *(APP / "site").rglob("*"), *(APP / "live").rglob("*"), *HERE.glob("*")]
    files = sorted(p for p in paths if p.is_file() and p.name != "smithers-runtime.mjs")
    h = sha256()
    for path in files:
        h.update(path.relative_to(APP).as_posix().encode() + b"\0" + digest(path).encode())
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="New directory, outside the checkout")
    parser.add_argument("--cache", type=Path, default=Path.home() / "Library/Caches/smithers-flows-tour")
    parser.add_argument("--offline", action="store_true", help="Reject missing model assets")
    parser.add_argument("--runtime", type=Path, help="Existing smithers-runtime.mjs, skips bundling")
    parser.add_argument("--voice", default=voice.DEFAULT, help="kokoro:af_heart (default) or an installed macOS voice")
    options = parser.parse_args()
    dest = options.destination.resolve()
    if dest.exists() or APP.parents[1] in dest.parents:
        parser.error("Choose a new output directory outside the repository")
    if sys.platform != "darwin" or sys.flags.optimize:
        parser.error("Use macOS Python with assertions enabled")
    import PIL

    if PIL.__version__ != "11.3.0":
        parser.error("Install Pillow 11.3.0 in the active Python environment")
    neural = options.voice.startswith("kokoro:")
    if neural:
        from importlib.metadata import PackageNotFoundError, version

        try:
            if version("kokoro-onnx") != "0.4.7":
                parser.error("Install kokoro-onnx==0.4.7 for neural narration")
        except PackageNotFoundError:
            parser.error("Install kokoro-onnx==0.4.7 for neural narration")
    for command in ("ffmpeg", "ffprobe", "node", "curl", "git"):
        if not shutil.which(command):
            parser.error(f"{command} is required")
    if not neural and not any(
        line.startswith(options.voice + " ")
        for line in subprocess.check_output(["say", "-v", "?"], text=True).splitlines()
    ):
        parser.error(f"Install {options.voice} in Spoken Content or specify --voice")
    subprocess.run(
        [
            "node",
            "-e",
            """require('ws');require('playwright').chromium.launch({executablePath:process.env.TOUR_CHROMIUM}).then(b=>b.close())""",
        ],
        cwd=HERE,
        check=True,
    )
    runtime = options.runtime
    if not runtime:
        subprocess.run(["node", "build.mjs"], cwd=APP, check=True)
        runtime = APP / "site/smithers-runtime.mjs"
    runtime = runtime.resolve(strict=True)
    cache = options.cache.resolve()
    assets = ASSETS | voice.MODELS if neural else ASSETS
    fetch(cache, options.offline, assets)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=APP, text=True).strip()
    os.environ.update(
        TOUR_SRC=str(HERE),
        TOUR_VOICE=options.voice,
        TOUR_CACHE=str(cache),
        TOUR_COMMIT=commit,
        PYTHONDONTWRITEBYTECODE="1",
    )
    os.environ["PATH"] = str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"]
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tour-", dir=dest.parent) as tmp:
        folder = Path(tmp)
        work = folder / "work"
        for directory in ("clips", "examples", "patterns", "work/logs", "work/frames", "work/audio"):
            (folder / directory).mkdir(parents=True)
        for name in ASSETS:
            (work / name).symlink_to(cache / name)
        shutil.copyfile(HERE / "inventory.txt", work / "inventory.txt")
        shutil.copyfile(runtime, work / "runtime.mjs")
        (folder / "build.json").write_text(
            json.dumps(
                dict(
                    revision=commit,
                    source_sha256=source_hash(),
                    runtime_sha256=digest(runtime),
                    voice=options.voice,
                    assets={k: v[1] for k, v in assets.items()},
                ),
                indent=2,
            )
            + "\n"
        )
        old = Path.cwd()
        try:
            os.chdir(work)
            capture()
            render()
        finally:
            os.chdir(old)
        shutil.rmtree(work)
        folder.rename(dest)
    print(f'Open {dest / "index.html"}')


if __name__ == "__main__":
    main()
