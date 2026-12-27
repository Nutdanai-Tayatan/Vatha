"""Vatha tray app for explicit work-call recording and local microphone tests."""
import asyncio
import ctypes as c
import json
import logging
import os
from pathlib import Path
from queue import SimpleQueue
import threading
import tkinter as tk
from tkinter import messagebox, ttk
import webbrowser

from PIL import Image, ImageDraw
import pystray

from app import MIC_TEST, MODEL, WINDOWS_AUDIO, Session, WhisperModel, audio_devices, targets
from call_archive import Archive, pending_calls, remove_uploaded_call
from desktop_calls import DesktopCall
from mic_live import MIC_LIVE, MicComparisonSession
from windows import HOTKEY_LABEL, Hotkey, watch_audio

PREFERENCES = Path(__file__).with_name("desktop-settings.json")
LOG = logging.getLogger("vatha.desktop")
FOLLOW_WINDOWS = "ตามค่าเริ่มต้น Windows"
HISTORY_URL = os.environ.get("VATHA_HISTORY_URL", "http://127.0.0.1:38825/history")
TRACK_TITLES = {"agent": "ฝั่งผม · ไมค์", "remote": "เสียงจากเครื่อง · Windows"}
MIC_TITLES = {"agent": "วิธีใหม่ · แบ่งตามจังหวะพูด", "remote": "วิธีเดิม · ตัดทุก 3 วินาที"}


def choose_microphone(current, names):
    if current == FOLLOW_WINDOWS or current in names:
        return current
    if not names:
        return current
    if not current:
        return next((n for n in names if "headset" in n.lower()), None) or next(
            (n for n in names if "steam" not in n.lower()), names[0])
    # If the saved headset is gone, use the single headset Windows now sees.
    headsets = [name for name in names if "headset" in name.lower()]
    if "headset" in current.lower() and len(headsets) == 1:
        return headsets[0]
    return current


def load_preferences():
    try:
        data = json.loads(PREFERENCES.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


class Capture:
    def __init__(self, emit):
        self.emit = emit
        self.loop = asyncio.new_event_loop()
        self.session = None
        self.model = None
        self.mic_take = None
        self.archive = Archive()
        self.call_task = None
        self.uploading = False
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.submit(self.retry_uploads())

    def submit(self, operation):
        result = asyncio.run_coroutine_threadsafe(operation, self.loop)
        def report(done):
            error = done.exception()
            if error:
                self.emit("error", str(error))
        result.add_done_callback(report)

    async def publish(self, **event):
        self.emit("capture", event)

    async def begin(self, microphone, mode):
        if self.session:
            raise RuntimeError("หยุดเซสชันก่อนเริ่มใหม่")
        inputs, _ = audio_devices()
        device = next((item for item in inputs if
                       (item["default"] if microphone == FOLLOW_WINDOWS else item["name"] == microphone)), None)
        if not device:
            raise RuntimeError("ไม่พบไมค์ที่เลือก กรุณากดค้นหาไมค์ใหม่")
        if mode == WINDOWS_AUDIO:
            if not self.archive.session:
                raise RuntimeError("ลงชื่อเข้าใช้ Vatha ก่อนเริ่มบันทึกสาย")
            call = DesktopCall(device, self.archive.session, self.publish)
            self.session = call
            self.call_task = asyncio.create_task(call.run())
            self.call_task.add_done_callback(lambda task: self.submit(self.call_finished(task)))
            self.emit("started", mode)
            return
        if mode != MIC_TEST and not self.model:
            if not (MODEL / "model.bin").is_file():
                raise RuntimeError("ไม่พบโมเดลบนเครื่อง กรุณารัน setup.ps1")
            self.model = await asyncio.to_thread(WhisperModel, str(MODEL), device="cpu",
                                                 compute_type="int8", cpu_threads=3, num_workers=2)
        LOG.info("Opening microphone %s", device["name"])
        if mode == MIC_LIVE:
            session = MicComparisonSession(self, device, "th")
        else:
            session = Session(self, mode, device, "th")
        session.start(None)
        self.session = session
        if mode != MIC_TEST:
            self.mic_take = None
        self.emit("started", mode)

    async def end(self):
        stats = None
        if isinstance(self.session, DesktopCall):
            self.session.stop.set()
            return
        if self.session:
            await self.session.finish()
            if isinstance(self.session, MicComparisonSession):
                self.mic_take = self.session
                stats = self.mic_take.result()
            self.session = None
        self.emit("stopped", stats)

    async def call_finished(self, task):
        if self.call_task is not task:
            return
        self.call_task = self.session = None
        try:
            manifest = task.result()
        except (OSError, RuntimeError) as error:
            LOG.warning("Call could not be finalized: %s", type(error).__name__)
            self.emit("error", str(error))
            return
        self.emit("call_queued" if manifest else "call_empty")
        if manifest:
            await self.upload_pending()

    async def retry_uploads(self):
        while True:
            await self.upload_pending()
            await asyncio.sleep(30)

    async def upload_pending(self):
        if self.uploading or not self.archive.session:
            return
        self.uploading = True
        try:
            for directory, manifest in pending_calls():
                if not self.archive.session or manifest["owner_id"] != self.archive.session["owner_id"]:
                    continue
                try:
                    await self.archive.upload(directory, manifest)
                    remove_uploaded_call(directory)
                except (OSError, RuntimeError) as error:
                    self.emit("archive_update", (str(error) + " · เก็บไว้รอส่งใหม่", False))
                else:
                    suffix = " · ข้อความไม่ครบ" if manifest["transcript_status"] == "partial" else ""
                    self.emit("archive_update", ("บันทึกขึ้น Vatha แล้ว" + suffix, True))
        finally:
            self.uploading = False

    async def sign_in(self, email, password):
        try:
            await self.archive.sign_in(email, password)
        except (OSError, RuntimeError) as error:
            self.emit("auth_error", str(error))
            return
        self.emit("account", email)
        await self.upload_pending()

    async def sign_out(self):
        await self.archive.sign_out()
        self.emit("account", "")

    async def compare(self):
        lines = await asyncio.to_thread(self.mic_take.legacy_comparison)
        self.emit("compared", lines)


class Desktop:
    def __init__(self, root):
        self.root = root
        root.title("Vatha · Windows Audio")
        root.geometry("930x600")
        root.minsize(720, 450)
        root.configure(bg="#f2f6f5")
        root.protocol("WM_DELETE_WINDOW", root.withdraw)
        self.events = SimpleQueue()
        self.capture = Capture(self.emit)
        self.hotkey = Hotkey(self.emit)
        self.watch_stop = threading.Event()
        self.watch_enabled = threading.Event()
        self.popup = None
        self.recording_overlay = None
        self.login_window = None
        self.mode = None
        self.busy = False
        self.comparison_ready = False
        self.exiting = False
        self.preferences = load_preferences()
        self.microphone = tk.StringVar(value=self.preferences.get("microphone", ""))
        self.detect = tk.BooleanVar(value=self.preferences.get("detect_linkus", True))
        self.status = tk.StringVar(value="พร้อม · กดเริ่มถอดเสียงได้จากทุกแอป")
        self.draft = tk.StringVar()
        self.shortcut = tk.StringVar(value=HOTKEY_LABEL)
        self.account = tk.StringVar(value=(self.capture.archive.session or {}).get("email", ""))
        self.tracks = {}
        self.track_panels = {}
        self.seen = set()
        self.devices_pending = False
        self.build()
        self.refresh()
        self.set_detection()
        self.refresh_buttons()
        self.tray = pystray.Icon("Vatha", self.icon_image(), "Vatha · พร้อม", pystray.Menu(
            pystray.MenuItem("เปิด Vatha", lambda *_: self.emit("show"), default=True),
            pystray.MenuItem("เริ่ม / หยุดถอดเสียง", lambda *_: self.emit("toggle")),
            pystray.MenuItem("ประวัติสาย", lambda *_: self.emit("history")),
            pystray.MenuItem("ออกจาก Vatha", lambda *_: self.emit("quit")),
        ))
        threading.Thread(target=self.tray.run, daemon=True).start()
        threading.Thread(target=watch_audio, args=(lambda: targets("linkus"), self.watch_stop,
                                                   self.emit, self.watch_enabled), daemon=True).start()
        self.hotkey.start()
        root.after(60, self.drain)

    @staticmethod
    def icon_image(recording=False):
        image = Image.new("RGBA", (64,64), "#ad3434" if recording else "#204f47")
        pen = ImageDraw.Draw(image)
        pen.line([(14,34),(22,34),(28,17),(36,48),(42,34),(50,34)],
                 fill="#e0fff1", width=5, joint="curve")
        return image

    def build(self):
        style = ttk.Style(self.root)
        style.theme_use("vista")
        body = ttk.Frame(self.root, padding=20)
        body.pack(fill="both", expand=True)
        ttk.Label(body, text="Vatha", font=("Segoe UI", 23, "bold")).pack(anchor="w")
        ttk.Label(body, text="ไมค์และเสียงออก Windows · Soniox · ประวัติบน Supabase").pack(anchor="w", pady=(0,12))
        account_row = ttk.Frame(body)
        account_row.pack(fill="x", pady=(0,8))
        self.account_btn = ttk.Button(account_row, command=self.account_action)
        self.account_btn.pack(side="left")
        ttk.Label(account_row, textvariable=self.account).pack(side="left", padx=8)
        ttk.Button(account_row, text="เปิดประวัติสาย", command=lambda: webbrowser.open(HISTORY_URL)).pack(side="left")
        setup = ttk.Frame(body)
        setup.pack(fill="x", pady=(0,8))
        ttk.Label(setup, text="ไมค์").pack(side="left", padx=(0,8))
        self.selector = ttk.Combobox(setup, textvariable=self.microphone, width=35, state="readonly")
        self.selector.pack(side="left")
        self.selector.bind("<<ComboboxSelected>>", lambda _: self.save())
        self.refresh_btn = ttk.Button(setup, text="ค้นหาไมค์ใหม่", command=self.refresh)
        self.refresh_btn.pack(side="left", padx=6)
        self.test_btn = ttk.Button(setup, text="ทดสอบไมค์", command=lambda: self.begin(MIC_TEST))
        self.test_btn.pack(side="left")
        self.check = ttk.Checkbutton(body, text="แจ้งเตือนเมื่อพบเสียงจาก Linkus", variable=self.detect, command=self.set_detection)
        self.check.pack(anchor="w")
        ttk.Label(body, text="แจ้งคู่สนทนาก่อนเริ่ม · Vatha จะบันทึกไมค์และเสียงที่เล่นจากทุกแอป",
                  wraplength=760).pack(anchor="w", pady=(3,0))
        controls = ttk.Frame(body)
        controls.pack(fill="x", pady=(9,8))
        self.record_btn = ttk.Button(controls, text="ถอดไมค์และเสียงเครื่อง", command=self.toggle)
        self.record_btn.pack(side="left")
        ttk.Label(controls, textvariable=self.shortcut).pack(side="left", padx=10)
        self.mic_btn = ttk.Button(controls, text="ถอดเสียงสดจากไมค์", command=self.toggle_mic)
        self.mic_btn.pack(side="left", padx=(5, 8))
        self.compare_btn = ttk.Button(controls, text="เทียบกับวิธีเดิม", command=self.compare)
        self.compare_btn.pack(side="left")
        ttk.Label(body, textvariable=self.status, wraplength=760).pack(anchor="w", pady=(0,10))
        columns = ttk.Frame(body)
        columns.pack(fill="both", expand=True)
        columns.columnconfigure((0,1), weight=1, uniform="track")
        columns.rowconfigure(0, weight=1)
        for i, (key, title) in enumerate(TRACK_TITLES.items()):
            track = ttk.LabelFrame(columns, text=title, padding=10)
            track.grid(row=0,column=i,sticky="nsew",padx=(0,7) if i == 0 else (7,0))
            meter = ttk.Progressbar(track, maximum=.05)
            meter.pack(fill="x")
            state = tk.StringVar(value="รอเริ่ม")
            state_label = ttk.Label(track, textvariable=state, wraplength=300)
            state_label.pack(anchor="w", pady=7)
            if key == "agent":
                self.draft_label = ttk.Label(track, textvariable=self.draft, wraplength=300)
            else:
                self.remote_state_label = state_label
            text = tk.Text(track, width=24, height=7, wrap="word", state="disabled", font=("Segoe UI", 11),
                           relief="flat", padx=8, pady=8, background="#ffffff")
            text.pack(fill="both", expand=True)
            self.tracks[key] = (meter,state,text)
            self.track_panels[key] = track

    def refresh(self):
        try:
            inputs, _ = audio_devices(refresh=True)
        except Exception as error:
            self.status.set(str(error))
            return
        names = [d["name"] for d in inputs]
        self.selector["values"] = [FOLLOW_WINDOWS, *names]
        previous = self.microphone.get()
        selected = choose_microphone(previous, names)
        if selected != previous:
            self.microphone.set(selected)
            self.save()
        if selected not in names and selected != FOLLOW_WINDOWS:
            self.status.set("ไมค์เดิมไม่พร้อม · เลือกไมค์ใหม่จากรายการ")
            return False
        if selected == FOLLOW_WINDOWS and not any(d["default"] for d in inputs):
            self.status.set("ไม่พบไมค์เริ่มต้นของ Windows · เลือกไมค์จากรายการ")
            return False
        if selected != previous:
            self.status.set(f"เลือกไมค์ {selected} แล้ว · กดทดสอบไมค์ได้")
        return True

    def save(self):
        temp = PREFERENCES.with_suffix(".tmp")
        try:
            temp.write_text(json.dumps({"microphone":self.microphone.get(),
                                        "detect_linkus":self.detect.get()}, ensure_ascii=False), encoding="utf-8")
            temp.replace(PREFERENCES)
        except OSError as error:
            self.status.set(f"บันทึกการตั้งค่าไม่สำเร็จ · {error}")

    def set_detection(self):
        if self.detect.get():
            self.watch_enabled.set()
        else:
            self.watch_enabled.clear()
            self.dismiss()
        self.save()

    def refresh_buttons(self):
        self.account_btn.configure(text="ออกจากบัญชี" if self.account.get() else "ลงชื่อเข้าใช้",
                                   state="disabled" if self.mode or self.busy else "normal")
        self.test_btn.configure(state="disabled" if self.mode or self.busy else "normal")
        self.refresh_btn.configure(state="disabled" if self.mode or self.busy else "normal")
        self.selector.configure(state="disabled" if self.mode or self.busy else "readonly")
        self.record_btn.configure(state="disabled" if self.busy or self.mode == MIC_LIVE else "normal",
                                  text=("หยุดทดสอบไมค์" if self.mode == MIC_TEST else
                                        "หยุดถอดเสียง" if self.mode == WINDOWS_AUDIO else "ถอดไมค์และเสียงเครื่อง"))
        self.mic_btn.configure(state="disabled" if self.busy or self.mode not in (None, MIC_LIVE) else "normal",
                               text="หยุดถอดเสียงไมค์" if self.mode == MIC_LIVE else "ถอดเสียงสดจากไมค์")
        self.compare_btn.configure(state="normal" if self.comparison_ready and not self.busy and not self.mode
                                   else "disabled")

    def set_draft(self, text):
        self.draft.set(f"ข้อความชั่วคราว · {text}" if text else "")
        if text:
            self.draft_label.pack(anchor="w", pady=(0, 6), before=self.tracks["agent"][2])
        else:
            self.draft_label.pack_forget()

    def show(self):
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def begin(self, mode):
        if self.busy or self.mode:
            return
        self.dismiss()
        if mode == WINDOWS_AUDIO and not self.account.get():
            self.account_action()
            return
        if mode != WINDOWS_AUDIO:
            self.show()
        if not self.refresh():
            return
        self.busy = True
        self.seen.clear()
        if mode != MIC_TEST:
            self.comparison_ready = False
            self.set_draft("")
        titles = MIC_TITLES if mode == MIC_LIVE or self.comparison_ready else TRACK_TITLES
        for key, title in titles.items():
            self.track_panels[key].configure(text=title)
        self.refresh_buttons()
        self.status.set("กำลังเปิดไมค์และเสียง Windows…" if mode == WINDOWS_AUDIO
                        else "กำลังเปิดไมค์…" if mode == MIC_TEST else "กำลังเปิดโมเดลบนเครื่อง…")
        for meter, state, text in self.tracks.values():
            meter["value"] = 0
            state.set("รอสัญญาณ")
            if mode != MIC_TEST:
                text.configure(state="normal")
                text.delete("1.0", "end")
                text.configure(state="disabled")
        if mode == MIC_LIVE:
            self.tracks["remote"][0].pack_forget()
            self.tracks["remote"][1].set("จบการถอดเสียงแล้วกดเทียบกับวิธีเดิม")
        elif not self.comparison_ready and not self.tracks["remote"][0].winfo_manager():
            self.tracks["remote"][0].pack(fill="x", before=self.remote_state_label)
        self.capture.submit(self.capture.begin(self.microphone.get(), mode))

    def toggle_mic(self):
        if self.mode == MIC_LIVE:
            self.toggle()
        else:
            self.begin(MIC_LIVE)

    def toggle(self):
        if self.busy:
            return
        if not self.mode:
            self.begin(WINDOWS_AUDIO)
            return
        self.busy = True
        self.refresh_buttons()
        if self.recording_overlay:
            self.recording_overlay.destroy()
            self.recording_overlay = None
        self.status.set("กำลังถอดเสียงที่เหลือ…" if self.mode == MIC_LIVE else "กำลังหยุด…")
        self.capture.submit(self.capture.end())

    def compare(self):
        if self.busy or self.mode or not self.comparison_ready:
            return
        self.busy = True
        self.refresh_buttons()
        self.tracks["remote"][1].set("กำลังถอดเสียงชุดเดียวกัน…")
        self.capture.submit(self.capture.compare())

    def account_action(self):
        if self.account.get():
            self.capture.submit(self.capture.sign_out())
            return
        if self.login_window:
            self.login_window.lift()
            return
        top = self.login_window = tk.Toplevel(self.root)
        top.title("ลงชื่อเข้าใช้ Vatha")
        top.resizable(False, False)
        top.attributes("-topmost", True)
        box = ttk.Frame(top, padding=18)
        box.pack(fill="both", expand=True)
        email, password = tk.StringVar(), tk.StringVar()
        ttk.Label(box, text="อีเมล").pack(anchor="w")
        entry = ttk.Entry(box, textvariable=email, width=40)
        entry.pack(fill="x", pady=(0,8))
        ttk.Label(box, text="รหัสผ่าน").pack(anchor="w")
        ttk.Entry(box, textvariable=password, show="•").pack(fill="x")
        self.login_status = tk.StringVar()
        ttk.Label(box, textvariable=self.login_status, wraplength=320).pack(anchor="w", pady=6)

        def close():
            self.login_window = None
            top.destroy()

        def submit():
            if not email.get().strip() or not password.get():
                self.login_status.set("กรอกอีเมลและรหัสผ่าน")
                return
            self.login_status.set("กำลังลงชื่อเข้าใช้…")
            self.login_submit.configure(state="disabled")
            self.capture.submit(self.capture.sign_in(email.get().strip(), password.get()))
            password.set("")

        self.login_submit = ttk.Button(box, text="ลงชื่อเข้าใช้", command=submit)
        self.login_submit.pack(anchor="e")
        top.protocol("WM_DELETE_WINDOW", close)
        top.bind("<Return>", lambda _: submit() if not self.login_submit.instate(("disabled",)) else None)
        entry.focus_set()

    def show_recording(self):
        top = self.recording_overlay = tk.Toplevel(self.root)
        top.title("Vatha")
        top.attributes("-topmost", True)
        top.resizable(False, False)
        top.protocol("WM_DELETE_WINDOW", self.toggle)
        pane = ttk.Frame(top, padding=12)
        pane.pack()
        self.recording_text = tk.StringVar(value="กำลังเปิดไมค์และเสียง Windows…")
        ttk.Label(pane, textvariable=self.recording_text, foreground="#9a2525").pack(side="left", padx=(0,12))
        ttk.Button(pane, text="จบสาย", command=self.toggle).pack(side="left")
        top.update_idletasks()
        top.geometry(f"+{top.winfo_screenwidth()-top.winfo_reqwidth()-26}+{top.winfo_screenheight()-top.winfo_reqheight()-90}")

    def prompt(self):
        if self.mode or self.busy or self.popup or not self.detect.get():
            return
        LOG.info("Linkus activity popup offered")
        top = self.popup = tk.Toplevel(self.root)
        top.title("Vatha")
        top.attributes("-topmost", True)
        top.resizable(False,False)
        top.protocol("WM_DELETE_WINDOW", self.dismiss)
        pane = ttk.Frame(top, padding=17)
        pane.pack()
        ttk.Label(pane,text="พบเสียงจาก Linkus",font=("Segoe UI",14,"bold")).pack(anchor="w")
        ttk.Label(pane,text="เริ่มถอดไมค์และเสียงทั้งหมดจากเครื่องไหม?").pack(anchor="w",pady=(5,13))
        ttk.Button(pane,text="ข้าม",command=self.dismiss).pack(side="right")
        ttk.Button(pane,text="เริ่มถอดเสียง",command=lambda: self.begin(WINDOWS_AUDIO)).pack(side="right",padx=6)
        top.update_idletasks()
        top.geometry(f"+{top.winfo_screenwidth()-top.winfo_reqwidth()-30}+{top.winfo_screenheight()-top.winfo_reqheight()-90}")
        top.after(20000, lambda: self.dismiss() if self.popup is top else None)

    def dismiss(self):
        if self.popup:
            self.popup.destroy()
            self.popup = None

    def emit(self, name, value=None):
        self.events.put((name,value))

    def display_capture(self, event):
        if event["type"] == "recording_ready":
            if self.recording_overlay:
                self.recording_text.set("● กำลังบันทึก · ไมค์และเสียง Windows")
            if not self.busy:
                self.status.set("กำลังถอดไมค์และเสียงออกของ Windows")
                self.tray.title = "Vatha · กำลังบันทึก"
            return
        if event["type"] == "archive_status":
            self.status.set(event["text"])
            return
        if event["type"] == "meter":
            for key, level in event["levels"].items():
                self.tracks[key][0]["value"] = level
                if level >= .003 and ("signal", key) not in self.seen:
                    self.seen.add(("signal", key))
                    LOG.info("Signal received on %s", key)
            return
        if event["type"] == "mic_pending":
            if self.mode == MIC_LIVE and self.busy:
                self.status.set(f"กำลังถอดเสียงที่เหลือ · ค้างประมาณ {event['seconds']:.1f} วินาที")
            elif self.mode == MIC_LIVE:
                pending = event["seconds"]
                self.status.set(f"กำลังถอดเสียงสดจากไมค์ · ค้างประมาณ {pending:.1f} วินาที"
                                if pending >= 3 else "กำลังถอดเสียงสดจากไมค์")
            return
        if event["type"] == "mic_draft":
            self.set_draft(event["text"])
            return
        if event["type"] == "mic_final":
            self.set_draft("")
            if not event["text"]:
                return
        _, state, text = self.tracks[event["track"]]
        if event["type"] == "status":
            message = event["text"]
            if message == "Microphone ready":
                message = "ไมค์พร้อม · ลองพูด"
            elif message == "Windows output ready":
                message = "พร้อม · เปิดคลิปหรือให้คู่สนทนาพูดได้เลย"
            state.set(message)
        else:
            key = event["track"]
            if ("transcript", key) not in self.seen:
                self.seen.add(("transcript", key))
                LOG.info("First transcript received on %s", key)
            text.configure(state="normal")
            text.insert("end", event["text"] + "\n")
            text.see("end")
            text.configure(state="disabled")

    def drain(self):
        while not self.events.empty():
            name, value = self.events.get()
            if name == "activity":
                self.prompt()
            elif name == "toggle":
                self.toggle()
            elif name == "show":
                self.show()
            elif name == "history":
                webbrowser.open(HISTORY_URL)
            elif name == "quit":
                self.quit()
            elif name == "capture":
                self.display_capture(value)
            elif name == "started":
                self.mode, self.busy = value, False
                label = {MIC_TEST: "กำลังทดสอบไมค์", MIC_LIVE: "กำลังถอดเสียงสดจากไมค์",
                         WINDOWS_AUDIO: "กำลังเปิดไมค์และเสียง Windows…"}[value]
                self.status.set(label)
                self.tray.title = f"Vatha · {label}"
                self.tray.icon = self.icon_image(recording=value != MIC_TEST)
                if value == WINDOWS_AUDIO:
                    self.show_recording()
                LOG.info("Started %s", value)
                self.refresh_buttons()
                if self.exiting:
                    self.toggle()
            elif name in ("stopped", "compared", "error", "call_queued", "call_empty"):
                self.mode, self.busy = None, False
                if self.recording_overlay:
                    self.recording_overlay.destroy()
                    self.recording_overlay = None
                self.tray.title = "Vatha · พร้อม"
                self.tray.icon = self.icon_image()
                LOG.info("Session %s", name)
                if name == "stopped":
                    self.set_draft("")
                    for meter, state, _ in self.tracks.values():
                        meter["value"] = 0
                        state.set("หยุดแล้ว")
                    if value is not None:
                        self.comparison_ready = value["seconds"] > 0
                        summary = f"เสียงไมค์ {value['seconds']:.1f} วินาที"
                        if value["input_overflows"]:
                            summary += f" · Windows แจ้งเสียงขาด {value['input_overflows']} ครั้ง"
                        if value["failed_blocks"]:
                            summary += f" · ถอดไม่สำเร็จ {value['failed_blocks']} ช่วง"
                        self.status.set(summary)
                        self.tracks["remote"][1].set("กดเทียบกับวิธีเดิม" if self.comparison_ready else "ไม่มีเสียงให้เทียบ")
                    else:
                        self.status.set("หยุดแล้ว")
                elif name == "compared":
                    _, state, text = self.tracks["remote"]
                    text.configure(state="normal")
                    text.delete("1.0", "end")
                    text.insert("end", "\n".join(value))
                    text.configure(state="disabled")
                    state.set("ถอดเสียงชุดเดียวกันแล้ว" if value else "ไม่พบคำพูดที่ถอดได้")
                elif name in ("call_queued", "call_empty"):
                    self.status.set("จบสายแล้ว · กำลังส่งขึ้น Vatha" if name == "call_queued"
                                    else "จบรอบแล้ว · ไม่มีเสียงที่บันทึก")
                    for meter, state, _ in self.tracks.values():
                        meter["value"] = 0
                        state.set("หยุดแล้ว")
                else:
                    self.status.set(value)
                    if self.comparison_ready:
                        self.tracks["remote"][1].set("ลองเทียบกับวิธีเดิมอีกครั้ง")
                self.refresh_buttons()
                if self.devices_pending:
                    self.devices_pending = False
                    self.refresh()
                if self.exiting:
                    self.close()
                    return
            elif name == "archive_update":
                message, saved = value
                if not self.mode and not self.busy:
                    self.status.set(message)
                    self.tray.title = f"Vatha · {message}"
                if saved:
                    try:
                        self.tray.notify(message, "Vatha")
                    except OSError:
                        pass
                if not self.capture.archive.session and self.account.get():
                    self.account.set("")
                    self.refresh_buttons()
            elif name == "account":
                self.account.set(value)
                if self.login_window:
                    self.login_window.destroy()
                    self.login_window = None
                self.status.set("ลงชื่อเข้าใช้แล้ว · พร้อมบันทึกสาย" if value else "ออกจากบัญชีแล้ว")
                self.refresh_buttons()
            elif name == "auth_error" and self.login_window:
                self.login_status.set(value)
                self.login_submit.configure(state="normal")
            elif name == "devices_changed":
                if self.mode or self.busy:
                    self.devices_pending = True
                else:
                    self.refresh()
            elif name == "hotkey_error":
                self.shortcut.set(value)
            elif name == "detector_error":
                self.status.set(value)
        self.root.after(60, self.drain)

    def quit(self):
        self.exiting = True
        self.dismiss()
        if not self.busy and not self.mode:
            self.close()
        elif not self.busy:
            self.toggle()

    def close(self):
        self.watch_stop.set()
        self.hotkey.close()
        self.capture.loop.call_soon_threadsafe(self.capture.loop.stop)
        self.tray.stop()
        self.root.destroy()


if __name__ == "__main__":
    logging.basicConfig(filename=Path(__file__).with_name("desktop-status.log"),
                        encoding="utf-8", level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [c.c_void_p, c.c_int, c.c_wchar_p]
    kernel.CreateMutexW.restype = c.c_void_p
    kernel.CloseHandle.argtypes = [c.c_void_p]
    mutex = kernel.CreateMutexW(None, False, "Local\\VathaWindowsMvp")
    if not mutex:
        raise c.WinError(c.get_last_error())
    already_running = c.get_last_error() == 183
    try:
        root = tk.Tk()
        if already_running:
            root.withdraw()
            messagebox.showinfo("Vatha", "Vatha เปิดอยู่แล้ว เปิดอีกครั้งจากไอคอนข้างนาฬิกา")
            root.destroy()
        else:
            Desktop(root)
            root.mainloop()
    finally:
        kernel.CloseHandle(mutex)
