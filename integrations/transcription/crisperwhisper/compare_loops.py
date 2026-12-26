"""Read the same sound with the library's decoding loop and with `lean_greedy`, and compare everything they give.

Run it on a Mac before naming a new library version in LEAN_LOOP_VERSIONS, or after any change to the loop. It needs an
installed CrisperWhisper and ffmpeg, downloads nothing, and prints counts, never words or file names. From here:

    MODELS="$HOME/Library/Application Support/com.forwardfuture.scarlet/data/models/crisperwhisper"
    "$MODELS/venv/bin/python" -B compare_loops.py -m "$MODELS/model/model.safetensors" --made
    "$MODELS/venv/bin/python" -B compare_loops.py -m "$MODELS/model/model.safetensors" --seconds 600 recording.mov

`--made` makes its own sound with `say`: voices, accents, languages, silence, music, noise, two people at once, quiet
and clipped speech, repeats and clips of a tenth of a second. A recording is read in the pieces an import reads
(`--piece 600`) or a dialogue page's (`--piece 76`). `--scores` also decodes every chunk both ways on the same input and
compares every token's scores and the word timing's measurements, bit for bit. The exit code is 0 only when all of it
is identical and the lean loop did the reading.
"""
import argparse
import collections
import contextlib
import functools
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import warnings
import wave

import numpy as np

import crisper_cli

RATE = 16000
LIBRARY = "SCARLET_CRISPER_LIBRARY_LOOP"
ENGLISH = ("Well, um, I think the, the second camera slipped before we started. We paid forty-two dollars for it in 2019, "
           "and nobody checked the battery. So I said, okay, let's try that again. Right. You know what I mean?")
# Voice, the language it is read as, and what it says.
SPOKEN = [
    *[(voice, "en", ENGLISH) for voice in ("Samantha", "Daniel", "Karen", "Moira", "Tessa", "Rishi", "Aman", "Fred",
                                           "Albert", "Junior", "Kathy", "Ralph", "Whisper", "Zarvox")],
    ("Mónica", "es", "Bueno, eh, la segunda cámara se movió antes de empezar. Pagamos cuarenta y dos euros y nadie revisó la batería."),
    ("Jacques", "fr", "Alors, euh, la deuxième caméra a bougé avant de commencer. Personne n'a vérifié la batterie, on recommence."),
    ("Anna", "de", "Also, ähm, die zweite Kamera ist verrutscht, bevor wir angefangen haben. Niemand hat den Akku geprüft."),
    ("Alice", "it", "Allora, ehm, la seconda telecamera si è spostata prima di iniziare. Nessuno ha controllato la batteria."),
    ("Luciana", "pt", "Então, hum, a segunda câmera escorregou antes de começarmos. Ninguém verificou a bateria."),
    ("Kyoko", "ja", "えっと、始める前に二台目のカメラがずれてしまいました。誰もバッテリーを確認していませんでした。もう一度やりましょう。"),
    ("Tingting", "zh", "嗯，开始之前第二台相机滑动了。没有人检查电池，我们再来一次吧。"),
    ("Yuna", "ko", "음, 시작하기 전에 두 번째 카메라가 미끄러졌어요. 아무도 배터리를 확인하지 않았습니다."),
    ("Milena", "ru", "Ну, вторая камера сдвинулась до того, как мы начали. Никто не проверил батарею, попробуем ещё раз."),
    ("Lekha", "hi", "अच्छा, शुरू करने से पहले दूसरा कैमरा खिसक गया। किसी ने बैटरी की जाँच नहीं की। चलो फिर से कोशिश करते हैं।"),
    ("Majed", "ar", "حسنا، تحركت الكاميرا الثانية قبل أن نبدأ. لم يتحقق أحد من البطارية. لنحاول مرة أخرى."),
]


def made(folder):
    """(kind, language, what makes its samples) for each made-up sound, so a share of them makes only its own."""
    voices = {line.split("  ")[0].strip() for line in subprocess.check_output(["say", "-v", "?"], text=True).splitlines()}

    @functools.cache
    def say(voice, text, rate=175):
        path = folder / "said.wav"
        subprocess.run(["say", "-v", voice, "-r", str(rate), f"--data-format=LEI16@{RATE}", "-o", path, text], check=True)
        with wave.open(str(path)) as sound:
            return np.frombuffer(sound.readframes(sound.getnframes()), np.int16).astype(np.float32) / 32768

    seconds = lambda s: np.zeros(int(s * RATE), np.float32)
    noise = lambda s, level: np.random.default_rng(1).normal(0, level, int(s * RATE)).astype(np.float32)
    clock = lambda s: np.arange(int(s * RATE)) / RATE
    tone = lambda s, *pitches: sum(np.sin(2 * np.pi * p * clock(s)) for p in pitches).astype(np.float32) * 0.15
    chords = ((220, 277, 330), (196, 247, 294), (175, 220, 262), (165, 208, 247))
    music = lambda s: np.concatenate([tone(1, *chords[i % 4]) * np.exp(-2 * clock(1)) for i in range(int(s))]).astype(np.float32)

    def over(a, b):
        out = np.zeros(max(len(a), len(b)), np.float32)
        out[:len(a)] += a
        out[:len(b)] += b
        return out

    for voice, language, text in SPOKEN:
        if voice in voices:
            spoken = functools.partial(say, voice, text)
            yield "voice" if language == "en" else "language", language, spoken
            if language != "en":
                yield "language found", "auto", spoken
    one, two = say("Samantha", ENGLISH), say("Daniel", "No, that isn't what happened. " + ENGLISH)
    yield "silence", "en", lambda: np.concatenate([one, seconds(45), two, seconds(20)])
    yield "silence", "en", lambda: seconds(20)
    yield "room tone", "en", lambda: np.concatenate([one, noise(45, 0.003), two, noise(25, 0.003)])
    yield "music", "en", lambda: music(40)
    yield "music", "auto", lambda: music(40)
    yield "music", "en", lambda: over(np.concatenate([one, two]), music(30))
    yield "tone", "en", lambda: tone(35, 440)
    yield "tone", "en", lambda: np.concatenate([tone(2, 1000), one, tone(12, 60, 120)])
    yield "noise", "en", lambda: noise(35, 0.1)
    yield "noise", "en", lambda: over(np.concatenate([one, two]), noise(30, 0.05))
    yield "two at once", "en", lambda: over(np.concatenate([one, one]), np.concatenate([seconds(1), two * 0.8, two]))
    yield "quiet", "en", lambda: np.concatenate([one, two]) * 0.004
    yield "quiet", "en", lambda: one * 0.0015 + noise(len(one) / RATE + 1, 0.0002)[:len(one)]
    yield "clipped", "en", lambda: np.clip(np.concatenate([one, two]) * 12, -1, 1)
    yield "ending", "en", lambda: np.concatenate([say("Karen", "Thanks for watching. See you next time."), noise(24, 0.002)])
    yield "ending", "en", lambda: np.concatenate([one, say("Karen", "Thank you."), music(22) * 0.2])
    yield "ending", "en", lambda: np.concatenate([one, two])[:int(len(one) + len(two) * 0.45)]
    yield "ending", "en", lambda: np.concatenate([noise(27, 0.004), say("Daniel", "Hello there.")])
    yield "repeats", "en", lambda: say("Samantha", "No. " * 70)
    yield "repeats", "en", lambda: say("Daniel", "I'm using the one that you're using. " * 24)
    yield "repeats", "en", lambda: np.tile(say("Karen", "wait"), 40)
    yield "repeats", "en", lambda: say("Fred", "ha ha ha ha ha ha " * 20)
    yield "fast", "en", lambda: say("Samantha", (ENGLISH + " ") * 8, 420)
    yield "fast", "en", lambda: say("Daniel", " ".join(str(n * 7919) for n in range(1, 60)), 380)
    yield "slow", "en", lambda: say("Kathy", ENGLISH, 90)
    yield "wrong language", "ja", lambda: np.concatenate([one, two])
    yield "wrong language", "en", lambda: say("Kyoko", next(text for voice, _, text in SPOKEN if voice == "Kyoko")) if "Kyoko" in voices else one
    yield "long", "en", lambda: np.concatenate([part for i in range(6) for part in (one, noise(1 + i, 0.001), two)])
    for length in (0.02, 0.1, 0.3, 0.5, 1, 2):
        yield "short", "en", lambda length=length: one[RATE:RATE + int(length * RATE)]


def pieces(path, seconds, length, folder):
    """A recording's first sound track, `length` seconds at a time, as the engine cuts it. The recording is only read."""
    at = 0
    while seconds is None or at < seconds:
        span = length if seconds is None else min(length, seconds - at)
        out = folder / "piece.wav"
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", str(at), "-t", str(span), "-i", path, "-map",
                        "0:a:0", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", out], check=True)
        with wave.open(str(out)) as sound:
            data = np.frombuffer(sound.readframes(sound.getnframes()), np.int16).astype(np.float32) / 32768
        if not len(data):
            return
        yield data
        at += span
        if len(data) < span * RATE * 0.99:
            return


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("-m", required=True, type=Path, metavar="MODEL_SAFETENSORS")
    parser.add_argument("--made", action="store_true", help="Compare on made-up sound.")
    parser.add_argument("--part", default="1/1", metavar="N/OF", help="Only this share of the made-up sound.")
    parser.add_argument("--piece", type=float, default=600, metavar="SECONDS")
    parser.add_argument("--seconds", type=float, metavar="SECONDS", help="Only this much of each recording.")
    parser.add_argument("--language", default="auto")
    parser.add_argument("--scores", action="store_true", help="Compare every score and timing measurement too.")
    parser.add_argument("--save", type=Path, metavar="FOLDER", help="Keep each reading, to compare two runs.")
    parser.add_argument("recordings", nargs="*", type=Path)
    args = parser.parse_args()

    warnings.filterwarnings("ignore")
    folder = Path(tempfile.mkdtemp(prefix="compare-loops-"))
    quiet = io.StringIO()
    counts, kinds = collections.Counter(), {}
    took = {"library": 0.0, "lean": 0.0}
    try:
        model = args.m.expanduser().resolve()
        with contextlib.redirect_stderr(quiet):
            cache, torch, load_audio = crisper_cli.prepare_runtime(model, 8)
            import transformers
            transformers.logging.set_verbosity_error()
            engine = crisper_cli.recognizer_on(model, cache, crisper_cli.preferred_device(torch))._engine

        def loop(name):
            os.environ[LIBRARY] = "1" if name == "library" else "0"
            crisper_cli.accelerate_engine(engine)
            assert engine._lean_loop["on"] == (name == "lean"), "The lean loop isn't allowed here: see lean_loop_allowed."
            return engine._run_generate_with_attention

        loops = {name: loop(name) for name in took}
        rows = []
        engine.model.proj_out.register_forward_hook(lambda _module, _args, out: rows.append(out[0, -1].clone()) if args.scores else None)
        sampled = engine.generate_sampled

        def count_sampled(*a, **kw):
            counts["re-read at a temperature"] += 1
            return sampled(*a, **kw)

        def both(features, prefix, max_new, **kw):
            """One chunk decoded each way from the same encoder output, compared to the bit."""
            got = {}
            for name in took:
                rows.clear()
                ids, attention = loops[name](features, prefix, max_new, **kw)[:2]
                got[name] = ids, attention, rows[-len(ids):] if ids else []
            (a, x, r), (b, y, s) = got["library"], got["lean"]
            same = a == b and x.shape == y.shape and np.array_equal(x, y) and len(r) == len(s) and all(map(torch.equal, r, s))
            rows.clear()
            counts["chunks"] += 1
            counts["tokens"] += len(a)
            counts["chunks not identical"] += not same
            counts["chunks after a repeat was cut"] += bool(kw.get("ban_first"))
            counts["chunks at the token limit"] += len(a) == max_new
            return a, x

        def read(sound, language, name):
            wav, out = folder / "read.wav", folder / name
            with wave.open(str(wav), "wb") as file:
                file.setnchannels(1); file.setsampwidth(2); file.setframerate(RATE)
                file.writeframes((np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes())
            started = time.perf_counter()
            crisper_cli.transcribe_file(wav, out, language, model, cache, torch, load_audio)
            return Path(f"{out}.json").read_bytes(), time.perf_counter() - started

        def sounds():
            if args.made:
                part, of = map(int, args.part.split("/"))
                for i, (kind, language, make) in enumerate(made(folder)):
                    if i % of == part - 1:
                        yield kind, language, make()
            for path in args.recordings:
                for sound in pieces(path, args.seconds, args.piece, folder):
                    yield "recording", args.language, sound

        with contextlib.redirect_stderr(quiet):
            for number, (kind, language, sound) in enumerate(sounds()):
                readings = {}
                for name in (("library", "lean") if number % 2 else ("lean", "library")):
                    loop(name)
                    readings[name], seconds = read(sound, language, name)
                    took[name] += seconds
                    assert engine._lean_loop["on"] == (name == "lean"), "The lean loop gave up partway."
                if args.scores:
                    loop("library")
                    engine._run_generate_with_attention = both
                    engine.generate_sampled = count_sampled
                    readings["scores"], _ = read(sound, language, "scores")
                    engine.generate_sampled = sampled
                assert crisper_cli._recognizer.keys() == {"mps"}, "A reading left the GPU."
                same = len(set(readings.values())) == 1
                words = [t for s in json.loads(readings["library"])["transcription"] for t in s["tokens"]]
                counts["words"] += len(words)
                counts["readings not identical"] += not same
                seen = kinds.setdefault(kind, [0, 0, 0.0])
                seen[0] += 1
                seen[1] += same
                seen[2] += len(sound) / RATE
                if args.save:
                    args.save.mkdir(parents=True, exist_ok=True)
                    (args.save / f"{args.part.replace('/', '-')}-{number}.json").write_bytes(readings["lean"])
    except BaseException:
        sys.stderr.write(quiet.getvalue()[-2000:])
        raise
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    for kind, (total, same, seconds) in kinds.items():
        print(f"{kind}: {same} of {total} identical, {seconds / 60:.1f} min")
    for what in ("chunks", "tokens", "chunks after a repeat was cut", "chunks at the token limit", "re-read at a temperature"):
        if args.scores:
            print(f"{what}: {counts[what]}")
    print(f"words: {counts['words']}")
    print(f"library's loop {took['library']:.1f} s, lean loop {took['lean']:.1f} s")
    wrong = counts["readings not identical"] + counts["chunks not identical"]
    total = sum(k[0] for k in kinds.values())
    print("Nothing was read." if not total else "All identical." if not wrong else
          f"NOT identical: {counts['readings not identical']} readings, {counts['chunks not identical']} chunks.")
    return 0 if total and not wrong else 1


if __name__ == "__main__":
    sys.exit(main())
