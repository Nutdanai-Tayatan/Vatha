"""Windows hotkey and Linkus render-audio activity detection."""
import ctypes as c
from ctypes import wintypes as w
import threading
import time

from comtypes import COMError
import psutil
from pycaw.constants import DEVICE_STATE, EDataFlow
from pycaw.pycaw import AudioUtilities, IAudioMeterInformation, IAudioSessionControl2

from loopback import checked, ole

HOTKEY_LABEL = "Ctrl + Alt + Shift + V"
WM_HOTKEY = 0x0312
WM_QUIT = 0x0012
MODIFIERS = 0x4000 | 0x0001 | 0x0002 | 0x0004
user = c.WinDLL("user32", use_last_error=True)
kernel = c.WinDLL("kernel32")


class Hotkey(threading.Thread):
    def __init__(self, emit):
        super().__init__(daemon=True)
        self.emit = emit
        self.thread_id = None

    def run(self):
        message = w.MSG()
        user.PeekMessageW(c.byref(message), None, 0, 0, 0)
        self.thread_id = kernel.GetCurrentThreadId()
        if not user.RegisterHotKey(None, 1, MODIFIERS, ord("V")):
            self.emit("hotkey_error", f"ลงทะเบียนคีย์ลัดไม่ได้ ({c.get_last_error()})")
            return
        try:
            self.emit("hotkey_ready")
            while user.GetMessageW(c.byref(message), None, 0, 0) > 0:
                if message.message == WM_HOTKEY and message.wParam == 1:
                    self.emit("toggle")
        finally:
            user.UnregisterHotKey(None, 1)

    def close(self):
        if self.thread_id and self.is_alive():
            user.PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0)


class Activity:
    """One prompt per period of sustained application audio."""
    def __init__(self):
        self.last_audible = None
        self.notified = False

    def update(self, peak, now):
        previous = self.last_audible
        if previous is not None and now - previous >= 25:
            self.notified = False
        if peak < .008:
            return False
        self.last_audible = now
        # Voice turns contain short pauses between polls. Treat a strong peak
        # or two quieter peaks within three seconds as application activity.
        if self.notified or (peak < .035 and (previous is None or now - previous > 3)):
            return False
        self.notified = True
        return True


def process_ids(roots):
    result = set(roots)
    for pid in roots:
        try:
            result.update(child.pid for child in psutil.Process(pid).children(recursive=True))
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return result


def render_peak(pids):
    maximum = 0.
    devices = AudioUtilities.GetAllDevices(EDataFlow.eRender.value, DEVICE_STATE.ACTIVE.value)
    for device in devices:
        try:
            sessions = device.AudioSessionManager.GetSessionEnumerator()
            for index in range(sessions.GetCount()):
                control = sessions.GetSession(index)
                if control.QueryInterface(IAudioSessionControl2).GetProcessId() in pids:
                    peak = control.QueryInterface(IAudioMeterInformation).GetPeakValue()
                    maximum = max(maximum, peak)
        except (COMError, AttributeError):
            # An endpoint can disappear during a Bluetooth profile change.
            continue
    return maximum


def watch_audio(roots, stop, emit, enabled):
    try:
        checked(ole.CoInitializeEx(None, 0), "Initialize Windows detector")
        try:
            detection = Activity()
            previous_inputs = None
            check_inputs_at = 0.
            while not stop.wait(.35):
                now = time.monotonic()
                if now >= check_inputs_at:
                    check_inputs_at = now + 2
                    try:
                        enumerator = AudioUtilities.GetDeviceEnumerator()
                        devices = enumerator.EnumAudioEndpoints(EDataFlow.eCapture.value, DEVICE_STATE.ACTIVE.value)
                        ids = sorted(devices.Item(i).GetId() for i in range(devices.GetCount()))
                        if previous_inputs is not None and ids != previous_inputs:
                            emit("devices_changed")
                        previous_inputs = ids
                    except COMError:
                        pass
                if not enabled.is_set():
                    continue
                pids = process_ids(roots())
                try:
                    peak = render_peak(pids) if pids else 0.
                except COMError:
                    continue
                if detection.update(peak, time.monotonic()):
                    emit("activity")
        finally:
            ole.CoUninitialize()
    except Exception as error:
        emit("detector_error", str(error))
