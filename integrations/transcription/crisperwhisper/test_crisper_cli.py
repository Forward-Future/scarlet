from contextlib import ExitStack, nullcontext, redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import select
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace

from crisper_cli import (Piece, Word, accelerate_engine, forget_recognizer, lean_greedy,
                         lean_loop_allowed, preferred_device, quiet_threshold_db,
                         recognize_locally, recognizer_on, reconcile, restore_times, save_json, sounding_pieces,
                         whisper_json)
import crisper_cli

try:
    import numpy
except ImportError:
    numpy = None


def stamp(word, start, end):
    return SimpleNamespace(word=word, start=start, end=end)


class Row:
    """The few things a tensor does in `lean_greedy`, on nested lists."""

    def __init__(self, data):
        self.data = data

    @property
    def shape(self):
        shape, data = [], self.data
        while isinstance(data, list):
            shape.append(len(data))
            data = data[0]
        return tuple(shape)

    def __len__(self): return len(self.data)
    def __int__(self): return int(self.data[0])
    def __add__(self, n): return Row([v + n for v in self.data])
    def __setitem__(self, i, value): self.data[i] = value
    def tolist(self): return self.data
    def clone(self): return Row(list(self.data))
    def to(self, _where): return self
    def argmax(self, _dim): return Row([row.index(max(row)) for row in self.data])
    def masked_fill(self, mask, value): return Row([[value if m else v for v, m in zip(row, mask.data)] for row in self.data])

    def __getitem__(self, at):
        if isinstance(at, (int, slice)):
            return Row(self.data[at])
        if at[1] is None:
            return Row([[v] for v in self.data])
        return Row([row[at[1]] for row in self.data])


class LeanTorch:
    bool = float32 = long = None
    no_grad = staticmethod(nullcontext)
    tensor = staticmethod(lambda data, device=None, dtype=None: Row(data))
    arange = staticmethod(lambda n, device=None: Row(list(range(n))))
    zeros = staticmethod(lambda n, dtype=None: Row([False] * n))


def steps(*runs):
    """20 ms quiet flags from (seconds, quiet) runs."""
    return [quiet for seconds, quiet in runs for _ in range(round(seconds / 0.02))]


class AdapterTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "darwin", "macOS model admission")
    def test_admits_two_decoders_and_waits_for_memory_before_loading_a_third(self):
        with TemporaryDirectory() as directory:
            home = Path(directory)
            wav = home / "input.wav"
            wav.touch()
            memory = home / "memory"

            def set_memory(pressure, anonymous_pages):
                pending = memory.with_suffix(".next")
                pending.write_text(f"{pressure} {anonymous_pages}")
                pending.replace(memory)

            set_memory(1, 1000000)
            adapter = Path(__file__).with_name("crisper_cli.py")
            driver = """
from pathlib import Path
import runpy
import subprocess
import sys
from types import SimpleNamespace

memory = Path(sys.argv[1])
physical_gib = int(sys.argv[2])
def system_memory(command, **kwargs):
    if command[-1] == "hw.memsize":
        return str(physical_gib * 1024**3)
    if command[-1] == "kern.memorystatus_vm_pressure_level":
        return memory.read_text().split()[0]
    if command == ["/usr/bin/vm_stat"]:
        anonymous = memory.read_text().split()[1]
        return f"Anonymous pages: {anonymous}.\\nPages wired down: 500000.\\nPages occupied by compressor: 0.\\n"
    raise AssertionError(command)

def start_model(threads):
    print("model runtime started", flush=True)
    sys.stdin.readline()

subprocess.check_output = system_memory
sys.modules["torch"] = SimpleNamespace(set_num_threads=start_model, set_num_interop_threads=lambda n: None)
sys.modules["crisperwhisper.audio"] = SimpleNamespace(load_audio=lambda path: [])
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""

            def read_line(pipe):
                self.assertTrue(select.select([pipe], [], [], 5)[0], "Timed out waiting for the decoder")
                return pipe.readline().strip()

            with ExitStack() as workers:
                def start(library, physical_gib=96):
                    model = home / library / "model/model.safetensors"
                    model.parent.mkdir(parents=True)
                    model.touch()
                    output = model.parent / "words"
                    decoder = workers.enter_context(subprocess.Popen(
                        [sys.executable, "-I", "-B", "-c", driver, str(memory), str(physical_gib), str(adapter),
                         "-m", str(model), "-f", str(wav), "-ojf", "-of", str(output)],
                        env={**os.environ, "HOME": directory}, stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True))
                    workers.callback(lambda: decoder.kill() if decoder.poll() is None else None)
                    return decoder, output.with_suffix(".json")

                first, first_output = start("first-library")
                self.assertEqual(read_line(first.stdout), "model runtime started")
                second, _ = start("second-library")
                self.assertEqual(read_line(second.stdout), "model runtime started")
                third, third_output = start("third-library")
                self.assertIn("waiting for memory", read_line(third.stderr))
                self.assertFalse(select.select([third.stdout], [], [], 0)[0])

                set_memory(2, 1000000)
                first.communicate(input="\n", timeout=5)
                self.assertEqual(first.returncode, 0)
                self.assertTrue(first_output.exists())
                self.assertFalse(select.select([third.stdout], [], [], 1.5)[0])
                self.assertFalse(third_output.exists())

                set_memory(1, (71 * 1024**3) // os.sysconf("SC_PAGE_SIZE"))
                self.assertFalse(select.select([third.stdout], [], [], 1.5)[0])

                set_memory(1, 1000000)
                self.assertEqual(read_line(third.stdout), "model runtime started")
                third.communicate(input="\n", timeout=5)
                self.assertEqual(third.returncode, 0)
                self.assertTrue(third_output.exists())

                small, small_output = start("small-mac-library", physical_gib=16)
                stdout, stderr = small.communicate(timeout=5)
                self.assertEqual(small.returncode, 1)
                self.assertIn("Choose bundled Whisper", stderr)
                self.assertFalse(stdout)
                self.assertFalse(small_output.exists())

    def test_device_follows_the_available_torch_backends(self):
        for mps, cuda, expected in [(True, False, "mps"), (False, True, "cuda"), (False, False, "cpu")]:
            with self.subTest(mps=mps, cuda=cuda):
                torch = Mock()
                torch.backends.mps.is_available.return_value = mps
                torch.cuda.is_available.return_value = cuda
                self.assertEqual(preferred_device(torch), expected)

    @patch("crisper_cli.recognize")
    def test_keeps_a_successful_gpu_result(self, recognize):
        torch = Mock()
        torch.backends.mps.is_available.return_value = True
        args = (object(), Path("model"), Path("cache"), "auto")
        result = recognize_locally(*args, torch, True)
        self.assertIs(result, recognize.return_value)
        recognize.assert_called_once_with(*args, "mps")

    @patch("crisper_cli.recognize")
    def test_restarts_recognition_on_cpu_after_an_unsupported_gpu_operation(self, recognize):
        torch = Mock()
        torch.backends.mps.is_available.return_value = True
        args = (object(), Path("model"), Path("cache"), "auto")
        expected = object()
        recognize.side_effect = [NotImplementedError("missing GPU operation"), expected]
        log = StringIO()
        with redirect_stderr(log):
            self.assertIs(recognize_locally(*args, torch, True), expected)
        torch.mps.empty_cache.assert_called_once_with()
        self.assertEqual([call.args for call in recognize.call_args_list], [(*args, "mps"), (*args, "cpu")])
        self.assertIn("crisperwhisper fallback = mps", log.getvalue().splitlines())
        self.assertIn("progress = 0%", log.getvalue().splitlines())

    @patch("crisper_cli.recognize")
    def test_retries_an_unsupported_mps_dtype_without_progress_when_quiet(self, recognize):
        torch = Mock()
        torch.backends.mps.is_available.return_value = True
        recognize.side_effect = [TypeError("Cannot convert the MPS tensor"), "recognized"]
        log = StringIO()
        with redirect_stderr(log):
            result = recognize_locally([], Path("model"), Path("cache"), "en", torch, False)
        self.assertEqual(result, "recognized")
        self.assertNotIn("progress =", log.getvalue())

    @patch("crisper_cli.recognize")
    def test_reports_a_cpu_failure_without_repeating_it(self, recognize):
        torch = Mock()
        torch.backends.mps.is_available.return_value = False
        torch.cuda.is_available.return_value = False
        recognize.side_effect = RuntimeError("out of memory")
        with self.assertRaisesRegex(RuntimeError, "out of memory"):
            recognize_locally([], Path("model"), Path("cache"), "en", torch, False)
        self.assertEqual(recognize.call_count, 1)

    def test_keeps_native_times_and_fills_a_gap_in_the_timestamp_stream(self):
        timed = [stamp("swim", 0, .2), stamp("swim", .2, .4), stamp("[UH]", .4, .6),
                 stamp("[breath]", .6, .8), stamp("balloon", 1.4, 1.8)]
        words = reconcile("swim swim [UH] [breath] green striped balloon.", timed, 2)
        self.assertEqual([w.text for w in words], ["swim", "swim", "uh", "green", "striped", "balloon."])
        self.assertEqual([(w.start, w.end, w.estimated) for w in words],
                         [(0, 200, False), (200, 400, False), (400, 600, False),
                          (600, 1000, True), (1000, 1400, True), (1400, 1800, False)])
        segment = whisper_json("en", words)["transcription"][0]
        self.assertTrue(all(token["text"].startswith(" ") for token in segment["tokens"]))
        self.assertEqual(segment["offsets"], {"from": 0, "to": 1800})

    def test_skips_acoustic_tags_and_keeps_unaligned_spoken_words(self):
        self.assertEqual(reconcile("[laughter] [breath].", [stamp("[laughter]", 0, .1)], .7), [])
        self.assertEqual([w.text for w in reconcile("[UM] [cough] p- paint", [], 1)], ["um", "p-", "paint"])

    def test_spaceless_language_keeps_native_boundaries_and_surface_punctuation(self):
        timed = [stamp("東京", .1, .4), stamp("です", .6, .9)]
        words = reconcile("東京、です。", timed, 1, "ja")
        self.assertEqual([(w.text, w.start, w.end, w.estimated) for w in words],
                         [("東京、", 100, 400, False), ("です。", 600, 900, False)])
        segment = whisper_json("ja", words)["transcription"][0]
        self.assertEqual(segment["text"], "東京、です。")
        self.assertEqual([token["text"] for token in segment["tokens"]], [" 東京、", " です。"])

    def test_spaceless_language_interpolates_only_missing_surface_text(self):
        timed = [stamp("你好", 0, .3), stamp("世界", .6, .8), stamp("ok", .9, 1)]
        words = reconcile("你好新世界 ok!", timed, 1, "zh")
        self.assertEqual([(w.text, w.start, w.end, w.estimated) for w in words],
                         [("你好", 0, 300, False), ("新", 300, 600, True),
                          ("世界", 600, 800, False), ("ok!", 900, 1000, False)])
        self.assertEqual(whisper_json("zh", words)["transcription"][0]["text"], "你好新世界 ok!")

    def test_clamps_overlapping_and_out_of_bounds_timestamps(self):
        timed = [stamp("blue", -.1, .2), stamp("sky", .16, .7)]
        words = reconcile("blue bright sky", timed, .6)
        self.assertEqual([(w.start, w.end) for w in words], [(0, 160), (160, 160), (160, 600)])

    def test_omits_an_unobservable_suffix_at_eof_and_keeps_the_clipped_word(self):
        timed = [stamp("kite", .1, .4), stamp("flo-", .4, .8),
                 stamp("over", .8, .8), stamp("land", .82, 1.1)]
        words = reconcile("kite bright flo- over land too", timed, .8)
        self.assertEqual([(w.text, w.start, w.end) for w in words],
                         [("kite", 100, 400), ("bright", 400, 400), ("flo-", 400, 800)])

    def test_keeps_a_partial_word_inside_the_last_millisecond(self):
        words = reconcile("a half", [stamp("a", .75, .81), stamp("half", .8, .81)], .80025)
        self.assertEqual([(w.text, w.start, w.end) for w in words],
                         [("a", 750, 800), ("half", 800, 800.25)])

    def test_writes_only_the_path_scarlet_cleans_on_cancellation(self):
        with TemporaryDirectory() as directory:
            prefix = Path(directory) / "transcription"
            save_json({"words": ["空"]}, prefix)
            with self.assertRaises(ValueError):
                save_json({"invalid": float("nan")}, prefix)
            self.assertEqual(list(prefix.parent.iterdir()), [prefix.with_suffix(".json")])
            self.assertEqual(json.loads(prefix.with_suffix(".json").read_text(encoding="utf-8")), {"words": ["空"]})

    def test_names_no_language_for_audio_it_had_nothing_to_read_in(self):
        self.assertEqual(whisper_json("auto", []), {"result": {}, "transcription": []})
        self.assertEqual(whisper_json("en", [])["result"], {"language": "en"})

    def test_shortens_long_quiet_to_half_a_second_beside_sound_and_reads_pauses_as_they_are(self):
        quiet = steps((3, True), (4, False), (1.5, True), (2, False), (10, True), (3, False), (2.5, True))
        pieces = sounding_pieces(quiet, 26)
        # The quiet at the start and end has sound on one side only; the 1.5 s pause stays whole.
        self.assertEqual([(round(p.source, 6), round(p.at, 6), round(p.length, 6)) for p in pieces],
                         [(2.5, 0, 8.5), (20.0, 8.5, 4.0)])
        self.assertEqual([(p.source, p.at, p.length) for p in sounding_pieces(steps((1, True), (3, False), (1.9, True)), 5.9)],
                         [(0.0, 0.0, 5.9)])
        self.assertEqual(sounding_pieces(steps((4, True)), 4), [])
        self.assertEqual(sounding_pieces([], 0), [])

    def test_puts_words_back_on_the_recordings_clock_inside_the_piece_they_start_in(self):
        pieces = [Piece(2.5, 0, 8.5), Piece(20.0, 8.5, 4.0)]
        words = restore_times([Word("a", 100, 400), Word("b", 8600, 8900), Word("c", 8400, 8700)], pieces)
        self.assertEqual([(w.text, round(w.start, 6), round(w.end, 6)) for w in words],
                         [("a", 2600, 2900), ("b", 20100, 20400), ("c", 10900, 11000)])

    @unittest.skipUnless(numpy, "numpy measures the levels")
    def test_counts_audio_under_minus_60_dbfs_as_quiet_in_20_ms_steps(self):
        pcm = numpy.concatenate([numpy.zeros(16000), numpy.full(16000, .1), numpy.full(8000, .0005), numpy.full(100, .1)])
        quiet = crisper_cli.quiet_steps(pcm)
        self.assertEqual(quiet, [True] * 50 + [False] * 50 + [True] * 25 + [False])

    @unittest.skipUnless(numpy, "numpy measures the levels")
    def test_adaptive_quiet_gate_skips_ungated_room_tone_and_bridges_noise_jitter(self):
        # Ungated mic: -54 dBFS room tone (amplitude ~0.002) with a 40 ms jitter spike at -49 dBFS (~0.0035)
        # surrounded by quiet, plus -20 dBFS speech (amplitude 0.1).
        room = numpy.full(16000 * 3, 0.002, dtype=numpy.float32)
        jitter = numpy.full(640, 0.0035, dtype=numpy.float32)  # 40 ms, within 6 dB of ceiling
        loud_blip = numpy.full(320, 0.05, dtype=numpy.float32)  # 20 ms, > 6 dB above ceiling -> must stay sounding
        speech = numpy.full(16000 * 2, 0.1, dtype=numpy.float32)
        pcm = numpy.concatenate([room, jitter, room, speech, room, loud_blip, room])
        quiet = crisper_cli.quiet_steps(pcm)
        pieces = sounding_pieces(quiet, len(pcm) / 16000)
        # First 6.04 s of room tone + jitter collapses into one long quiet (only 0.5 s kept before speech).
        self.assertGreater(pieces[0].source, 5.4)
        # The loud 20 ms blip between the last two room stretches is NOT bridged away.
        self.assertEqual(len(pieces), 2)

    @unittest.skipUnless(numpy, "numpy measures the levels")
    def test_adaptive_quiet_gate_never_clips_continuous_or_whisper_only_audio(self):
        # Continuous loud speech (narrow SNR between p2 and p95) stays at -60 dBFS.
        continuous = numpy.concatenate([numpy.full(16000, 0.03), numpy.full(16000, 0.1)]).astype(numpy.float32)
        self.assertEqual(quiet_threshold_db(numpy.array([-30.0] * 50 + [-20.0] * 50)), -60.0)
        self.assertEqual(crisper_cli.quiet_steps(continuous), [False] * 100)
        # Whisper-only audio (low SNR) stays at -60 dBFS.
        whisper_only = numpy.concatenate([numpy.full(16000, 0.002), numpy.full(16000, 0.005)]).astype(numpy.float32)
        self.assertEqual(crisper_cli.quiet_steps(whisper_only), [False] * 100)

    def test_accelerate_engine_skips_unrecognized_engines_safely(self):
        self.assertFalse(accelerate_engine(None))
        self.assertFalse(accelerate_engine(SimpleNamespace(device="cpu")))

    def test_accelerate_engine_uses_sdpa_caches_encoder_and_captures_cross_attn_in_one_pass(self):
        # Fake torch / transformers / crisperwhisper primitives to verify SDPA + encoder cache + eager TF restore.
        attn_history = []
        encode_calls = []
        generate_calls = []
        decoder_calls = []

        class FakeTensor:
            def __init__(self, data):
                self.data = data
                self.device = "fake"

            @property
            def shape(self):
                if isinstance(self.data, list) and self.data and isinstance(self.data[0], list):
                    return (len(self.data), len(self.data[0]))
                return (len(self.data),)

            def tolist(self):
                return self.data

            def to(self, *args, **kwargs):
                return self

            def detach(self):
                return self

            def cpu(self):
                return self

            def numpy(self):
                return self

            def astype(self, _dtype):
                return self.data

            def __getitem__(self, idx):
                return FakeTensor(self.data[idx]) if isinstance(idx, int) else self

            def __iadd__(self, other):
                rhs = other.data if isinstance(other, FakeTensor) else other
                self.data = [[a + b for a, b in zip(r1, r2)] for r1, r2 in zip(self.data, rhs)]
                return self

            def __itruediv__(self, val):
                self.data = [[x / val for x in r] for r in self.data]
                return self

        class FakeNoGrad:
            def __enter__(self): return self
            def __exit__(self, *args): return False

        class FakeNP:
            float32 = "float32"
            @staticmethod
            def zeros(shape, dtype=None): return shape

        class FakeTorch:
            long = "long"
            float32 = "float32"
            nn = SimpleNamespace(functional=SimpleNamespace(scaled_dot_product_attention=object()))
            no_grad = staticmethod(FakeNoGrad)
            @staticmethod
            def tensor(data, device=None, dtype=None): return FakeTensor(data)
            @staticmethod
            def zeros(shape, dtype=None, device=None):
                return FakeTensor([[0.0] * shape[1] for _ in range(shape[0])])

        class FakeBaseModelOutput:
            def __init__(self, last_hidden_state):
                self.last_hidden_state = last_hidden_state

        cfg = SimpleNamespace(_attn_implementation="eager")

        def fake_encoder(features):
            encode_calls.append((features, cfg._attn_implementation))
            return SimpleNamespace(last_hidden_state=("encoded", features))

        def fake_decoder(input_ids, encoder_hidden_states, output_attentions=False, use_cache=False):
            decoder_calls.append((cfg._attn_implementation, output_attentions, use_cache, input_ids.data, encoder_hidden_states))
            if encoder_hidden_states == ("encoded", "boom"):
                raise RuntimeError("decoder failed")
            # layer 0, batch 0, head 0: [L_in=3, F_enc=2] -> slice [1:3] gives [[1.0, 2.0], [3.0, 4.0]]
            class CrossLayer:
                shape = (1, 1, 3, 2)
                def __getitem__(self, idx):
                    return FakeTensor([[1.0, 2.0], [3.0, 4.0]])
            return SimpleNamespace(cross_attentions=(CrossLayer(),), last_hidden_state=FakeTensor([[0.0]]))

        def fake_generate(**kwargs):
            generate_calls.append((cfg._attn_implementation, kwargs.get("output_attentions"), kwargs["encoder_outputs"].last_hidden_state))
            seq = FakeTensor([[10, 11, 20, 21]])
            return SimpleNamespace(sequences=seq) if kwargs.get("return_dict_in_generate") else seq

        model = SimpleNamespace(
            config=cfg,
            model=SimpleNamespace(config=cfg, encoder=fake_encoder, decoder=fake_decoder),
            proj_out=lambda x: x,
            generate=fake_generate,
        )
        engine = SimpleNamespace(
            model=model,
            device="fake",
            eot_id=99,
            _resolve_suppress=lambda s: s or [],
            _resolved_alignment_heads=lambda: [(0, 0)],
            _run_generate=lambda *a, **kw: None,
            _run_generate_with_attention=lambda *a, **kw: None,
            _cross_attention_rows=lambda *a, **kw: None,
            eot_probability=lambda *a, **kw: None,
            greedy_stops_and_decode=lambda *a, **kw: None,
        )
        fake_mods = {
            "numpy": FakeNP,
            "torch": FakeTorch,
            "transformers": SimpleNamespace(LogitsProcessorList=list),
            "transformers.modeling_outputs": SimpleNamespace(BaseModelOutput=FakeBaseModelOutput),
            "crisperwhisper.transformers_engine": SimpleNamespace(_EotGate=Mock(), _FirstStepBan=Mock()),
        }
        with patch.dict(sys.modules, fake_mods):
            self.assertTrue(accelerate_engine(engine))
            self.assertEqual(cfg._attn_implementation, "sdpa")
            feat1 = object()
            gen_ids, attn = engine._run_generate_with_attention(feat1, [10, 11], 64)
            self.assertEqual(gen_ids, [20, 21])
            self.assertEqual(attn, [[1.0, 2.0], [3.0, 4.0]])
            # A second call on the same features tensor reuses the cached encoder output.
            self.assertEqual(engine._run_generate(feat1, [10, 11], 64), [20, 21])
            self.assertEqual(len(encode_calls), 1)
            self.assertEqual(encode_calls[0][1], "sdpa")
            self.assertEqual([(impl, out_attn) for impl, out_attn, _ in generate_calls], [("sdpa", None), ("sdpa", None)])
            self.assertEqual([(impl, out_attn, use_cache, ids) for impl, out_attn, use_cache, ids, _ in decoder_calls],
                             [("eager", True, False, [[10, 11, 20]])])
            self.assertEqual(cfg._attn_implementation, "sdpa")
            # Clearing cache forces re-encoding; an error during eager decoder pass still restores sdpa.
            engine._clear_encoder_cache()
            with self.assertRaisesRegex(RuntimeError, "decoder failed"):
                engine._cross_attention_rows("boom", [10, 11], [20, 21])
            self.assertEqual(cfg._attn_implementation, "sdpa")

    def lean_engine(self, scores, vocab=8, limit=20):
        """An engine whose decoder gives `scores[n]` at the nth step, with the calls it got."""
        calls = []

        def decoder(**kwargs):
            calls.append(kwargs)
            return SimpleNamespace(last_hidden_state=Row([kwargs["input_ids"].data[0]]), past_key_values=f"cache {len(calls)}")

        def proj_out(hidden):
            # Only the last position's scores matter. The others would choose token 7.
            return Row([[[0] * (vocab - 1) + [99]] * (len(hidden.data[0]) - 1) + [scores[len(calls) - 1]]])

        config = SimpleNamespace(vocab_size=vocab, max_target_positions=limit)
        model = SimpleNamespace(config=config, model=SimpleNamespace(decoder=decoder), proj_out=proj_out, training=False,
                                generation_config=SimpleNamespace(to_diff_dict=lambda: {"eos_token_id": 5, "suppress_tokens": [1]}))
        return SimpleNamespace(model=model, eot_id=5, device=SimpleNamespace(type="mps")), calls

    def test_lean_loop_takes_the_best_allowed_token_until_the_end_token(self):
        engine, calls = self.lean_engine([[0, 9, 8, 7, 0, 0, 0, 0], [0, 9, 8, 7, 0, 0, 0, 0], [0, 9, 3, 3, 0, 8, 0, 0]])
        # Token 1 is never allowed, and token 2 only not as the first.
        self.assertEqual(lean_greedy(LeanTorch, engine, "heard", [6, 4], 10, {2}, [1]), [3, 2, 5])
        self.assertEqual([(c["input_ids"].data, c["cache_position"].data, c["past_key_values"]) for c in calls],
                         [([[6, 4]], [0, 1], None), ([[3]], [2], "cache 1"), ([[2]], [3], "cache 2")])
        self.assertTrue(all(c["encoder_hidden_states"] == "heard" and c["use_cache"] is True for c in calls))

    def test_lean_loop_stops_at_the_token_limit_and_takes_the_first_of_equal_scores(self):
        engine, calls = self.lean_engine([[0, 0, 4, 4, 0, 0, 0, 0]] * 9)
        self.assertEqual(lean_greedy(LeanTorch, engine, "heard", [6], 3, None, []), [2, 2, 2])
        self.assertEqual(len(calls), 3)

    def test_lean_loop_refuses_what_it_does_not_know(self):
        engine, calls = self.lean_engine([[0] * 8] * 9)
        with self.assertRaises(ValueError):
            lean_greedy(LeanTorch, engine, "heard", [6] * 11, 10, None, [])
        with self.assertRaises(IndexError):
            lean_greedy(LeanTorch, engine, "heard", [6], 3, None, [8])
        self.assertEqual(calls, [])
        engine.model.proj_out = lambda _hidden: Row([[[0] * 9]])
        with self.assertRaisesRegex(RuntimeError, "another shape"):
            lean_greedy(LeanTorch, engine, "heard", [6], 3, None, [])

    def test_lean_loop_runs_only_where_it_was_compared(self):
        engine, _ = self.lean_engine([])
        versions = dict(crisper_cli.LEAN_LOOP_VERSIONS)
        with patch.object(crisper_cli.metadata, "version", lambda name: versions[name]), \
             patch.object(crisper_cli.sys, "platform", "darwin"), patch.dict(os.environ):
            os.environ.pop("SCARLET_CRISPER_LIBRARY_LOOP", None)
            self.assertTrue(lean_loop_allowed(engine))
            with patch.dict(os.environ, SCARLET_CRISPER_LIBRARY_LOOP="1"):
                self.assertFalse(lean_loop_allowed(engine))
            for platform in ("win32", "linux"):
                with patch.object(crisper_cli.sys, "platform", platform):
                    self.assertFalse(lean_loop_allowed(engine))
            for device in ("cpu", "cuda"):
                engine.device.type = device
                self.assertFalse(lean_loop_allowed(engine))
            engine.device.type = "mps"
            for name, version in crisper_cli.LEAN_LOOP_VERSIONS.items():
                versions[name] = version + ".1"
                self.assertFalse(lean_loop_allowed(engine))
                versions[name] = version
            for settings in ({"eos_token_id": 5, "repetition_penalty": 1.1}, {"eos_token_id": 6}, {"eos_token_id": [5, 6]},
                             {"eos_token_id": 5, "return_timestamps": True}, {"eos_token_id": 5, "begin_suppress_tokens": [5]}):
                engine.model.generation_config.to_diff_dict = lambda settings=settings: settings
                self.assertFalse(lean_loop_allowed(engine))
        with patch.object(crisper_cli.metadata, "version", side_effect=crisper_cli.metadata.PackageNotFoundError):
            self.assertFalse(lean_loop_allowed(engine))

    def test_decodes_with_the_librarys_loop_for_good_once_the_lean_one_fails(self):
        generated, lean = [], Mock(side_effect=[[20, 99], RuntimeError("MPS backend out of memory\nmore"), [7]])
        cfg = SimpleNamespace(_attn_implementation="eager")
        decoder = Mock(return_value=SimpleNamespace(cross_attentions=[SimpleNamespace(shape=(1, 1, 2, 2))]))

        def generate(**kwargs):
            generated.append(kwargs["max_new_tokens"])
            return SimpleNamespace(sequences=Row([[10, 20, 99]]))

        model = SimpleNamespace(config=cfg, proj_out=None, generate=generate, model=SimpleNamespace(
            config=cfg, encoder=lambda features: SimpleNamespace(last_hidden_state=("encoded", features)), decoder=decoder))
        engine = SimpleNamespace(model=model, device="mps", eot_id=99, _resolve_suppress=lambda s: s or [1],
                                 _resolved_alignment_heads=lambda: [], **{name: None for name in (
                                     "_run_generate", "_run_generate_with_attention", "_cross_attention_rows",
                                     "eot_probability", "greedy_stops_and_decode")})
        torch = Mock(no_grad=LeanTorch.no_grad, tensor=LeanTorch.tensor)
        torch.zeros.return_value = Mock(**{"__itruediv__": lambda self, _n: self}, spec=["__itruediv__", "detach"])
        torch.zeros.return_value.detach.return_value.cpu.return_value.numpy.return_value.astype.return_value = "times"
        mods = {"numpy": Mock(), "torch": torch, "transformers": SimpleNamespace(LogitsProcessorList=list),
                "transformers.modeling_outputs": SimpleNamespace(BaseModelOutput=lambda last_hidden_state: SimpleNamespace(
                    last_hidden_state=last_hidden_state)),
                "crisperwhisper.transformers_engine": SimpleNamespace(_EotGate=Mock(), _FirstStepBan=Mock())}
        said = StringIO()
        with patch.dict(sys.modules, mods), patch("crisper_cli.lean_loop_allowed", return_value=True), \
             patch("crisper_cli.lean_greedy", lean), redirect_stderr(said):
            self.assertTrue(accelerate_engine(engine))
            self.assertEqual(engine._run_generate_with_attention("a", [10], 64, ban_first={3}), ([20, 99], "times"))
            self.assertEqual(lean.call_args.args[2:], (("encoded", "a"), [10], 64, {3}, [1]))
            self.assertEqual(generated, [])
            for _ in range(2):
                self.assertEqual(engine._run_generate_with_attention("a", [10], 64), ([20, 99], "times"))
        self.assertEqual((lean.call_count, generated), (2, [64, 64]))
        self.assertEqual(said.getvalue(), "crisperwhisper decoding with the library's loop: MPS backend out of memory\n")

    @unittest.skipUnless(numpy, "numpy measures the levels")
    @patch("crisper_cli.recognize_locally")
    def test_reads_only_the_sound_and_times_its_words_on_the_recording(self, recognize):
        pcm = numpy.concatenate([numpy.zeros(5 * 16000), numpy.full(2 * 16000, .1), numpy.zeros(6 * 16000),
                                 numpy.full(16000, .1)]).astype(numpy.float32)
        heard = []

        def read(audio, *args):
            heard.append(len(audio))
            return SimpleNamespace(language="en", text="one two", words=[stamp("one", .6, .9), stamp("two", 3.6, 3.9)])
        recognize.side_effect = read
        with TemporaryDirectory() as directory:
            prefix = Path(directory) / "words"
            log = StringIO()
            with redirect_stderr(log):
                crisper_cli.transcribe_file(Path("a.wav"), prefix, "en", Path("model"), Path("cache"), Mock(), lambda path: pcm)
            output = json.loads(prefix.with_suffix(".json").read_text(encoding="utf-8"))
        # 4.5 s of the 14: half a second either side of each long quiet, and the sound.
        self.assertEqual(heard, [72000])
        self.assertIn("crisperwhisper quiet = 9.5 s of 14.0 s not read", log.getvalue().splitlines())
        self.assertEqual([(t["text"], round(t["offsets"]["from"]), round(t["offsets"]["to"]))
                          for s in output["transcription"] for t in s["tokens"]],
                         [(" one", 5100, 5400), (" two", 13100, 13400)])

    @unittest.skipUnless(numpy, "numpy measures the levels")
    @patch("crisper_cli.recognize_locally")
    def test_reads_nothing_in_audio_that_is_quiet_throughout(self, recognize):
        with TemporaryDirectory() as directory:
            prefix = Path(directory) / "words"
            crisper_cli.transcribe_file(Path("a.wav"), prefix, "auto", Path("model"), Path("cache"), Mock(),
                                        lambda path: numpy.zeros(3 * 16000, dtype=numpy.float32))
            output = json.loads(prefix.with_suffix(".json").read_text(encoding="utf-8"))
        recognize.assert_not_called()
        self.assertEqual(output, {"result": {}, "transcription": []})

    def test_keeps_the_model_loaded_on_its_device_and_loads_it_again_only_on_another(self):
        loaded = Mock(side_effect=lambda *args, device, **kwargs: SimpleNamespace(device=device))
        with patch.dict(sys.modules, {"crisperwhisper": SimpleNamespace(CrisperWhisperModel=loaded)}):
            forget_recognizer()
            model = Path("checkpoint/model.safetensors")
            first = recognizer_on(model, Path("cache"), "mps")
            self.assertIs(recognizer_on(model, Path("cache"), "mps"), first)
            self.assertEqual(recognizer_on(model, Path("cache"), "cpu").device, "cpu")
            self.assertIsNot(recognizer_on(model, Path("cache"), "mps"), first)
            forget_recognizer()
        self.assertEqual([call.kwargs["device"] for call in loaded.call_args_list], ["mps", "cpu", "mps"])

    def test_serves_requests_from_one_process_until_one_fails(self):
        with TemporaryDirectory() as directory:
            home = Path(directory)
            model = home / "checkpoint/model/model.safetensors"
            model.parent.mkdir(parents=True)
            model.touch()
            adapter = Path(__file__).with_name("crisper_cli.py")
            driver = """
import os
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import crisper_cli as cli
cli.wait_for_local_asr_slot = lambda: None
torch = SimpleNamespace(backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
                        cuda=SimpleNamespace(is_available=lambda: False))
audio = {"speech.wav": [.1] * 16000, "broken.wav": [.1] * 3, "empty.wav": []}
cli.prepare_runtime = lambda model, threads: (model.parent.parent / "cache", torch, lambda path: audio[os.path.basename(path)])
cli.quiet_steps = lambda pcm: [False] * (len(pcm) // 320 or 1)
def recognize_locally(pcm, model, cache, language, torch, progress):
    print("a library writing to stdout")
    os.write(1, b"and one writing to its descriptor\\n")
    if len(pcm) == 3:
        raise RuntimeError("the decoder broke\\nwith detail")
    return SimpleNamespace(language="en", text="hello there", words=[SimpleNamespace(word="hello", start=.1, end=.4),
                                                                      SimpleNamespace(word="there", start=.5, end=.9)])
cli.recognize_locally = recognize_locally
sys.argv = ["crisper_cli.py", "--serve", "-m", sys.argv[2]]
cli.main()
"""
            requests = "".join(json.dumps({"id": i, "wav": str(home / name), "out": str(home / f"out{i}"),
                                           "language": "en", "progress": i == 1}) + "\n"
                               for i, name in enumerate(["speech.wav", "empty.wav", "speech.wav", "broken.wav", "speech.wav"]))
            worker = subprocess.run([sys.executable, "-I", "-B", "-c", driver, str(adapter.parent), str(model)],
                                    input=requests, capture_output=True, text=True, timeout=30)
            replies = [json.loads(line) for line in worker.stdout.splitlines()]
            self.assertEqual(replies, [{"id": 0, "ok": True, "stderr_end": True}, {"id": 1, "ok": True, "stderr_end": True},
                                       {"id": 2, "ok": True, "stderr_end": True},
                                       {"id": 3, "error": "the decoder broke", "stderr_end": True}])
            self.assertEqual(worker.returncode, 1)
            # Each request's stderr ends with its own marker, after everything written for it.
            ends = [line for line in worker.stderr.splitlines() if line.startswith("scarlet-crisper-end")]
            self.assertEqual(ends, [f"scarlet-crisper-end {i}" for i in range(4)])
            self.assertLess(worker.stderr.index("progress = 100%"), worker.stderr.index("scarlet-crisper-end 1"))
            self.assertGreater(worker.stderr.index("progress = 100%"), worker.stderr.index("scarlet-crisper-end 0"))
            self.assertIn("a library writing to stdout", worker.stderr)
            self.assertIn("and one writing to its descriptor", worker.stderr)
            # Progress only for the request that asked for it.
            self.assertEqual(worker.stderr.count("progress = 100%"), 1)
            words = json.loads((home / "out0.json").read_text(encoding="utf-8"))["transcription"][0]["tokens"]
            self.assertEqual([(t["text"], t["offsets"]) for t in words],
                             [(" hello", {"from": 100, "to": 400}), (" there", {"from": 500, "to": 900})])
            self.assertEqual(json.loads((home / "out1.json").read_text(encoding="utf-8")),
                             {"result": {"language": "en"}, "transcription": []})
            self.assertFalse((home / "out4.json").exists())

    def test_serve_decodes_utf8_stdin_when_stream_starts_with_legacy_encoding(self):
        with TemporaryDirectory() as directory:
            home = Path(directory)
            wav_name = "café.wav"
            out_name = "résumé"
            adapter = Path(__file__).with_name("crisper_cli.py")
            driver = """
import io
import os
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import crisper_cli as cli
# Simulate Windows stdin defaulting to cp1252 when Python starts without UTF-8 mode.
raw = sys.stdin.buffer.read()
sys.stdin = io.TextIOWrapper(io.BytesIO(raw), encoding="cp1252")
cli.wait_for_local_asr_slot = lambda: None
torch = SimpleNamespace(backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
                        cuda=SimpleNamespace(is_available=lambda: False))
def load_audio(path):
    sys.stderr.write("SEEN=" + os.fspath(path) + "\\n")
    return []
cli.prepare_runtime = lambda model, threads: (model.parent.parent / "cache", torch, load_audio)
cli.quiet_steps = lambda pcm: []
sys.argv = ["crisper_cli.py", "--serve", "-m", sys.argv[2]]
cli.main()
"""
            model = home / "checkpoint/model/model.safetensors"
            model.parent.mkdir(parents=True)
            model.touch()
            payload = (json.dumps({"id": 7, "wav": str(home / wav_name), "out": str(home / out_name),
                                   "language": "fr"}, ensure_ascii=False) + "\n").encode("utf-8")
            worker = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-c", driver, str(adapter.parent), str(model)],
                                    input=payload, capture_output=True, timeout=30)
            self.assertEqual(worker.returncode, 0, worker.stderr.decode("utf-8", "replace"))
            replies = [json.loads(line) for line in worker.stdout.decode("utf-8").splitlines()]
            self.assertEqual(replies, [{"id": 7, "ok": True, "stderr_end": True}])
            self.assertIn(f"SEEN={home / wav_name}", worker.stderr.decode("utf-8"))
            self.assertTrue((home / f"{out_name}.json").exists())

    @unittest.skipUnless(sys.platform == "darwin", "macOS model admission")
    def test_serve_releases_asr_slot_between_requests_so_idle_worker_does_not_block_another(self):
        with TemporaryDirectory() as directory:
            home = Path(directory)
            wav = home / "input.wav"
            wav.touch()
            adapter = Path(__file__).with_name("crisper_cli.py")
            driver = """
import sys
import subprocess
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import crisper_cli as cli

physical_gib = int(sys.argv[2])
def system_memory(command, **kwargs):
    if command[-1] == "hw.memsize":
        return str(physical_gib * 1024**3)
    if command[-1] == "kern.memorystatus_vm_pressure_level":
        return "1"
    if command == ["/usr/bin/vm_stat"]:
        return "Anonymous pages: 200000.\\nPages wired down: 100000.\\nPages occupied by compressor: 0.\\n"
    raise AssertionError(command)

subprocess.check_output = system_memory
torch = SimpleNamespace(backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
                        cuda=SimpleNamespace(is_available=lambda: False))
cli.prepare_runtime = lambda model, threads: (model.parent.parent / "cache", torch, lambda path: [])
sys.argv = sys.argv[3:]
cli.main()
"""

            def read_reply(pipe):
                self.assertTrue(select.select([pipe], [], [], 5)[0], "Timed out waiting for serve reply")
                return json.loads(pipe.readline())

            with ExitStack() as workers:
                def start_serve(library, physical_gib=24):
                    model = home / library / "model/model.safetensors"
                    model.parent.mkdir(parents=True)
                    model.touch()
                    proc = workers.enter_context(subprocess.Popen(
                        [sys.executable, "-I", "-B", "-c", driver, str(adapter.parent), str(physical_gib),
                         str(adapter), "--serve", "-m", str(model)],
                        env={**os.environ, "HOME": directory}, stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True))
                    workers.callback(lambda: proc.kill() if proc.poll() is None else None)
                    return proc

                # On a 24 GiB Mac (slot_count = 1), worker A serves a request, goes idle, and must not block worker B.
                first = start_serve("eval-library", physical_gib=24)
                first.stdin.write(json.dumps({"id": 0, "wav": str(wav), "out": str(home / "a0"), "language": "en"}) + "\n")
                first.stdin.flush()
                self.assertEqual(read_reply(first.stdout), {"id": 0, "ok": True, "stderr_end": True})

                second = start_serve("desktop-library", physical_gib=24)
                second.stdin.write(json.dumps({"id": 0, "wav": str(wav), "out": str(home / "b0"), "language": "en"}) + "\n")
                second.stdin.flush()
                self.assertEqual(read_reply(second.stdout), {"id": 0, "ok": True, "stderr_end": True})

                # Worker A can still serve subsequent requests cleanly after re-acquiring a slot.
                first.stdin.write(json.dumps({"id": 1, "wav": str(wav), "out": str(home / "a1"), "language": "en"}) + "\n")
                first.stdin.flush()
                self.assertEqual(read_reply(first.stdout), {"id": 1, "ok": True, "stderr_end": True})

                first.stdin.close()
                second.stdin.close()
                self.assertEqual(first.wait(timeout=5), 0)
                self.assertEqual(second.wait(timeout=5), 0)
                self.assertNotIn("waiting for memory", second.stderr.read())

    @unittest.skipUnless(sys.platform == "darwin", "macOS model admission")
    def test_claim_local_asr_slot_avoids_double_counting_resident_footprint(self):
        import fcntl

        gib = crisper_cli.GIB
        with TemporaryDirectory() as directory:
            lock_dir = Path(directory)
            # Simulate an active decoder holding slot 0 with 5 GiB already resident in vm_stat.
            holder = os.open(lock_dir / "local-asr.lock", os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.write(holder, b"424242\n")
                with patch.object(crisper_cli, "macos_asr_headroom", return_value=28 * gib), \
                     patch.object(crisper_cli, "macos_process_footprint",
                                  side_effect=lambda pid: 5 * gib if pid == 424242 else 0):
                    # needed = reserve(8) + holder_remaining(12 - 5) + self_remaining(12) = 27 GiB <= 28 GiB -> admitted
                    claimed, state = crisper_cli.claim_local_asr_slot(lock_dir, 2, 12 * gib, 8 * gib, 96 * gib)
                    self.assertIsNotNone(claimed)
                    self.assertEqual(state["occupied"], 1)
                    self.assertEqual(state["needed"], 27 * gib)
                    self.assertEqual((lock_dir / "local-asr-2.lock").read_text(encoding="ascii").strip(), str(os.getpid()))
                    crisper_cli.release_local_asr_slot(claimed)
                    # Releasing truncates the slot file so an older worker never sees a stale PID.
                    self.assertEqual((lock_dir / "local-asr-2.lock").read_text(encoding="ascii"), "")

                # An older unpatched holder leaves an empty lock file -> fall back conservatively to full worker_budget.
                os.ftruncate(holder, 0)
                with patch.object(crisper_cli, "macos_asr_headroom", return_value=28 * gib), \
                     patch.object(crisper_cli, "macos_process_footprint", return_value=0):
                    # needed = 8 + 12 + 12 = 32 GiB > 28 GiB -> refused
                    claimed, state = crisper_cli.claim_local_asr_slot(lock_dir, 2, 12 * gib, 8 * gib, 96 * gib)
                    self.assertIsNone(claimed)
                    self.assertTrue(state["low_memory"])
                    self.assertEqual(state["needed"], 32 * gib)
            finally:
                os.close(holder)

            # A warm worker whose own 4 GiB weights are already in vm_stat only reserves its remaining 8 GiB growth.
            with patch.object(crisper_cli, "macos_asr_headroom", return_value=17 * gib), \
                 patch.object(crisper_cli, "macos_process_footprint", return_value=4 * gib):
                claimed, state = crisper_cli.claim_local_asr_slot(lock_dir, 2, 12 * gib, 8 * gib, 96 * gib)
                self.assertIsNotNone(claimed)
                self.assertEqual(state["needed"], 16 * gib)
                crisper_cli.release_local_asr_slot(claimed)

    @unittest.skipUnless(sys.platform == "darwin", "macOS model admission")
    def test_waiting_for_memory_drops_cached_recognizer_to_avoid_deadlock(self):
        gib = crisper_cli.GIB
        empty_cache = Mock()
        fake_torch = SimpleNamespace(
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)),
            cuda=SimpleNamespace(is_available=lambda: False),
            mps=SimpleNamespace(empty_cache=empty_cache),
        )
        crisper_cli._recognizer["mps"] = SimpleNamespace(_engine=None)
        low = {"occupied": 1, "slots": 2, "headroom": 10 * gib, "needed": 16 * gib, "low_memory": True}
        ok = {"occupied": 0, "slots": 2, "headroom": 20 * gib, "needed": 16 * gib, "low_memory": False}
        try:
            with TemporaryDirectory() as directory, \
                 patch.dict(os.environ, {"HOME": directory}), \
                 patch.dict(sys.modules, {"torch": fake_torch}), \
                 patch("subprocess.check_output", return_value=str(96 * gib)), \
                 patch.object(crisper_cli, "claim_local_asr_slot", side_effect=[(None, low), (999, ok)]) as claim:
                fd = crisper_cli.wait_for_local_asr_slot()
            self.assertEqual(fd, 999)
            self.assertEqual(claim.call_count, 2)
            self.assertEqual(crisper_cli._recognizer, {})
            empty_cache.assert_called_once_with()
        finally:
            crisper_cli._recognizer.clear()


if __name__ == "__main__":
    unittest.main()
