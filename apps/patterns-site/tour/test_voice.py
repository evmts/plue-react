"""Offline narration checks. The full build exercises the pinned speech model."""

from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch
import wave

import numpy as np
import voice


class Narration(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        Path("audio").mkdir()
        self.cache = Path.cwd()
        self.scene = {"key": "first", "speech": "Connect MCP to GitHub."}

    def render(self, name, text=None, narrator=voice.DEFAULT):
        scene = dict(self.scene, key=name, speech=text or self.scene["speech"])
        voice.narrate([scene], narrator, self.cache)
        return Path("audio", name + ".wav")

    @patch("kokoro_onnx.Kokoro")
    def test_cache_follows_narrator_and_script(self, model):
        engine = model.return_value
        engine.get_voices.return_value = ["af_heart", "af_bella"]
        engine.create.return_value = (np.ones(24000) * 0.2, 24000)
        original = self.render("one")
        self.assertTrue(original.samefile(self.render("two")))
        self.assertFalse(original.samefile(self.render("three", "A different chapter.")))
        self.assertFalse(original.samefile(self.render("four", narrator="kokoro:af_bella")))
        self.assertEqual(engine.create.call_count, 3)
        with wave.open(str(original)) as clip:
            self.assertEqual((clip.getframerate(), clip.getnframes()), (24000, 24000))

    @patch("kokoro_onnx.Kokoro")
    def test_bad_audio_cannot_enter_cache(self, model):
        engine = model.return_value
        engine.get_voices.return_value = ["af_heart"]
        for sample in (0, np.nan):
            engine.create.return_value = (np.array([sample]), 24000)
            with self.assertRaises(ValueError):
                self.render("invalid")
        self.assertFalse(list(Path("narration").iterdir()))

    def test_artificial_intelligence_uses_letter_names(self):
        self.assertEqual(voice.spoken("On device AI. Open A I compatible."), "On device AI. Open AI compatible.")

    @patch("voice.subprocess.run")
    def test_system_voice_is_explicit(self, run):
        voice.narrate([self.scene], "Samantha", self.cache)
        self.assertEqual(run.call_args.args[0][:3], ["say", "-v", "Samantha"])
        self.assertEqual(run.call_args.args[0][-1], "Connect M C P to Git Hub.")


if __name__ == "__main__":
    unittest.main()
