"""Capture two Windows audio sources on a shared clock for Web Speech."""
import asyncio
from collections import deque
from functools import partial
import math
import os
from struct import Struct
import threading
from time import perf_counter_ns

from faster_whisper.vad import get_vad_model
import numpy as np
from scipy.signal import resample_poly

from loopback import process_audio

RATE = 16_000
SAMPLE_NS = 62_500
FRAME_SAMPLES = 2048
FRAME_NS = FRAME_SAMPLES * SAMPLE_NS
FRAME_BYTES = FRAME_SAMPLES * 2
SILENCE_FRAMES = 5
MAX_TURN_NS = 20_000_000_000
PACKET_HEADER = Struct("<BI")


class VoiceTrack:
    def __init__(self, index, origin, emit, detector, record=None):
        self.index = index
        self.origin = origin
        self.emit = emit
        self.detector = detector
        self.record = record
        self.frames = bytearray()
        self.frame_ns = None
        self.history = deque(maxlen=8)
        self.pre_roll = deque(maxlen=2)
        self.turn = None
        self.turn_count = 0
        self.quiet = 0
        self.last_level = 0

    def event(self, kind, **fields):
        self.emit({"type": kind, "track": self.index, **fields})

    def packet(self, pcm):
        self.emit(PACKET_HEADER.pack(self.index, self.turn["id"]) + pcm)

    def accept(self, pcm, rate, stamp, discontinuity=False):
        if not pcm:
            return
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        if rate != RATE:
            samples = resample_poly(samples, RATE, rate)
            pcm = np.clip(samples, -32768, 32767).astype("<i2").tobytes()
        if stamp < self.origin:
            leading = math.ceil((self.origin - stamp) / SAMPLE_NS)
            if leading >= len(samples):
                return
            pcm = pcm[leading * 2:]
            samples = samples[leading:]
            stamp += leading * SAMPLE_NS
        if self.record:
            self.record(self.index, pcm, stamp - self.origin)
        level_at = max(self.last_level, stamp)
        if not self.last_level or level_at - self.last_level >= 95_000_000:
            self.last_level = level_at
            self.event("meter", level=float(np.sqrt(np.mean(np.square(samples / 32768)))))
        if self.frame_ns is not None:
            expected = self.frame_ns + len(self.frames) // 2 * SAMPLE_NS
            if discontinuity or abs(stamp - expected) > 45_000_000:
                self.flush()
        if self.frame_ns is None:
            self.frame_ns = stamp
        self.frames.extend(pcm)
        while len(self.frames) >= FRAME_BYTES:
            frame = bytes(self.frames[:FRAME_BYTES])
            del self.frames[:FRAME_BYTES]
            self.classify(frame, self.frame_ns)
            self.frame_ns += FRAME_NS

    def classify(self, frame, stamp):
        self.history.append(frame)
        samples = np.frombuffer(b"".join(self.history), dtype="<i2").astype(np.float32) / 32768
        voiced = np.flatnonzero(self.detector(samples)[-4:] >= .45)
        if voiced.size:
            voice_start = stamp + int(voiced[0]) * 512 * SAMPLE_NS
            voice_end = stamp + (int(voiced[-1]) + 1) * 512 * SAMPLE_NS
            if self.turn is None:
                self.turn_count += 1
                self.turn = {"id": self.turn_count, "start": voice_start, "end": voice_end}
                self.event("turn_start", id=self.turn_count, start=self.seconds(voice_start))
                for preceding in self.pre_roll:
                    self.packet(preceding)
                self.pre_roll.clear()
            self.turn["end"] = voice_end
            self.quiet = 0
        else:
            self.quiet += 1
        if self.turn:
            self.packet(frame)
            if self.quiet >= SILENCE_FRAMES or stamp - self.turn["start"] >= MAX_TURN_NS:
                self.finish_turn()
        else:
            self.pre_roll.append(frame)

    def seconds(self, stamp):
        return round((stamp - self.origin) / 1_000_000_000, 6)

    def finish_turn(self):
        if self.turn:
            self.event("turn_end", id=self.turn["id"], end=self.seconds(self.turn["end"]))
            self.turn = None
        self.quiet = 0

    def idle(self, now):
        # A silent Windows output endpoint may stop delivering packets altogether.
        if self.frame_ns is not None and now - self.frame_ns > FRAME_NS * SILENCE_FRAMES:
            self.flush()

    def flush(self):
        if self.turn and self.frames:
            self.packet(bytes(self.frames))
        self.finish_turn()
        self.frames.clear()
        self.history.clear()
        self.pre_roll.clear()
        self.frame_ns = None
        self.event("meter", level=0)


class WindowsConversation:
    def __init__(self, mic, capture_microphone, record=None):
        self.loop = asyncio.get_running_loop()
        self.messages = asyncio.Queue()
        self.stop = threading.Event()
        self.failed = asyncio.Event()
        self.mic = mic
        self.capture_microphone = capture_microphone
        self.record = record
        self.threads = []
        self.ticker = None

    def start(self):
        detection = get_vad_model()
        self.origin = perf_counter_ns()
        self.tracks = [VoiceTrack(i, self.origin, self.messages.put_nowait, detection, self.record)
                       for i in range(2)]
        self.ticker = asyncio.create_task(self.poll_silence())
        for index, capture in enumerate((self.input, self.output)):
            worker = threading.Thread(target=self.capture, args=(index, capture), daemon=True)
            self.threads.append(worker)
            worker.start()

    def capture(self, index, capture):
        track = self.tracks[index]

        def ready():
            self.loop.call_soon_threadsafe(partial(track.event, "ready"))

        try:
            capture(ready)
        except Exception as error:
            self.loop.call_soon_threadsafe(self.capture_failed, index, str(error))

    def capture_failed(self, index, error):
        self.tracks[index].event("error", text=error)
        self.failed.set()

    def input(self, ready):
        mic = self.mic
        next_timestamp = None

        def callback(data, frames, timing, status):
            nonlocal next_timestamp
            overflow = bool(status.input_overflow)
            if next_timestamp is None or overflow:
                lag = timing.currentTime - timing.inputBufferAdcTime
                if not timing.inputBufferAdcTime or not 0 <= lag < 1:
                    lag = frames / mic["rate"]
                observed = perf_counter_ns() - round(lag * 1_000_000_000)
                next_timestamp = max(next_timestamp or observed, observed)
            stamp = next_timestamp
            # Adjacent callbacks contain adjacent samples unless Windows reports an overflow.
            next_timestamp += round(frames * 1_000_000_000 / mic["rate"])
            self.loop.call_soon_threadsafe(self.tracks[0].accept, bytes(data), mic["rate"],
                                           stamp, overflow)

        self.capture_microphone(mic, self.stop, callback, ready)

    def output(self, ready):
        def packet(pcm, stamp, discontinuity):
            self.loop.call_soon_threadsafe(self.tracks[1].accept, pcm, RATE, stamp, discontinuity)

        process_audio(os.getpid(), self.stop, packet, ready, exclude_tree=True, timed=True)

    async def poll_silence(self):
        while not self.stop.is_set():
            await asyncio.sleep(.1)
            now = perf_counter_ns()
            for track in self.tracks:
                track.idle(now)

    async def finish(self):
        self.stop.set()
        await asyncio.gather(*(asyncio.to_thread(worker.join) for worker in self.threads))
        if self.ticker:
            await self.ticker
        for track in self.tracks:
            track.flush()
