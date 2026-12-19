"""Frozen take trials use only the source recording and source transcript."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prepare_take_pairs import prepare, scarlet
from take_listening import prepare as prepare_requests


class PrepareTakePairsTests(unittest.TestCase):
    def test_audio_windows_use_the_selected_stream(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "two-tracks.mka"
            ffmpeg = os.environ.get("SCARLET_FFMPEG") or os.environ.get("FFMPEG_PATH") or "ffmpeg"
            subprocess.run([ffmpeg, "-v", "error", "-nostdin",
                            "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1",
                            "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=16000:duration=1",
                            "-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le", str(source)], check=True)
            for stream in (0, 1):
                with self.subTest(stream=stream):
                    output = root / f"track-{stream}.wav"
                    scarlet("audio", {"source": str(source), "stream": stream,
                                      "windows": [{"path": str(output), "from": 0, "to": 1}]})
                    with wave.open(str(output), "rb") as wav:
                        self.assertEqual(wav.getnframes(), 16000)
                        self.assertEqual(any(wav.readframes(wav.getnframes())), stream == 1)

    def test_rejects_foreign_evidence_and_duplicate_recording_bytes_across_splits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first, copy = root / "first.wav", root / "copy.wav"
            first.write_bytes(b"same recording")
            copy.write_bytes(first.read_bytes())
            path = root / "words.json"
            evidence = dict(duration=1, words=[dict(text="hello", start=.1, end=.5)])
            path.write_text(json.dumps(dict(evidence, sourceSha256="b" * 64)))
            with patch("prepare_take_pairs.scarlet", return_value=[]) as finder:
                with self.assertRaisesRegex(ValueError, "source recordings"):
                    prepare([("one", "dev", first, path)], root / "foreign")
                finder.assert_not_called()
                path.write_text(json.dumps(evidence))
                with self.assertRaisesRegex(ValueError, "across the study splits"):
                    prepare([("one", "dev", first, path), ("two", "holdout", copy, path)], root / "pairs")
                self.assertFalse((root / "pairs").exists())

    def test_source_only_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "recording.wav"
            with wave.open(str(media), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                wav.writeframes(bytes(16000 * 2 * 12))
            # An immediate restart, with six long continuation words on its second delivery.
            tokens = "start goes right goes right through all six of those words today".split()
            starts = [0, .22, .5, .79, 1.0, 1.4, 2.0, 4.0, 6.0, 8.0, 10.0, 11.0]
            words = [dict(text=t, start=s, end=s + .2) for t, s in zip(tokens, starts)]
            evidence = root / "source.json"
            evidence.write_text(json.dumps(dict(duration=12, words=words)))
            episodes = [("clip", "unseen", media, evidence)]
            out = root / "pairs"
            self.assertEqual(prepare(episodes, out), 1)
            recording, = json.loads((out / "cases.json").read_bytes())["recordings"]
            trial, = json.loads((out / "cases.json").read_bytes())["trials"]
            self.assertEqual((recording["finderPairs"], trial["split"], recording["audioStream"]), (1, "unseen", 0))
            self.assertEqual(trial["occurrences"], [[1, 2], [3, 4]])
            self.assertEqual({o["action"]: o["remove"] for o in trial["options"]},
                             {"first": [[3, 4]], "second": [[1, 2]], "both": []})
            earlier, later = trial["windows"]
            self.assertEqual((earlier["from"], earlier["to"], earlier["transcript"]), (.2, .79, "goes right"))
            self.assertEqual((later["from"], later["to"]), (.7, 8.7))
            guide = root / "guide.md"
            guide.write_text("Keep the complete thought.")
            self.assertEqual(prepare_requests(out / "cases.json", [guide], root / "batch", seed=11), 4)
            with self.assertRaisesRegex(ValueError, "new output directory"):
                prepare(episodes, out)

    def test_words_sharing_a_start_or_an_end_are_told_apart_by_what_was_said(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "recording.wav"
            with wave.open(str(media), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                wav.writeframes(bytes(16000 * 2 * 4))
            tokens = "so goes right goes right through the middle".split()
            # A transcript can hold a word of no length, which starts with the word after it.
            ties = {"one saying": {1: (.75, .75)}, "both sayings": {1: (.75, .75), 3: (1.25, 1.25)},
                    "the words around them": {0: (.5, .5), 5: (1.45, 1.45)}}
            for name, tied in ties.items():
                with self.subTest(name):
                    times = {**{i: (.25 * (i + 1), .25 * (i + 1) + .2) for i in range(len(tokens))}, **tied}
                    evidence = root / "source.json"
                    evidence.write_text(json.dumps(dict(duration=4, words=[
                        dict(text=t, start=times[i][0], end=times[i][1]) for i, t in enumerate(tokens)])))
                    out = root / name.replace(" ", "-")
                    self.assertEqual(prepare([("clip", "unseen", media, evidence)], out), 1)
                    trial, = json.loads((out / "cases.json").read_bytes())["trials"]
                    self.assertEqual((trial["phrase"], trial["occurrences"]), ("goes right", [[1, 2], [3, 4]]))


if __name__ == "__main__":
    unittest.main()
