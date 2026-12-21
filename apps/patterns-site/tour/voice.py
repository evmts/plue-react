"""Render English narration locally, with no remote speech service."""

from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile
import wave

DEFAULT = "kokoro:af_heart"
SPEED = 0.98
RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
MODELS = {
    "kokoro-v1.0.onnx": (RELEASE + "kokoro-v1.0.onnx", "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5"),
    "voices-v1.0.bin": (RELEASE + "voices-v1.0.bin", "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"),
}


def spoken(text):
    for original, reading in [
        ("MCP", "M C P"), ("API", "A-P-I"), ("JSON", "Jason"), ("UTC", "U T C"),
        ("URL", "U R L"), ("GitHub", "Git Hub"), ("TypeScript", "Type Script"),
        ("SKILL.md", "skill dot M D"), ("Qwen", "Kwen"), ("ZIP", "zip"),
        ("Ollama", "Oh llama"), ("Open A I", "Open AI"),
    ]:
        text = text.replace(original, reading)
    return text


def narrate(scenes, voice, cache):
    if not voice.startswith("kokoro:"):
        for scene in scenes:
            subprocess.run(["say", "-v", voice, "-r", "166", "-o", "audio/" + scene["key"] + ".aiff",
                            spoken(scene["speech"])], check=True)
        return

    import numpy as np
    from kokoro_onnx import Kokoro

    engine = None
    name = voice.split(":", 1)[1]
    folder = cache / "narration"
    folder.mkdir(exist_ok=True)
    for scene in scenes:
        text = spoken(scene["speech"])
        # Changing the model, voice, speed or spoken text invalidates this clip.
        key = sha256(json.dumps([MODELS, voice, SPEED, text]).encode()).hexdigest()
        output = folder / (key + ".wav")
        if not output.exists():
            if engine is None:
                engine = Kokoro(*(str(cache / file) for file in MODELS))
                if name not in engine.get_voices():
                    raise ValueError(f"Unknown Kokoro voice {name}")
            audio, rate = engine.create(text, voice=name, speed=SPEED, lang="en-us")
            if rate != 24000 or not audio.size or not np.isfinite(audio).all() or np.max(np.abs(audio)) < 0.01:
                raise ValueError(f"Invalid narration for {scene['key']}")
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                staged = Path(tmp) / output.name
                with wave.open(str(staged), "wb") as dest:
                    dest.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                    dest.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
                staged.replace(output)
        (Path("audio") / (scene["key"] + ".wav")).symlink_to(output)
        print("Narrated", scene["key"], flush=True)


if __name__ == "__main__":
    from timeline import read

    narrate(read(), os.environ["TOUR_VOICE"], Path(os.environ["TOUR_CACHE"]))
