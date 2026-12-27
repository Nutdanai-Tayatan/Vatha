"""Authenticated upload of Vatha desktop calls to private Supabase storage."""
import asyncio
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
from time import time

from aiohttp import ClientError, ClientSession, ClientTimeout


PROFILE = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Vatha"
PENDING = PROFILE / "pending-calls"
SESSION = PROFILE / "supabase-session.bin"
PROJECT = Path(__file__).with_name("supabase") / "project.json"
TRACK_FILES = ("mic.ogg", "windows.ogg")
BUCKET = "vatha-call-audio"


class Blob(c.Structure):
    _fields_ = [("size", w.DWORD), ("data", c.POINTER(c.c_ubyte))]


def protect(payload, *, decrypt=False):
    """Use Windows DPAPI to bind the saved login session to the Windows account."""
    crypt = c.WinDLL("crypt32", use_last_error=True)
    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.LocalFree.argtypes = [c.c_void_p]
    buffer = c.create_string_buffer(payload)
    source = Blob(len(payload), c.cast(buffer, c.POINTER(c.c_ubyte)))
    result = Blob()
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    operation.argtypes = [c.POINTER(Blob), c.c_void_p, c.c_void_p, c.c_void_p,
                          c.c_void_p, w.DWORD, c.POINTER(Blob)]
    if not operation(c.byref(source), None, None, None, None, 1, c.byref(result)):
        raise c.WinError(c.get_last_error())
    try:
        return c.string_at(result.data, result.size)
    finally:
        kernel.LocalFree(result.data)


def save_session(session):
    SESSION.parent.mkdir(parents=True, exist_ok=True)
    temporary = SESSION.with_suffix(".tmp")
    temporary.write_bytes(protect(json.dumps(session).encode("utf-8")))
    temporary.replace(SESSION)


def load_session():
    try:
        return json.loads(protect(SESSION.read_bytes(), decrypt=True))
    except (OSError, ValueError):
        return None


class ArchiveError(RuntimeError):
    pass


class Archive:
    def __init__(self):
        self.session = load_session()
        self.lock = asyncio.Lock()

    @staticmethod
    def config():
        return json.loads(PROJECT.read_text(encoding="utf-8-sig"))

    @staticmethod
    async def request(client, method, path, label, *, token=None, file=None, allow_conflict=False, **kwargs):
        config = Archive.config()
        headers = {"apikey": config["key"]}
        if token:
            headers["Authorization"] = "Bearer " + token
        if file:
            headers["Content-Type"] = "audio/ogg"
            kwargs["data"] = file
        try:
            async with client.request(method, config["url"] + path, headers=headers, **kwargs) as response:
                if response.ok:
                    return await response.json() if response.content_type == "application/json" else None
                if allow_conflict and response.status in (400, 409):
                    body = await response.json(content_type=None)
                    if response.status == 409 or str(body.get("statusCode")) == "409":
                        return None
                raise ArchiveError(f"{label} (HTTP {response.status})")
        except (ClientError, TimeoutError, ValueError) as error:
            raise ArchiveError(f"{label} · ตรวจการเชื่อมต่อ") from error

    async def sign_in(self, email, password):
        async with self.lock, ClientSession(timeout=ClientTimeout(total=25)) as client:
            token = await self.request(client, "POST", "/auth/v1/token?grant_type=password",
                                       "ลงชื่อเข้าใช้ไม่สำเร็จ", json={"email": email, "password": password})
            memberships = await self.request(client, "GET", "/rest/v1/vatha_members?select=workspace_id&limit=2",
                                             "เปิดทีม Vatha ไม่สำเร็จ", token=token["access_token"])
            if len(memberships) != 1:
                raise ArchiveError("บัญชีนี้ต้องอยู่ในทีม Vatha หนึ่งทีมก่อนเริ่มบันทึก")
            self.remember(token, memberships[0]["workspace_id"])

    def remember(self, token, workspace_id):
        session = {
            "access_token": token["access_token"], "refresh_token": token["refresh_token"],
            "expires_at": token.get("expires_at") or time() + token["expires_in"],
            "owner_id": token["user"]["id"], "email": token["user"]["email"],
            "workspace_id": workspace_id,
        }
        save_session(session)
        self.session = session

    async def sign_out(self):
        async with self.lock:
            SESSION.unlink(missing_ok=True)
            self.session = None

    async def access_token(self, client):
        session = self.session
        if not session:
            raise ArchiveError("ลงชื่อเข้าใช้ Vatha เพื่อส่งสายที่บันทึกไว้")
        if session["expires_at"] < time() + 90:
            try:
                token = await self.request(
                    client, "POST", "/auth/v1/token?grant_type=refresh_token",
                    "ต่ออายุเซสชันไม่สำเร็จ · ลงชื่อเข้าใช้ใหม่",
                    json={"refresh_token": session["refresh_token"]},
                )
            except ArchiveError as error:
                if str(error).endswith(("(HTTP 400)", "(HTTP 401)")):
                    SESSION.unlink(missing_ok=True)
                    self.session = None
                raise
            self.remember(token, session["workspace_id"])
        return self.session["access_token"]

    async def upload(self, directory, manifest):
        async with self.lock, ClientSession(timeout=ClientTimeout(total=180)) as client:
            session = self.session
            if not session or any(manifest[key] != session[key] for key in ("owner_id", "workspace_id")):
                raise ArchiveError("ลงชื่อเข้าใช้ด้วยบัญชีเจ้าของสายก่อนส่งขึ้นเซิร์ฟเวอร์")
            token = await self.access_token(client)
            call_id = manifest["id"]
            rest = "/rest/v1/"
            call = await self.request(client, "GET", rest + f"vatha_calls?id=eq.{call_id}&select=status",
                                      "ตรวจสถานะการส่งสายไม่สำเร็จ", token=token)
            if call and call[0]["status"] == "ready":
                return
            fields = ("id", "workspace_id", "started_at", "duration_ms", "transcript_status", "segments")
            await self.request(client, "POST", rest + "rpc/vatha_begin_call",
                               "สร้างรายการสายไม่สำเร็จ", token=token,
                               json={f"p_{key}": manifest[key] for key in fields})
            prefix = f'{session["workspace_id"]}/{session["owner_id"]}/{call_id}'
            for name in TRACK_FILES:
                with (directory / name).open("rb") as stream:
                    await self.request(client, "POST", f"/storage/v1/object/{BUCKET}/{prefix}/{name}",
                                       "ส่งแทร็กเสียงไม่สำเร็จ", token=token, file=stream, allow_conflict=True)
            await self.request(client, "POST", rest + "rpc/vatha_complete_call",
                               "ตรวจความครบถ้วนของสายไม่สำเร็จ", token=token, json={"p_id": call_id})


def pending_calls():
    for manifest_path in sorted(PENDING.glob("*/manifest.json")):
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        yield manifest_path.parent, manifest


def remove_uploaded_call(directory):
    for name in (*TRACK_FILES, "manifest.json"):
        (directory / name).unlink(missing_ok=True)
    directory.rmdir()
