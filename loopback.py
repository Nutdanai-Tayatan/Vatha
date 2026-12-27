"""Capture Windows render audio as 16 kHz mono PCM."""
import ctypes as c
from ctypes import wintypes as w
import threading
from time import perf_counter_ns
import uuid

P = c.c_void_p
U32 = c.c_uint32
U64 = c.c_uint64
HRESULT = c.c_long
CALL = c.WINFUNCTYPE
ole = c.WinDLL("ole32")
activate = c.WinDLL("Mmdevapi").ActivateAudioInterfaceAsync


class Guid(c.Structure):
    _fields_ = [("bytes", c.c_ubyte * 16)]

    @classmethod
    def parse(cls, value):
        return cls.from_buffer_copy(uuid.UUID(value).bytes_le)


class WaveFormat(c.Structure):
    _pack_ = 1
    _fields_ = [
        ("tag", w.WORD), ("channels", w.WORD), ("rate", U32), ("bytes_sec", U32),
        ("align", w.WORD), ("bits", w.WORD), ("extra", w.WORD),
    ]


class Blob(c.Structure):
    _fields_ = [("length", U32), ("data", P)]


class Variant(c.Structure):
    _fields_ = [("type", w.WORD), ("reserved", w.WORD * 3), ("blob", Blob)]


class Activation(c.Structure):
    _fields_ = [("type", U32), ("pid", U32), ("mode", U32)]


def method(obj, index, restype, *args):
    table = c.cast(obj, c.POINTER(c.POINTER(P))).contents
    return CALL(restype, P, *args)(table[index])


def checked(result, operation):
    if result < 0:
        raise RuntimeError(f"{operation}: HRESULT 0x{result & 0xffffffff:08X}")


AUDIO_CLIENT = Guid.parse("1cb9ad4c-dbfa-4c32-b178-c2f568a703b2")
CAPTURE_CLIENT = Guid.parse("c8adbd64-e71e-48a0-a4de-185c395cd317")
SUPPORTED = {
    uuid.UUID(value).bytes_le for value in (
        "00000000-0000-0000-c000-000000000046",
        "94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90",
        "41d949ab-9862-444a-80f6-c261334da5eb",
    )
}
activate.argtypes = [w.LPCWSTR, c.POINTER(Guid), c.POINTER(Variant), P, c.POINTER(P)]
activate.restype = HRESULT


def process_audio(pid, stop, on_pcm, ready, *, exclude_tree=False, timed=False):
    checked(ole.CoInitializeEx(None, 0), "CoInitializeEx")
    audio, operation, capture = P(), P(), P()
    completed = threading.Event()
    result = []

    @CALL(HRESULT, P, c.POINTER(Guid), c.POINTER(P))
    def query(instance, iid, out):
        out[0] = None
        if bytes(iid.contents.bytes) not in SUPPORTED:
            return -2147467262
        out[0] = instance
        return 0

    @CALL(U32, P)
    def reference(_instance):
        return 2

    @CALL(HRESULT, P, P)
    def completion(_instance, operation_ptr):
        hr = HRESULT()
        result.append(method(operation_ptr, 3, HRESULT, c.POINTER(HRESULT), c.POINTER(P))(
            operation_ptr, c.byref(hr), c.byref(audio)))
        result.append(hr.value)
        completed.set()
        return 0

    callbacks = (P * 4)(*[c.cast(fn, P) for fn in (query, reference, reference, completion)])
    handler = c.cast(c.pointer(c.cast(callbacks, c.POINTER(P))), P)
    params = Activation(1, pid, int(exclude_tree))
    variant = Variant(65, (w.WORD * 3)(), Blob(c.sizeof(params), c.cast(c.pointer(params), P)))
    running = False
    try:
        checked(activate("VAD\\Process_Loopback", c.byref(AUDIO_CLIENT), c.byref(variant),
                         handler, c.byref(operation)), "Activate Windows audio loopback")
        # COM can invoke the callback after a delayed activation. Keep the handler alive.
        completed.wait()
        for status in result:
            checked(status, "GetActivateResult")
        fmt = WaveFormat(1, 1, 16000, 32000, 2, 16, 0)
        checked(method(audio, 3, HRESULT, U32, U32, c.c_int64, c.c_int64, P, P)(
            audio, 0, 0x80020000, 2_000_000, 0, c.byref(fmt), None), "Initialize loopback")
        checked(method(audio, 14, HRESULT, c.POINTER(Guid), c.POINTER(P))(
            audio, c.byref(CAPTURE_CLIENT), c.byref(capture)), "Get capture client")
        checked(method(audio, 10, HRESULT)(audio), "Start loopback")
        running = True
        ready()
        next_packet = method(capture, 5, HRESULT, c.POINTER(U32))
        get_buffer = method(capture, 3, HRESULT, c.POINTER(P), c.POINTER(U32),
                            c.POINTER(U32), c.POINTER(U64), c.POINTER(U64))
        release_buffer = method(capture, 4, HRESULT, U32)
        while not stop.wait(0.01):
            size = U32()
            checked(next_packet(capture, c.byref(size)), "Read application audio")
            while size.value and not stop.is_set():
                data, frames, flags, qpc = P(), U32(), U32(), U64()
                checked(get_buffer(capture, c.byref(data), c.byref(frames), c.byref(flags),
                                   None, c.byref(qpc) if timed else None), "Get audio packet")
                try:
                    pcm = bytes(frames.value * 2) if flags.value & 2 else c.string_at(data, frames.value * 2)
                finally:
                    checked(release_buffer(capture, frames), "Release audio packet")
                if timed:
                    stamp = (qpc.value * 100 if qpc.value and not flags.value & 4
                             else perf_counter_ns() - frames.value * 62_500)
                    on_pcm(pcm, stamp, bool(flags.value & 1))
                else:
                    on_pcm(pcm)
                checked(next_packet(capture, c.byref(size)), "Read next audio packet")
    finally:
        if running:
            method(audio, 11, HRESULT)(audio)
        for obj in (capture, audio, operation):
            if obj:
                method(obj, 2, U32)(obj)
        ole.CoUninitialize()
