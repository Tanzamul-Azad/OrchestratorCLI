"""Run the unpacked Windows app twice with no account, installer or existing profile."""

import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from cryptography.fernet import Fernet
import httpx
from websockets.sync.client import connect


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def isolated_env(profile):
    # Only pass OS settings needed to start Electron, Python and a local terminal.
    env = {key: os.environ[key] for key in (
        "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE",
        "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS",
    ) if key in os.environ}
    system = Path(env["SYSTEMROOT"])
    env["PATH"] = os.pathsep.join(map(str, [
        system / "System32", system, system / "System32/WindowsPowerShell/v1.0",
    ]))
    for name in ("USERPROFILE", "HOME", "ORCHESTRATOR_QA_USER_DATA_DIR"):
        env[name] = str(profile)
    for name in ("APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "CODEX_HOME"):
        folder = profile / name
        folder.mkdir(exist_ok=True)
        env[name] = str(folder)
    env["ORCHESTRATOR_QA_SESSION_KEY"] = secrets.token_hex(16)
    return env


@contextmanager
def running_app(executable, profile, feed=None):
    log = profile / "logs/main.log"
    offset = log.stat().st_size if log.exists() else 0
    env = isolated_env(profile)
    if feed:
        env['ORCHESTRATOR_UPDATE_TEST_FEED'] = feed
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    proc = subprocess.Popen([str(executable), "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"], cwd=profile, env=env, startupinfo=startup)
    try:
        deadline = time.monotonic() + 40
        while True:
            require(proc.poll() is None, "The packaged app exited during startup")
            data = log.read_bytes()[offset:] if log.exists() else b""
            match = re.search(rb"\[ui\] (http://127\.0\.0\.1:\d+)", data)
            if match:
                break
            require(time.monotonic() < deadline, "The packaged app did not report its UI port")
            time.sleep(0.25)

        url = match[1].decode("ascii")
        headers = {"X-Orchestrator-Session": env["ORCHESTRATOR_QA_SESSION_KEY"]}
        with httpx.Client(base_url=url, trust_env=False, timeout=20) as client:
            require('id="root"' in client.get("/").raise_for_status().text, "Missing frontend")
            require(client.get("/api/settings").status_code == 403, "Missing desktop session accepted")
            client.headers.update(headers)
            health = client.get("/api/health").raise_for_status().json()
            require(health["status"] == "healthy", "Backend unavailable")
            yield client, url, headers
            require(not re.search(rb"uncaughtException|unhandledRejection|Window startup failed",
                                  log.read_bytes()[offset:]), "Desktop reported a startup error")
    finally:
        if proc.poll() is None:
            for flags in ([], ["/T", "/F"]):
                subprocess.run(["taskkill.exe", "/PID", str(proc.pid), *flags],
                               capture_output=True, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
                try:
                    proc.wait(timeout=7)
                    break
                except subprocess.TimeoutExpired:
                    pass
            require(proc.poll() is not None, "The test instance did not close")


def check_terminal(client, url, headers, sid):
    runtime = client.post("/api/runtimes/spawn", json={
        "session_id": sid, "provider_name": "Terminal",
    }).raise_for_status().json()
    uri = url.replace("http://", "ws://") + runtime["ws_url"]
    with connect(uri, origin=url, additional_headers=headers, open_timeout=8, close_timeout=3) as ws:
        require(json.loads(ws.recv(timeout=5))["type"] == "hello", "No terminal greeting")
        ws.send(json.dumps({"type": "resize", "cols": 100, "rows": 25}))
        ws.send(json.dumps({"type": "input", "data": "echo (27 * 13); exit 0\r"}))
        output = ""
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            message = json.loads(ws.recv(timeout=12))
            if message["type"] == "output":
                output += message["data"]
            if message["type"] == "status":
                require(message["state"] == "exited" and message["exit_code"] == 0, "Terminal failed")
                require("351" in output, "Expected shell output was missing")
                return
        raise RuntimeError("No terminal exit event")


def check_update(exe, profile, installer, *, original_manifest=False):
    """Download from loopback. Use the exact candidate feed when testing an older updater."""
    raw = installer.with_name("latest.yml").read_bytes()
    manifest = raw.decode("utf-8")
    with installer.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha512").digest()
    require("sha512: " + base64.b64encode(digest).decode() in manifest, "Installer digest mismatch")
    require("path: " + installer.name in manifest, "Manifest refers to a different installer")
    require("size: " + str(installer.stat().st_size) in manifest, "Unexpected download size")
    version = re.search(r"^version: ([^\s]+)", manifest, re.MULTILINE)
    require(version and version[1] in installer.name, "Manifest version does not match installer")
    expected = version[1] if original_manifest else "999.0.0"
    future = raw if original_manifest else re.sub(r"^version: .*", "version: 999.0.0", manifest, count=1).encode()

    class Feed(BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.partition("?")[0]
            if path == "/latest.yml":
                self.send_response(200)
                self.send_header("Content-Length", str(len(future)))
                self.end_headers()
                self.wfile.write(future)
            elif path == "/" + installer.name:
                self.send_response(200)
                self.send_header("Content-Length", str(installer.stat().st_size))
                self.end_headers()
                with installer.open("rb") as body:
                    shutil.copyfileobj(body, self.wfile)
            else:
                self.send_error(404)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Feed) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with running_app(exe, profile, f"http://127.0.0.1:{server.server_port}/"):
                deadline = time.monotonic() + 45
                log = profile / "logs/main.log"
                while True:
                    text = log.read_text("utf8", errors="replace")
                    if f"[updater] update downloaded: v{expected}" in text:
                        break
                    require("[updater] error:" not in text and time.monotonic() < deadline,
                            "Update download failed: " + text[-600:])
                    time.sleep(.25)
                copies = list((profile / "LOCALAPPDATA").rglob("pending/*.exe"))
                require(len(copies) == 1, "Missing isolated pending update")
                with copies[0].open("rb") as stream:
                    require(hashlib.file_digest(stream, "sha512").digest() == digest, "Download mismatch")
                print(f"Passed local update download and SHA-512 verification for v{expected}")
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path, help="Path to the unpacked AI Orchestrator.exe")
    parser.add_argument("--previous", type=Path, help="Earlier unpacked build supporting isolated QA profiles")
    parser.add_argument("--installer", type=Path, help="Exercise a loopback update download without installing")
    parser.add_argument("--verify-previous-update", action="store_true",
                        help="Use a previous QA-aware updater supporting a download-only test feed")
    args = parser.parse_args()
    if args.verify_previous_update and not (args.previous and args.installer):
        parser.error("--verify-previous-update requires --previous and --installer")
    exe = args.executable.resolve(strict=True)
    previous = args.previous.resolve(strict=True) if args.previous else exe
    require(sys.platform == "win32", "Run this check on Windows")
    require((exe.parent / "resources/python/python.exe").is_file(), "Expected an unpacked build")
    with tempfile.TemporaryDirectory(prefix="Orchestrator QA ") as directory:
        profile = Path(directory)
        project = profile / "Demo project"
        project.mkdir()
        with running_app(previous, profile) as (client, _, _):
            ws = client.post("/api/onboarding/complete", json={
                "workspace": {"path": str(project)}, "selected": [],
            }).raise_for_status().json()
            chat = client.post("/api/sessions", json={
                "workspace_id": ws["workspace_id"], "user_id": 1, "title": "Sample chat",
            }).raise_for_status().json()
            sid = chat["id"]
            payload = {"message": "/status", "session_id": sid, "stream": False}
            reply = client.post("/api/orchestrator/chat", json=payload).raise_for_status().json()
            require("No worker tasks" in reply["content"], "Offline chat failed")
            prefs = {"theme.mode": "light", "project.qa.rules": "Keep this rule"}
            client.put("/api/settings", json={"preferences": prefs}).raise_for_status()
            providers = client.get("/api/providers").raise_for_status().json()["providers"]
            pid = providers[0]["id"]
            credential = "/api/providers/" + str(pid) + "/credentials"
            sample_key = "synthetic-" + secrets.token_hex(10)
            client.post(credential, json={"api_key": sample_key, "credential_name": "qa"}).raise_for_status()
            print("Passed startup, session checks, onboarding and local chat")

        if args.verify_previous_update:
            check_update(previous, profile, args.installer.resolve(strict=True), original_manifest=True)
        with running_app(exe, profile) as (client, url, headers):
            restored = client.get("/api/settings").raise_for_status().json()["preferences"]
            require(all(restored.get(k) == v for k, v in prefs.items()), "Preferences changed")
            masked = client.get(credential, params={"credential_name": "qa"}).raise_for_status().json()
            require(masked["has_credentials"] and masked["api_key"] == "***", "Credential masking failed")
            key = (profile / "secrets/encryption.key").read_bytes().strip()
            with sqlite3.connect(profile / "data/orchestrator.db") as db:
                row = db.execute("SELECT api_key FROM provider_credentials WHERE credential_name = 'qa'").fetchone()
            db.close()
            require(row and Fernet(key).decrypt(row[0].encode()).decode() == sample_key,
                    "Synthetic credential did not survive upgrade")
            print("Passed settings and encrypted credential persistence")
            history = client.get(f"/api/sessions/{sid}/messages").raise_for_status().json()
            require(len(history["messages"]) == 2, "Chat history missing after restart")
            stream = client.post("/api/orchestrator/chat", json={**payload, "stream": True}).raise_for_status()
            events = [json.loads(line[6:]) for line in stream.text.splitlines() if line.startswith("data: ")]
            require(events[0]["type"] == "start" and events[-1]["type"] == "done"
                    and events[-1].get("message_id") and any(e["type"] == "token" for e in events),
                    "Incomplete streamed chat")
            check_terminal(client, url, headers, sid)
            print("Passed restart, history, streamed chat and terminal WebSocket checks")
        if args.installer and not args.verify_previous_update:
            check_update(exe, profile, args.installer.resolve(strict=True))


if __name__ == "__main__":
    main()
