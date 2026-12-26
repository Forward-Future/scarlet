"""Local CrisperWhisper 2.0 adapter for Scarlet's whisper.cpp JSON interface."""
import argparse
from bisect import bisect_left, bisect_right
from contextlib import contextmanager
import ctypes
from dataclasses import dataclass
from difflib import SequenceMatcher
import gc
from importlib import metadata
from itertools import accumulate
import json
import logging
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import unicodedata


# Upstream word_timing groups these languages at Unicode token boundaries.
SPACELESS_LANGUAGES = {"zh", "ja", "th", "lo", "my", "yue"}
TAG = re.compile(r"\[(UH|UM|breath|cough|crying|fart|laughter|lipsmack|noise|scream|sigh|sneeze|sniff|throatclearing|yawn|(?:verbatim|intended)_\d+)\]", re.I)

GIB = 1024**3
# SDPA + single-pass cross-attention peaks around ~5.8 GiB on Apple silicon MPS (~9-10 GiB on CPU fp32 fallback).
ASR_WORKER_BUDGET = 12 * GIB
ASR_MIN_HEADROOM = 8 * GIB
# 16 GiB unified memory leaves too little headroom alongside macOS and Scarlet; steer those Macs to bundled Whisper.
ASR_MIN_PHYSICAL_MEMORY = 24 * GIB
# Cap concurrent local decoders on one Mac so multiple libraries don't thrash the shared Metal GPU.
ASR_MAX_SLOTS = 2


def key(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text.casefold()) if c.isalnum() or unicodedata.category(c).startswith("M"))


def spoken_tokens(text):
    def clean_tag(match):
        name = match[1].lower()
        return f" {name} " if name in {"uh", "um"} else " "

    words = []
    for token in TAG.sub(clean_tag, text).split():
        if key(token):
            words.append(token)
        elif words:
            words[-1] += token
    return words


@dataclass
class Word:
    text: str
    start: float
    end: float
    estimated: bool = False
    space_before: bool = True


def intervals(wanted, start, end):
    """Approximate only words missing a native time, within the neighboring anchors."""
    span = max(0, end - start)
    count = len(wanted)
    return [Word(t, round(start + span * i / count, 6), round(start + span * (i + 1) / count, 6), True)
            for i, t in enumerate(wanted)]


def refine_spaceless_tokens(surface, native):
    """Project native token boundaries onto the original unspaced, punctuated text."""
    keys = [key(w.text) for w in native]
    source = "".join(keys)
    target = "".join(key(w) for w in surface)
    edges = list(accumulate(map(len, keys), initial=0))
    if source == target:
        cuts = set(edges)
    else:
        cuts = set()
        for src, dst, size in SequenceMatcher(None, source, target).get_matching_blocks():
            if size:
                begin = bisect_left(edges, src)
                end = bisect_right(edges, src + size)
                cuts.update(dst + edge - src for edge in edges[begin:end])

    words, joined = [], []
    offset = 0
    for token in surface:
        start = 0
        for i, char in enumerate(token):
            units = key(char)
            if not units:
                continue
            if i and offset in cuts and key(token[start:i]):
                words.append(token[start:i])
                joined.append(len(words))
                start = i
            offset += len(units)
        words.append(token[start:])
    return words, joined


def reconcile(surface, stamps, duration, language="en"):
    wanted = spoken_tokens(surface)
    if not wanted:
        return []
    limit = round(duration * 1000, 6)
    native = []
    for item in stamps:
        tokens = spoken_tokens(item.word)
        if not tokens or item.start is None or item.end is None:
            continue
        if not (math.isfinite(item.start) and math.isfinite(item.end)):
            continue
        previous_start = native[-1].start if native else 0
        a = min(limit, max(previous_start, round(item.start * 1000, 6)))
        b = min(limit, max(a, round(item.end * 1000, 6)))
        if native and native[-1].end > a:
            # Keep the next observed onset, including a partial word before EOF.
            native[-1].end = a
        if len(tokens) == 1:
            native.append(Word(tokens[0], a, b))
        else:
            native.extend(intervals(tokens, a, b))

    joined = []
    if language in SPACELESS_LANGUAGES and native:
        wanted, joined = refine_spaceless_tokens(wanted, native)
    left, right = [key(w.text) for w in native], [key(w) for w in wanted]
    if left == right:
        actions = [("equal", 0, len(left), 0, len(right))]
    else:
        actions = SequenceMatcher(None, left, right, autojunk=False).get_opcodes()
    out = []
    for action, i, j, a, b in actions:
        if action == "equal":
            out.extend(Word(t, w.start, w.end, w.estimated) for t, w in zip(wanted[a:b], native[i:j]))
        elif a < b:
            if i < j:
                start, end = native[i].start, native[j - 1].end
            else:
                start = native[i - 1].end if i else 0
                end = native[i].start if i < len(native) else limit
            out.extend(intervals(wanted[a:b], start, end))
    for i in joined:
        out[i].space_before = False
    # At a clipped ending the decoder may continue after the last input sample.
    # Keep zero-length internal estimates, but no suffix at (or beyond) audio EOF.
    return [word for word in out if word.start < limit]


def whisper_json(language, words):
    groups = []
    current = []
    for word in words:
        if current and (word.start - current[-1].end >= 1000 or word.end - current[0].start > 30000):
            groups.append(current)
            current = []
        current.append(word)
        if re.search(r'[.!?。！？]["“”’\)]*$', word.text):
            groups.append(current)
            current = []
    if current:
        groups.append(current)
    segments = []
    for group in groups:
        tokens = []
        for word in group:
            token = {"text": " " + word.text, "offsets": {"from": word.start, "to": word.end}}
            if word.estimated:
                token["timing_source"] = "interpolated"
            tokens.append(token)
        text = "".join((" " if i and w.space_before else "") + w.text for i, w in enumerate(group))
        segments.append({"text": text,
                         "offsets": {"from": group[0].start, "to": group[-1].end}, "tokens": tokens})
    # Audio that held nothing to read has no language of its own: "auto" is the request, not an answer.
    result = {"language": language} if language and language != "auto" else {}
    return {"result": result, "transcription": segments}


# Scarlet takes out any line whose loudest moment is under -60 dBFS, whatever the recording (UNHEARD_DBFS in
# transcriptHoles.ts): nothing said that quietly stays in a transcript. A long stretch that quiet is no use to the
# model, and it costs. On a gated microphone track (digital silence whenever its speaker was quiet, 2026-11-23) every
# thirty seconds of silence came back as the last sentence said, again and again: "I'm using the one that you're
# using." a hundred times over, each window decoding to its token limit, and the next window carrying it on as context.
# Ungated microphones often sit at -52 to -57 dBFS of room tone, so when speech sits clearly above a steady room floor
# (at least ADAPTIVE_MIN_SNR_DB above the 2nd percentile), the quiet ceiling lifts conservatively above the room while
# staying at least ADAPTIVE_BELOW_SPEECH_DB under the 95th-percentile speech level and never above ADAPTIVE_QUIET_MAX_DBFS.
QUIET_DBFS = -60
QUIET_STEP = 0.02
# Shorter quiet is a pause between words and is read as it is.
LONG_QUIET = 2.0
# A long quiet keeps this much at each end beside sound, so a word's soft edge stays and the model hears a pause.
QUIET_KEPT = 0.5
ADAPTIVE_QUIET_MAX_DBFS = -45.0
ADAPTIVE_MIN_ROOM_DBFS = -70.0
ADAPTIVE_MIN_SNR_DB = 20.0
ADAPTIVE_BELOW_SPEECH_DB = 24.0
ADAPTIVE_HEADROOM_MIN_DB = 4.0
ADAPTIVE_HEADROOM_MAX_DB = 10.0
# Brief room-noise fluctuations (up to 60 ms) within 6 dB of the quiet ceiling do not break a long silence.
QUIET_BRIDGE_STEPS = 3
QUIET_BRIDGE_HEADROOM_DB = 6.0


@dataclass
class Piece:
    """Audio the model reads: `length` seconds from `source` in the recording, at `at` in what the model hears."""
    source: float
    at: float
    length: float


def quiet_threshold_db(levels_db):
    """Quiet ceiling in dBFS: at least QUIET_DBFS, lifting conservatively above an ungated mic's room floor."""
    import numpy as np

    if not len(levels_db):
        return float(QUIET_DBFS)
    room_db, p10_db, speech_db = np.percentile(levels_db, [2, 10, 95])
    if room_db <= ADAPTIVE_MIN_ROOM_DBFS or speech_db - room_db < ADAPTIVE_MIN_SNR_DB:
        return float(QUIET_DBFS)
    spread = max(0.0, float(p10_db - room_db))
    headroom = min(ADAPTIVE_HEADROOM_MAX_DB, max(ADAPTIVE_HEADROOM_MIN_DB, 3.0 + 2.0 * spread))
    threshold = min(float(room_db) + headroom, float(speech_db) - ADAPTIVE_BELOW_SPEECH_DB, ADAPTIVE_QUIET_MAX_DBFS)
    return max(float(QUIET_DBFS), threshold)


def quiet_steps(pcm, rate=16000):
    """Whether each 20 ms of the audio is quiet (below the adaptive room floor, bridging brief room-noise jitter)."""
    import numpy as np

    size = round(QUIET_STEP * rate)
    samples = np.asarray(pcm, dtype=np.float32)
    count = -(-len(samples) // size)
    padded = np.zeros(count * size, dtype=np.float32)
    padded[:len(samples)] = samples
    power = np.square(padded.reshape(count, size), dtype=np.float64).mean(axis=1)
    levels_db = 10.0 * np.log10(np.maximum(power, 1e-20))
    threshold = quiet_threshold_db(levels_db)
    quiet = levels_db < threshold
    # Bridge isolated 1..3-step (20..60 ms) room-tone spikes just above the ceiling so stationary noise cannot split
    # a silent pause; louder sounds (> threshold + 6 dB) or edge steps stay sounding.
    cap = threshold + QUIET_BRIDGE_HEADROOM_DB
    n = len(quiet)
    i = 0
    while i < n:
        if quiet[i]:
            i += 1
            continue
        j = i
        while j < n and not quiet[j]:
            j += 1
        if i > 0 and j < n and (j - i) <= QUIET_BRIDGE_STEPS and float(levels_db[i:j].max()) < cap:
            quiet[i:j] = True
        i = j
    return quiet.tolist()


def sounding_pieces(quiet, duration):
    """The audio with every quiet stretch of LONG_QUIET or more shortened to QUIET_KEPT beside the sound either side.
    Empty when nothing in it is louder than quiet. One piece, the whole of it, when nothing is that long."""
    steps = len(quiet)
    if not steps or all(quiet):
        return []
    kept = []
    start = 0.0
    i = 0
    while i < steps:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < steps and quiet[j]:
            j += 1
        begin, end = i * QUIET_STEP, min(duration, j * QUIET_STEP)
        if end - begin >= LONG_QUIET:
            # Quiet at the very start or end has sound on one side only.
            if begin > 0:
                kept.append((start, begin + QUIET_KEPT))
            start = end - QUIET_KEPT if j < steps else duration
        i = j
    if start < duration:
        kept.append((start, duration))
    pieces = []
    at = 0.0
    for source, until in kept:
        pieces.append(Piece(source, at, until - source))
        at += until - source
    return pieces


def compacted(pcm, pieces, rate=16000):
    """The samples of `pieces`, one after another."""
    import numpy as np

    return np.concatenate([pcm[round(p.source * rate):round((p.source + p.length) * rate)] for p in pieces])


def restore_times(words, pieces):
    """Words timed on the pieces laid end to end, back on the recording's clock. A word stays inside the piece it
    starts in: the quiet between two pieces was at least a second long, and nobody said anything in it."""
    starts = [p.at * 1000 for p in pieces]
    for word in words:
        piece = pieces[max(0, bisect_right(starts, word.start) - 1)]
        at, length, source = piece.at * 1000, piece.length * 1000, piece.source * 1000
        start = min(length, max(0, word.start - at))
        word.start = round(source + start, 6)
        word.end = round(source + min(length, max(start, word.end - at)), 6)
    return words


progress_wanted = False


class ChunkProgress(logging.Handler):
    def emit(self, record):
        found = re.match(r"Chunk (\d+)/(\d+):", record.getMessage())
        if found and progress_wanted:
            done, total = map(int, found.groups())
            if total:
                print(f"progress = {min(99, int(100 * done / total))}%", file=sys.stderr, flush=True)


def save_json(data, prefix):
    destination = Path(str(prefix) + ".json")
    # Scarlet assigns a unique prefix, waits for the process, and removes this exact
    # path on cancellation. A separate temporary name can leak when the child is killed.
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    with destination.open("wb") as stream:
        stream.write(payload)


def preferred_device(torch):
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


_LIBPROC = None


class _RusageInfoV0(ctypes.Structure):
    _fields_ = [
        ("ri_uuid", ctypes.c_uint8 * 16),
        ("ri_user_time", ctypes.c_uint64),
        ("ri_system_time", ctypes.c_uint64),
        ("ri_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_interrupt_wkups", ctypes.c_uint64),
        ("ri_pageins", ctypes.c_uint64),
        ("ri_wired_size", ctypes.c_uint64),
        ("ri_resident_size", ctypes.c_uint64),
        ("ri_phys_footprint", ctypes.c_uint64),
        ("ri_proc_start_abstime", ctypes.c_uint64),
        ("ri_proc_exit_abstime", ctypes.c_uint64),
    ]


def macos_process_footprint(pid):
    """Physical footprint in bytes (including Metal buffers) of `pid` on macOS, or None if unavailable."""
    global _LIBPROC
    if pid is None or pid <= 0:
        return None
    try:
        if _LIBPROC is None:
            lib = ctypes.CDLL("/usr/lib/libproc.dylib")
            lib.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
            lib.proc_pid_rusage.restype = ctypes.c_int
            _LIBPROC = lib
        info = _RusageInfoV0()
        if _LIBPROC.proc_pid_rusage(int(pid), 0, ctypes.byref(info)) == 0:
            return int(info.ri_phys_footprint)
    except OSError:
        return None
    return None


def _read_slot_pid(fd):
    try:
        text = os.pread(fd, 32, 0).decode("ascii", errors="ignore").strip()
    except OSError:
        return None
    return int(text) if text.isdigit() else None


def _write_slot_pid(fd):
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
    except OSError:
        pass


def _remaining_budget(pid, worker_budget):
    """Headroom still to be allocated by `pid` before reaching `worker_budget` (avoids double-counting vm_stat)."""
    footprint = macos_process_footprint(pid)
    if footprint is None:
        return worker_budget
    return max(0, worker_budget - footprint)


def macos_asr_headroom(physical_memory):
    pressure = subprocess.check_output(
        ["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"], text=True)
    if int(pressure) != 1:
        return 0
    stats = subprocess.check_output(["/usr/bin/vm_stat"], text=True, env={**os.environ, "LC_ALL": "C"})
    pages = dict(re.findall(r"^([^:\n]+):\s+(\d+)\.$", stats, re.MULTILINE))
    # File-backed cache can be reclaimed for inference. Anonymous, wired and compressed pages still count.
    occupied = sum(int(pages[key]) for key in ("Anonymous pages", "Pages wired down", "Pages occupied by compressor"))
    return physical_memory - occupied * os.sysconf("SC_PAGE_SIZE")


def claim_local_asr_slot(directory, slot_count, worker_budget, reserve, physical_memory):
    import fcntl

    with (directory / "local-asr-admission.lock").open("a") as admission:
        fcntl.flock(admission, fcntl.LOCK_EX)
        free_slots = []
        occupied_pids = []
        try:
            for index in range(slot_count):
                name = "local-asr.lock" if index == 0 else f"local-asr-{index + 1}.lock"
                fd = os.open(directory / name, os.O_CREAT | os.O_RDWR, 0o600)
                free_slots.append(fd)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    free_slots.pop()
                    occupied_pids.append(_read_slot_pid(fd))
                    os.close(fd)
            headroom = macos_asr_headroom(physical_memory)
            # Reserve only the unallocated growth remaining for this worker and every active holder:
            # weights and buffers already in RAM/MPS are already subtracted from `headroom` by vm_stat.
            needed = reserve + _remaining_budget(os.getpid(), worker_budget) + sum(
                _remaining_budget(pid, worker_budget) for pid in occupied_pids)
            state = {
                "occupied": len(occupied_pids),
                "slots": slot_count,
                "headroom": headroom,
                "needed": needed,
                "low_memory": headroom < needed,
            }
            if free_slots and headroom >= needed:
                claimed = free_slots.pop(0)
                _write_slot_pid(claimed)
                return claimed, state
            return None, state
        finally:
            for fd in free_slots:
                os.close(fd)


def release_local_asr_slot(fd):
    if fd is None:
        return
    try:
        os.ftruncate(fd, 0)
    except OSError:
        pass
    try:
        os.close(fd)
    except OSError:
        pass


def _release_cached_recognizer():
    """Drop cached model weights while waiting for memory so idle/waiting workers cannot deadlock each other."""
    if not _recognizer:
        return
    forget_recognizer()
    torch = sys.modules.get("torch")
    if torch is not None:
        release_device_cache(torch, preferred_device(torch))


def wait_for_local_asr_slot():
    if sys.platform != "darwin":
        return None

    # Metal and CPU share memory. Allow extra workers only within half the Mac's RAM, capped at ASR_MAX_SLOTS.
    physical_memory = int(subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"], text=True))
    reserve = min(ASR_MIN_HEADROOM, physical_memory // 8)
    if physical_memory < max(ASR_MIN_PHYSICAL_MEMORY, ASR_WORKER_BUDGET + reserve):
        raise SystemExit("This Mac has too little memory for CrisperWhisper. Choose bundled Whisper in Scarlet.")
    slot_count = max(1, min(ASR_MAX_SLOTS, physical_memory // 2 // ASR_WORKER_BUDGET))
    directory = Path.home() / "Library/Application Support/com.forwardfuture.scarlet"
    directory.mkdir(parents=True, exist_ok=True)
    # A successful claim's non-inheritable descriptor stays open for the duration of the active decode.
    fd, state = claim_local_asr_slot(directory, slot_count, ASR_WORKER_BUDGET, reserve, physical_memory)
    if fd is not None:
        return fd
    if state["low_memory"] and _recognizer:
        _release_cached_recognizer()
        fd, state = claim_local_asr_slot(directory, slot_count, ASR_WORKER_BUDGET, reserve, physical_memory)
        if fd is not None:
            return fd
    print(
        f"crisperwhisper waiting for memory (slots={state['occupied']}/{state['slots']}, "
        f"headroom={max(0, state['headroom']) / GIB:.1f} GiB, needed={state['needed'] / GIB:.1f} GiB)",
        file=sys.stderr, flush=True,
    )
    waited_from = time.monotonic()
    while True:
        time.sleep(1)
        fd, state = claim_local_asr_slot(directory, slot_count, ASR_WORKER_BUDGET, reserve, physical_memory)
        if fd is not None:
            print(f"crisperwhisper memory slot claimed after {time.monotonic() - waited_from:.1f} s",
                  file=sys.stderr, flush=True)
            return fd
        if state["low_memory"] and _recognizer:
            _release_cached_recognizer()


@contextmanager
def local_asr_slot():
    fd = wait_for_local_asr_slot()
    try:
        yield
    finally:
        release_local_asr_slot(fd)


# The model on the device it last ran on. A worker that serves several requests (--serve) loads it once: started
# again for each ten-minute window, a run spent its first seconds importing torch and moving 3 GB of weights to the GPU.
_recognizer = {}


# The libraries the lean loop below was compared with, score for score (`compare_loops.py`). With any other version,
# device or generation setting the library's own loop runs, so a new version is compared before it is added here.
# The next line keeps the pages saved by the adapter before the lean loop (`adapterReading` in localRuntime.ts).
# scarlet-reads-as: 6a466b705ac8a307774d9b9e14c59f0d6e92ab640d452fdf8a1520fd29da045e 2c36e9bb0df03b26d91b22cd307b48c614edd95a522f9726df49fb0b32084303 12583c4b5cb7901eb85a2a37752f43687658f9140cbbe7b6163e1d480566b7a9
LEAN_LOOP_VERSIONS = {"crisperwhisper": "2.1.0", "torch": "2.15.0", "transformers": "4.57.6"}
# What the checkpoint's generation settings may name: none of these changes a greedy decode from a given prefix.
LEAN_LOOP_SETTINGS = {
    "alignment_heads", "bos_token_id", "decoder_start_token_id", "eos_token_id", "forced_decoder_ids",
    "is_multilingual", "lang_to_id", "max_initial_timestamp_index", "max_length", "no_timestamps_token_id",
    "pad_token_id", "prev_sot_token_id", "return_timestamps", "suppress_tokens", "task_to_id", "transformers_version",
}


def lean_loop_allowed(engine):
    """Whether `lean_greedy` stands in for the library's loop: on Metal, with exactly what it was checked against.
    SCARLET_CRISPER_LIBRARY_LOOP=1 keeps the library's loop."""
    if os.environ.get("SCARLET_CRISPER_LIBRARY_LOOP", "") not in ("", "0"):
        return False
    try:
        if sys.platform != "darwin" or engine.device.type != "mps" or engine.model.training:
            return False
        if any(metadata.version(name) != version for name, version in LEAN_LOOP_VERSIONS.items()):
            return False
        settings = engine.model.generation_config.to_diff_dict()
        return (set(settings) <= LEAN_LOOP_SETTINGS and not settings.get("return_timestamps")
                and settings.get("forced_decoder_ids") is None and settings.get("eos_token_id") == engine.eot_id
                and isinstance(engine.eot_id, int))
    except Exception:
        return False


def lean_greedy(torch, engine, hidden, prefix, max_new, ban_first, suppress):
    """The tokens `model.generate` writes for a greedy decode, the end token included, without what it does around the
    decoder: it detects the language again for every chunk, copies the whole cache to the CPU and back, and waits for
    the GPU several times a token. The model's own decoder and cache do the arithmetic, on the same inputs in the same
    shapes, so every score is the same to the bit."""
    model = engine.model
    vocab = model.config.vocab_size
    if not prefix or len(prefix) + max_new > model.config.max_target_positions:
        raise ValueError("the prompt and the tokens to write don't fit the decoder")
    # Built on the CPU, where an id outside the vocabulary is an error.
    later = torch.zeros(vocab, dtype=torch.bool)
    for token in suppress:
        later[token] = True
    first = later.clone()
    for token in ban_first or ():
        first[token] = True
    banned, later = first.to(engine.device), later.to(engine.device)
    ids = torch.tensor([list(prefix)], device=engine.device, dtype=torch.long)
    position = torch.arange(len(prefix), device=engine.device)
    cache, tokens = None, []
    with torch.no_grad():
        while len(tokens) < max_new:
            out = model.model.decoder(input_ids=ids, encoder_hidden_states=hidden, past_key_values=cache,
                                      use_cache=True, cache_position=position)
            # Every position is scored, as the library does, though only the last is read: scored alone, the prompt's
            # last position came out 0.004 different.
            logits = model.proj_out(out.last_hidden_state)
            if tuple(logits.shape) != (1, len(position), vocab) or out.past_key_values is None:
                raise RuntimeError("the decoder answered in another shape")
            best = logits[:, -1].to(torch.float32).masked_fill(banned, float("-inf")).argmax(-1)
            tokens.append(int(best))
            if tokens[-1] == engine.eot_id:
                break
            cache, banned = out.past_key_values, later
            ids, position = best[:, None], position[-1:] + 1
    return tokens


def accelerate_engine(engine):
    """Speed up CrisperWhisper's HuggingFace Transformers engine (~3x on MPS, ~1.8x on CPU, half the GPU memory).

    Upstream TransformersEngine loads Whisper with eager attention and passes `output_attentions=True` to `generate()`,
    materializing every layer's self- and cross-attention tensors on every autoregressive step. Running the encoder and
    autoregressive decode with PyTorch SDPA (reusing the chunk's encoder output across decode, cross-attention, repair
    and early-EOT checks) and capturing cross-attention in a single parallel teacher-forced decoder pass produces
    identical tokens and word timestamps at a fraction of the time and memory.
    """
    if engine is None:
        return False
    model = getattr(engine, "model", None)
    inner = getattr(model, "model", None)
    encoder = getattr(inner, "encoder", None)
    decoder = getattr(inner, "decoder", None)
    config = getattr(model, "config", None)
    required = ("_resolve_suppress", "_resolved_alignment_heads", "_run_generate", "_run_generate_with_attention",
                "_cross_attention_rows", "eot_probability", "greedy_stops_and_decode", "device", "eot_id")
    if (encoder is None or decoder is None or not hasattr(model, "proj_out")
            or not hasattr(config, "_attn_implementation")
            or not all(hasattr(engine, name) for name in required)):
        return False
    try:
        import numpy as np
        import torch
        from transformers import LogitsProcessorList
        from transformers.modeling_outputs import BaseModelOutput
        from crisperwhisper.transformers_engine import _EotGate, _FirstStepBan
    except ImportError:
        return False
    if not hasattr(torch.nn.functional, "scaled_dot_product_attention"):
        return False

    enc_cache = {"features": None, "hidden": None}
    lean = {"on": lean_loop_allowed(engine)}

    def set_attn(impl):
        config._attn_implementation = impl
        for module in (inner, encoder, decoder):
            mod_cfg = getattr(module, "config", None)
            if mod_cfg is not None and hasattr(mod_cfg, "_attn_implementation"):
                mod_cfg._attn_implementation = impl

    def encode_once(features):
        if enc_cache["features"] is features and enc_cache["hidden"] is not None:
            return BaseModelOutput(last_hidden_state=enc_cache["hidden"])
        set_attn("sdpa")
        with torch.no_grad():
            hidden = encoder(features).last_hidden_state
        enc_cache["features"] = features
        enc_cache["hidden"] = hidden
        return BaseModelOutput(last_hidden_state=hidden)

    def clear_cache():
        enc_cache["features"] = None
        enc_cache["hidden"] = None

    def fast_run_generate(features, prefix, max_new, *, ban_first=None, suppress_tokens=None,
                          num_beams=1, do_sample=False, temperature=1.0, top_k=0):
        if max_new <= 0:
            return []
        enc_out = encode_once(features)
        dec = torch.tensor([list(prefix)], device=engine.device, dtype=torch.long)
        sup = engine._resolve_suppress(suppress_tokens)
        kwargs = dict(
            encoder_outputs=enc_out,
            decoder_input_ids=dec,
            max_new_tokens=int(max_new),
            num_beams=int(num_beams),
            do_sample=bool(do_sample),
            use_cache=True,
            suppress_tokens=list(sup),
        )
        if do_sample:
            kwargs["temperature"] = float(temperature)
            kwargs["top_k"] = int(top_k)
        if ban_first:
            procs = LogitsProcessorList()
            procs.append(_FirstStepBan(len(prefix), list(ban_first)))
            kwargs["logits_processor"] = procs
        set_attn("sdpa")
        with torch.no_grad():
            out = model.generate(**kwargs)
        seq = [int(t) for t in out[0].tolist()]
        if seq[:len(prefix)] == list(prefix):
            seq = seq[len(prefix):]
        return seq

    def fast_cross_attention(features, prefix, gen_ids, *, return_logprobs=False):
        if not gen_ids:
            empty = np.zeros((0, 0), dtype=np.float32)
            return (empty, np.zeros((0,), dtype=np.float32)) if return_logprobs else empty
        heads = engine._resolved_alignment_heads()
        enc_out = encode_once(features)
        # Position len(prefix) + k - 1 predicts gen_ids[k]; omitting gen_ids[-1] avoids overflowing
        # Whisper's max_target_positions when a chunk decodes up to the token limit.
        full = list(prefix) + list(gen_ids[:-1])
        dec = torch.tensor([full], device=engine.device, dtype=torch.long)
        set_attn("eager")
        try:
            with torch.no_grad():
                dec_out = decoder(
                    input_ids=dec,
                    encoder_hidden_states=enc_out.last_hidden_state,
                    output_attentions=True,
                    use_cache=False,
                )
        finally:
            set_attn("sdpa")
        cross = dec_out.cross_attentions
        t_len = len(gen_ids)
        start = len(prefix) - 1
        f_enc = cross[0].shape[-1]
        acc = torch.zeros((t_len, f_enc), dtype=torch.float32, device=engine.device)
        for layer, head in heads:
            acc += cross[layer][0, head, start:start + t_len].to(torch.float32)
        acc /= max(len(heads), 1)
        attn = acc.detach().cpu().numpy().astype(np.float32)
        if not return_logprobs:
            return attn
        with torch.no_grad():
            logits = model.proj_out(dec_out.last_hidden_state[:, start:start + t_len])[0].float()
            ids_t = torch.tensor(gen_ids, device=logits.device, dtype=torch.long)
            lps = torch.log_softmax(logits, dim=-1).gather(1, ids_t[:, None])[:, 0].cpu().numpy().astype(np.float32)
        return attn, lps

    def library_greedy(enc_out, prefix, max_new, ban_first, sup):
        dec = torch.tensor([list(prefix)], device=engine.device, dtype=torch.long)
        kwargs = dict(
            encoder_outputs=enc_out,
            decoder_input_ids=dec,
            max_new_tokens=int(max_new),
            num_beams=1,
            do_sample=False,
            return_dict_in_generate=True,
            use_cache=True,
            suppress_tokens=list(sup),
        )
        if ban_first:
            procs = LogitsProcessorList()
            procs.append(_FirstStepBan(len(prefix), list(ban_first)))
            kwargs["logits_processor"] = procs
        set_attn("sdpa")
        with torch.no_grad():
            out = model.generate(**kwargs)
        seq = [int(t) for t in out.sequences[0].tolist()]
        return seq[len(prefix):] if seq[:len(prefix)] == list(prefix) else seq

    def fast_run_generate_with_attention(features, prefix, max_new, *, ban_first=None, suppress_tokens=None,
                                         return_logprobs=False):
        if max_new <= 0:
            empty = np.zeros((0, 0), dtype=np.float32)
            return ([], empty, np.zeros((0,), dtype=np.float32)) if return_logprobs else ([], empty)
        enc_out = encode_once(features)
        sup = engine._resolve_suppress(suppress_tokens)
        gen_ids = None
        if lean["on"]:
            set_attn("sdpa")
            try:
                gen_ids = lean_greedy(torch, engine, enc_out.last_hidden_state, prefix, int(max_new), ban_first, sup)
            except Exception as error:
                # Left before the library's loop starts, so the traceback lets go of the tensors.
                lean["on"] = False
                reason = str(error).partition("\n")[0][:300] or type(error).__name__
                print(f"crisperwhisper decoding with the library's loop: {reason}", file=sys.stderr, flush=True)
        if gen_ids is None:
            gen_ids = library_greedy(enc_out, prefix, max_new, ban_first, sup)
        if return_logprobs:
            attn, lps = fast_cross_attention(features, prefix, gen_ids, return_logprobs=True)
            return gen_ids, attn, lps
        return gen_ids, fast_cross_attention(features, prefix, gen_ids, return_logprobs=False)

    def fast_eot_probability(features, prompt_tokens, gen_ids, *, suppress_tokens=None):
        if engine.eot_id is None:
            return None
        content = list(gen_ids)
        while content and content[-1] == engine.eot_id:
            content.pop()
        if not content:
            return None
        enc_out = encode_once(features)
        sup = engine._resolve_suppress(suppress_tokens)
        dec = torch.tensor([list(prompt_tokens) + content], device=engine.device, dtype=torch.long)
        set_attn("sdpa")
        with torch.no_grad():
            dec_out = decoder(input_ids=dec, encoder_hidden_states=enc_out.last_hidden_state, use_cache=False)
            logits = model.proj_out(dec_out.last_hidden_state[:, -1:])[0, 0].float()
            if sup:
                logits[torch.tensor(sup, device=logits.device, dtype=torch.long)] = float("-inf")
            return float(torch.softmax(logits, dim=-1)[engine.eot_id])

    def fast_greedy_stops_and_decode(features, prompt_tokens, *, max_length=256, suppress_tokens=None,
                                     min_new_tokens=0):
        if max_length <= 0:
            return [], None
        enc_out = encode_once(features)
        dec = torch.tensor([list(prompt_tokens)], device=engine.device, dtype=torch.long)
        sup = engine._resolve_suppress(suppress_tokens)
        gate = _EotGate(prefix_len=len(prompt_tokens), eot_id=engine.eot_id, suppress_ids=sup,
                        min_new_tokens=int(min_new_tokens))
        set_attn("sdpa")
        with torch.no_grad():
            out = model.generate(encoder_outputs=enc_out, decoder_input_ids=dec, max_new_tokens=int(max_length),
                                 num_beams=1, do_sample=False, use_cache=True, suppress_tokens=list(sup),
                                 logits_processor=LogitsProcessorList([gate]))
        seq = [int(t) for t in out[0].tolist()]
        gen = seq[len(prompt_tokens):] if seq[:len(prompt_tokens)] == list(prompt_tokens) else seq
        if gen and engine.eot_id is not None and gen[-1] == engine.eot_id:
            gen = gen[:-1]
        return gen, gate.stop_prob

    def fast_token_logprobs_for_tokens(features, prompt_tokens, gen_ids):
        gen_ids = [int(t) for t in gen_ids]
        if not gen_ids:
            return np.zeros((0,), dtype=np.float32)
        enc_out = encode_once(features)
        dec = torch.tensor([list(prompt_tokens) + gen_ids[:-1]], device=engine.device, dtype=torch.long)
        start = len(prompt_tokens) - 1
        set_attn("sdpa")
        with torch.no_grad():
            dec_out = decoder(input_ids=dec, encoder_hidden_states=enc_out.last_hidden_state, use_cache=False)
            logits = model.proj_out(dec_out.last_hidden_state[:, start:start + len(gen_ids)])[0].float()
            ids_t = torch.tensor(gen_ids, device=logits.device, dtype=torch.long)
            return torch.log_softmax(logits, dim=-1).gather(1, ids_t[:, None])[:, 0].cpu().numpy().astype(np.float32)

    engine._run_generate = fast_run_generate
    engine._run_generate_with_attention = fast_run_generate_with_attention
    engine._cross_attention_rows = lambda features, prompt_tokens, gen_ids: fast_cross_attention(
        features, prompt_tokens, gen_ids, return_logprobs=False)
    engine.eot_probability = fast_eot_probability
    engine.greedy_stops_and_decode = fast_greedy_stops_and_decode
    if hasattr(engine, "token_logprobs_for_tokens"):
        engine.token_logprobs_for_tokens = fast_token_logprobs_for_tokens
    engine._clear_encoder_cache = clear_cache
    engine._lean_loop = lean
    set_attn("sdpa")
    return True


def recognizer_on(model, cache, device):
    from crisperwhisper import CrisperWhisperModel

    if device not in _recognizer:
        forget_recognizer()
        recognizer = CrisperWhisperModel(str(model.parent), backend="transformers", device=device,
                                         compute_type="float32" if device == "cpu" else "float16",
                                         cache_dir=str(cache))
        accelerate_engine(getattr(recognizer, "_engine", None))
        _recognizer[device] = recognizer
    return _recognizer[device]


def forget_recognizer():
    for recognizer in _recognizer.values():
        clear = getattr(getattr(recognizer, "_engine", None), "_clear_encoder_cache", None)
        if clear is not None:
            clear()
    _recognizer.clear()


def recognize(pcm, model, cache, language, device):
    import torch

    recognizer = recognizer_on(model, cache, device)
    engine = recognizer._engine
    print(f"crisperwhisper device = {engine.device.type}", file=sys.stderr, flush=True)
    try:
        if language == "auto":
            with torch.inference_mode():
                detected = engine.model.detect_language(input_features=engine.extract_features(pcm[:480_000]))
            language = engine.tokenizer.convert_ids_to_tokens(int(detected.item()))[2:-2]
        if engine.get_language_id(language) is None:
            raise ValueError(f"Unsupported CrisperWhisper language code: {language}")
        return recognizer.transcribe(pcm, sr=16000, language=language, mode="verbatim", word_timestamps=True)
    finally:
        clear = getattr(engine, "_clear_encoder_cache", None)
        if clear is not None:
            clear()


def release_device_cache(torch, device):
    gc.collect()
    try:
        getattr(torch, device).empty_cache()
    except (AttributeError, RuntimeError):
        # A device which became unavailable can also refuse cache cleanup.
        pass


def recognize_locally(pcm, model, cache, language, torch, progress):
    device = preferred_device(torch)
    if device != "cpu":
        try:
            return recognize(pcm, model, cache, language, device)
        except (RuntimeError, TypeError) as error:
            # Unavailable operations and GPU allocation failures are RuntimeError. An unsupported
            # MPS tensor dtype raises TypeError during tensor transfer instead.
            # Leave the exception scope before reloading so its traceback releases the model tensors.
            print(f"crisperwhisper fallback = {device}", file=sys.stderr, flush=True)
            reason = str(error).partition("\n")[0][:300] or type(error).__name__
            print(f"GPU recognition failed: {reason}", file=sys.stderr, flush=True)
        forget_recognizer()
        release_device_cache(torch, device)
        if progress:
            print("progress = 0%", file=sys.stderr, flush=True)
    return recognize(pcm, model, cache, language, "cpu")


def transcribe_file(wav, prefix, language, model, cache, torch, load_audio):
    pcm = load_audio(str(wav))
    language = language.lower()
    words = []
    if len(pcm):
        duration = len(pcm) / 16000
        pieces = sounding_pieces(quiet_steps(pcm), duration)
        whole = len(pieces) == 1 and pieces[0].source == 0 and pieces[0].length == duration
        if pieces and not whole:
            heard = sum(p.length for p in pieces)
            print(f"crisperwhisper quiet = {duration - heard:.1f} s of {duration:.1f} s not read", file=sys.stderr, flush=True)
            pcm = compacted(pcm, pieces)
        if pieces:
            result = recognize_locally(pcm, model, cache, language, torch, progress_wanted)
            language = result.language
            words = reconcile(result.text, result.words, len(pcm) / 16000, language)
            if not whole:
                words = restore_times(words, pieces)
    save_json(whisper_json(language, words), prefix)
    if progress_wanted:
        print("progress = 100%", file=sys.stderr, flush=True)


def prepare_runtime(model, threads):
    cache = model.parent.parent / "cache"
    cache.mkdir(exist_ok=True)
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                      HF_HOME=str(cache / "hf"), XDG_CACHE_HOME=str(cache), TORCH_HOME=str(cache / "torch"),
                      MPLCONFIGDIR=str(cache / "matplotlib"), TOKENIZERS_PARALLELISM="false")
    import torch
    from crisperwhisper.audio import load_audio

    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    logger = logging.getLogger("crisperwhisper.longform.continuation")
    logger.setLevel(logging.INFO)
    logger.addHandler(ChunkProgress())
    logger.propagate = False
    return cache, torch, load_audio


def serve(model, threads, requests=None):
    """Answer requests, one JSON line each on stdin, until stdin closes: {"id", "wav", "out", "language", "progress"}
    writes `out`.json as a run with `-f wav -of out` does, and one JSON line goes back on stdout, {"id", "ok": true}
    or {"id", "error"}. Anything else the libraries print goes to stderr. A request that fails ends the worker, so the
    next starts with nothing left over from it.

    Before each reply, the line `scarlet-crisper-end <id>` closes the request's stderr, and the reply says so with
    "stderr_end": true. The engine reads the two pipes separately, and on Windows the reply often arrives first: it
    waits for both, so a request's last progress lines stay with it rather than going to the next request."""
    global progress_wanted
    if requests is None:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8")
        requests = sys.stdin
    replies = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    runtime = None

    def reply(**fields):
        sys.stderr.write(f"scarlet-crisper-end {fields.get('id')}\n")
        sys.stderr.flush()
        replies.write(json.dumps({**fields, "stderr_end": True}, ensure_ascii=False) + "\n")
        replies.flush()

    while True:
        request = {}
        try:
            line = requests.readline()
            if not line:
                return 0
            if not line.strip():
                continue
            request = json.loads(line)
            progress_wanted = bool(request.get("progress"))
            # Hold a macOS ASR slot only while actively loading/decoding so idle workers never block other libraries.
            with local_asr_slot():
                if runtime is None:
                    runtime = prepare_runtime(model, threads)
                cache, torch, load_audio = runtime
                try:
                    transcribe_file(Path(request["wav"]), Path(request["out"]), request.get("language") or "auto",
                                    model, cache, torch, load_audio)
                finally:
                    # The weights stay. What the decode left in the device's cache goes back while the worker waits.
                    release_device_cache(torch, preferred_device(torch))
        except Exception as error:
            reply(id=request.get("id") if isinstance(request, dict) else None,
                  error=str(error).partition("\n")[0][:500] or type(error).__name__)
            return 1
        reply(id=request.get("id"), ok=True)


def main():
    global progress_wanted
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version="CrisperWhisper 2.0 local Scarlet adapter")
    parser.add_argument("-m", required=True, type=Path, metavar="MODEL_SAFETENSORS")
    parser.add_argument("-f", type=Path, metavar="WAV")
    parser.add_argument("-of", type=Path, metavar="OUTPUT_PREFIX")
    parser.add_argument("-ojf", action="store_true")
    parser.add_argument("-np", action="store_true")
    parser.add_argument("-l", default="auto", metavar="LANGUAGE")
    parser.add_argument("-t", type=int, default=8, metavar="THREADS")
    parser.add_argument("-mc", type=int, choices=[0], metavar="0")
    parser.add_argument("--prompt", help="Scarlet’s disfluency-style prompt uses native verbatim mode.")
    parser.add_argument("-pp", action="store_true", help="Print Scarlet-compatible progress to stderr.")
    parser.add_argument("--serve", action="store_true", help="Keep the model loaded and read requests from stdin.")
    args = parser.parse_args()

    if args.t < 1:
        parser.error("The thread count must be positive.")
    model = args.m.expanduser().resolve()
    if model.name != "model.safetensors" or not model.is_file():
        parser.error("Select this local model's model.safetensors file.")
    if args.serve:
        sys.exit(serve(model, args.t))
    if not (args.f and args.of and args.ojf):
        parser.error("Give -f, -of and -ojf, or --serve.")
    if not args.f.is_file():
        parser.error(f"Input audio does not exist: {args.f}")
    if not args.of.parent.is_dir():
        parser.error(f"Output folder does not exist: {args.of.parent}")
    with local_asr_slot():
        cache, torch, load_audio = prepare_runtime(model, args.t)
        progress_wanted = args.pp
        transcribe_file(args.f, args.of, args.l, model, cache, torch, load_audio)


if __name__ == "__main__":
    main()
