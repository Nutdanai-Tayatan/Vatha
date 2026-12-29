"""Read Google Meet transcripts in the local Windows test suite."""
import asyncio
import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, web


PAGE = "/meet-transcript"
SCOPE = "https://www.googleapis.com/auth/meetings.space.readonly"
MEET_API = "https://meet.googleapis.com/v2/"
MEETING_CODE = r"[a-z]{3}-[a-z]{4}-[a-z]{3}"
INVALID_LINK = "กรอกลิงก์ Google Meet หรือรหัสห้อง เช่น abc-defg-hij"
SESSION_REQUIRED = "เชื่อมบัญชี Google ก่อนดึงบทถอด"
UPSTREAM_UNAVAILABLE = "เชื่อมต่อ Google ไม่สำเร็จ ลองอีกครั้ง"
STATE_COOKIE = "vatha_meet_oauth"
SESSION_COOKIE = "vatha_meet_session"


class MeetError(Exception):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


def meeting_code(value):
    if not isinstance(value, str):
        raise MeetError(INVALID_LINK, 400)
    value = value.strip().lower()
    if re.fullmatch(MEETING_CODE, value):
        return value
    try:
        url = urlsplit(value)
    except ValueError:
        raise MeetError(INVALID_LINK, 400) from None
    if url.scheme != "https" or url.netloc != "meet.google.com":
        raise MeetError(INVALID_LINK, 400)
    match = re.fullmatch(rf"/(?:meet/)?({MEETING_CODE})/?", url.path)
    if not match:
        raise MeetError(INVALID_LINK, 400)
    return match[1]


def load_desktop_client():
    local_app_data = os.environ.get("LOCALAPPDATA")
    if os.name != "nt" or not local_app_data:
        return None
    path = Path(local_app_data) / "VathaMeetPilot" / "oauth-client.dpapi"
    command = (
        "Add-Type -AssemblyName System.Security;"
        "$sealed=[Convert]::FromBase64String([Console]::In.ReadToEnd());"
        "$data=[Security.Cryptography.ProtectedData]::Unprotect("
        "$sealed,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);"
        "[Console]::Write([Text.Encoding]::UTF8.GetString($data))"
    )
    try:
        result = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
            input=path.read_bytes(), capture_output=True, check=True, timeout=10,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        data = json.loads(result.stdout)
        return {key: data[key] for key in ("client_id", "client_secret")}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None


class MeetTranscript:
    def __init__(self, origin, web_dir):
        self.origin = origin
        self.web_dir = web_dir
        self.redirect_uri = origin + PAGE + "/oauth/callback"
        self.client = load_desktop_client()
        self.pending = None
        self.authorization = None
        self.refresh_lock = asyncio.Lock()

    def routes(self):
        return [
            web.get(PAGE, self.page),
            web.get("/meet-transcript.js", self.script),
            web.get(PAGE + "/status", self.status),
            web.post(PAGE + "/connect", self.connect),
            web.get(PAGE + "/oauth/callback", self.callback),
            web.post(PAGE + "/lookup", self.lookup),
        ]

    async def page(self, _request):
        return web.FileResponse(self.web_dir / "meet-transcript.html")

    async def script(self, _request):
        return web.FileResponse(
            self.web_dir / "meet-transcript.js", headers={"Content-Type": "text/javascript"},
        )

    def session(self, request):
        cookie = request.cookies.get(SESSION_COOKIE, "")
        auth = self.authorization
        if auth and secrets.compare_digest(cookie.encode(), auth["session"].encode()):
            return auth
        return None

    async def status(self, request):
        return web.json_response({
            "configured": bool(self.client), "connected": bool(self.session(request)),
        })

    async def connect(self, request):
        if request.headers.get("Origin") != self.origin:
            raise web.HTTPForbidden()
        if not self.client:
            return web.HTTPSeeOther(PAGE + "?connection=unavailable")
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        self.pending = (state, verifier, time.monotonic() + 300)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=")
        params = urlencode({
            "client_id": self.client["client_id"], "redirect_uri": self.redirect_uri,
            "response_type": "code", "scope": SCOPE, "state": state,
            "code_challenge": challenge.decode(), "code_challenge_method": "S256",
            "access_type": "offline", "prompt": "select_account",
        })
        response = web.HTTPSeeOther(
            "https://accounts.google.com/o/oauth2/v2/auth?" + params,
            headers={"Referrer-Policy": "no-referrer"},
        )
        response.set_cookie(STATE_COOKIE, state, path=PAGE, max_age=300, httponly=True, samesite="Lax")
        return response

    async def callback(self, request):
        pending = self.pending
        result = "expired"
        state = request.query.get("state", "").encode()
        if (pending and pending[2] > time.monotonic()
                and secrets.compare_digest(state, pending[0].encode())
                and secrets.compare_digest(state, request.cookies.get(STATE_COOKIE, "").encode())):
            self.pending = None
            code = request.query.get("code")
            result = "declined"
            if code:
                try:
                    async with ClientSession(timeout=ClientTimeout(total=15)) as client:
                        tokens = await self.token(client, {
                            "grant_type": "authorization_code", "code": code,
                            "redirect_uri": self.redirect_uri, "code_verifier": pending[1],
                        })
                        await self.google(client, tokens["access"], "conferenceRecords", {
                            "pageSize": 1, "fields": "nextPageToken",
                        })
                    self.authorization = {**tokens, "session": secrets.token_urlsafe(32)}
                    result = "connected"
                except (MeetError, ClientError, TimeoutError, ValueError):
                    result = "failed"

        response = web.HTTPSeeOther(PAGE + "?connection=" + result, headers={"Referrer-Policy": "no-referrer"})
        if result != "expired":
            response.del_cookie(STATE_COOKIE, path=PAGE)
        if result == "connected":
            response.set_cookie(
                SESSION_COOKIE, self.authorization["session"], path=PAGE, httponly=True, samesite="Lax",
            )
        return response

    async def token(self, client, params):
        async with client.post("https://oauth2.googleapis.com/token", data={**self.client, **params}) as response:
            if response.status >= 400:
                if response.status in (400, 401) and params["grant_type"] == "refresh_token":
                    raise MeetError("เซสชัน Google หมดอายุ กรุณาเชื่อมบัญชีใหม่", 401)
                raise MeetError(f"Google เชื่อมบัญชีไม่สำเร็จ (HTTP {response.status})", 502)
            data = await response.json()
        if not data.get("access_token"):
            raise MeetError("Google ไม่ส่งข้อมูลการเชื่อมบัญชี", 502)
        return {
            "access": data["access_token"], "refresh": data.get("refresh_token"),
            "expires": time.monotonic() + data.get("expires_in", 3600),
        }

    async def access_token(self, client, auth):
        async with self.refresh_lock:
            if auth["expires"] <= time.monotonic() + 30:
                if not auth["refresh"]:
                    raise MeetError("เซสชัน Google หมดอายุ กรุณาเชื่อมบัญชีใหม่", 401)
                tokens = await self.token(client, {
                    "grant_type": "refresh_token", "refresh_token": auth["refresh"],
                })
                auth.update({**tokens, "refresh": tokens["refresh"] or auth["refresh"]})
            return auth["access"]

    async def google(self, client, access, path, params):
        async with client.get(MEET_API + path, params=params, headers={
            "Authorization": "Bearer " + access,
        }) as response:
            if response.status == 401:
                raise MeetError("เซสชัน Google หมดอายุ กรุณาเชื่อมบัญชีใหม่", 401)
            if response.status == 403:
                raise MeetError("บัญชี Google นี้ไม่มีสิทธิ์อ่านข้อมูลการประชุม", 403)
            if response.status >= 400:
                raise MeetError(f"Meet REST API ตอบ HTTP {response.status}", 502)
            return await response.json()

    async def pages(self, client, access, path, field):
        params = {"pageSize": "100"}
        items = []
        while True:
            data = await self.google(client, access, path, params)
            items.extend(data.get(field, []))
            if not data.get("nextPageToken"):
                return items
            params["pageToken"] = data["nextPageToken"]

    async def transcript(self, client, access, code):
        data = await self.google(client, access, "conferenceRecords", {
            "filter": f'space.meeting_code = "{code}"', "pageSize": 1,
        })
        records = data.get("conferenceRecords", [])
        if not records:
            return {"state": "not_visible"}
        record = records[0]["name"]
        transcripts = await self.pages(client, access, record + "/transcripts", "transcripts")
        if not transcripts:
            return {"state": "no_transcript"}
        ready = [transcript for transcript in transcripts if transcript["state"] == "FILE_GENERATED"]
        if not ready:
            return {"state": "processing"}
        participants = await self.pages(client, access, record + "/participants", "participants")
        names = {}
        for participant in participants:
            user = (participant.get("signedinUser") or participant.get("anonymousUser")
                    or participant.get("phoneUser") or {})
            names[participant["name"]] = user.get("displayName")
        entries = []
        for transcript in ready:
            entries.extend(await self.pages(client, access, transcript["name"] + "/entries", "transcriptEntries"))
        return {
            "state": "ready",
            "speakerCount": len({entry["participant"] for entry in entries}),
            "entries": [{
                "participant": names.get(entry["participant"]) or "ผู้เข้าร่วมไม่ทราบชื่อ",
                "at": entry["startTime"], "text": entry["text"],
            } for entry in sorted(entries, key=lambda entry: entry["startTime"])],
        }

    async def lookup(self, request):
        if request.headers.get("Origin") != self.origin:
            raise web.HTTPForbidden()
        auth = self.session(request)
        try:
            code = meeting_code((await request.post()).get("meeting", ""))
            if not auth:
                raise MeetError(SESSION_REQUIRED, 401)
            async with ClientSession(timeout=ClientTimeout(total=15)) as client:
                access = await self.access_token(client, auth)
                return web.json_response(await self.transcript(client, access, code))
        except MeetError as error:
            if error.status == 401 and self.authorization is auth:
                self.authorization = None
            return web.json_response({"error": str(error)}, status=error.status)
        except (ClientError, TimeoutError, ValueError):
            return web.json_response({"error": UPSTREAM_UNAVAILABLE}, status=502)
