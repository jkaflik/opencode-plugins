"""Offline boot/restart smoke test with the installed OpenCode binary."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(url, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=15) as result:
            return result.status, result.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    repo = root / "repo"
    repo.mkdir()
    plugin = str(Path(__file__).resolve().parents[1])
    (repo / "opencode.json").write_text(json.dumps({"plugins": [plugin]}))
    (root / "grant").write_text('{"access_token":"offline-fixture"}')
    api, hook = port(), port()
    env = dict(PATH=os.environ["PATH"], HOME=tmp, XDG_CONFIG_HOME=tmp + "/cfg",
               XDG_CACHE_HOME=tmp + "/cache", XDG_DATA_HOME=tmp + "/data", XDG_STATE_HOME=tmp + "/state",
               LINEAR_AGENT_DIRECTORY=str(repo), LINEAR_GRANT_FILE=tmp + "/grant",
               LINEAR_WEBHOOK_PORT=str(hook), LINEAR_STATE_DIRECTORY=tmp + "/inbox",
               LINEAR_ORGANIZATION_ID="org", LINEAR_CLIENT_ID="app", LINEAR_WEBHOOK_SECRET="test",
               OPENCODE_SERVER_PASSWORD="fixture", HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="localhost,127.0.0.1")
    env["LINEAR_OPENCODE_PORT"] = str(api)
    for boot in range(2):
        output = root / f"boot-{boot}.log"
        stream = output.open("w")
        process = subprocess.Popen(["bun", str(Path(plugin) / "scripts/serve.ts")],
                                   cwd=repo, env=env, stdout=stream)
        try:
            for attempt in range(650):
                if "Linear webhook ready on" in output.read_text():
                    break
                assert process.poll() is None, "launcher exited during startup"
                time.sleep(.1)
            else:
                raise TimeoutError("launcher did not report readiness")
            assert request(f"http://127.0.0.1:{hook}/api/info")[0] == 404
            url = f"http://127.0.0.1:{hook}/hooks/linear"
            assert request(url)[0] == 405
            assert request(url, b"{}")[0] == 401
            # A follow-up arriving before its create stays queued. No model or Linear account needed.
            raw = json.dumps(dict(type="AgentSessionEvent", action="prompted", webhookTimestamp=int(time.time()*1000),
                                  organizationId="org", oauthClientId="app", agentSession={"id": "session"},
                                  agentActivity={"id": "followup", "content": {"body": "more detail"}})).encode()
            signature = hmac.new(b"test", raw, hashlib.sha256).hexdigest()
            assert request(url, raw, {"Linear-Signature": signature})[0] == 200
            with sqlite3.connect(next((root / "inbox").glob("*.sqlite"))) as db:
                assert db.execute("select count(*) from jobs where done=0").fetchone() == (1,)
        except Exception:
            for log in root.rglob("opencode.log"):
                print("\n".join(line[:1000] for line in log.read_text().splitlines() if "plugin" in line.lower() and "http.span" not in line))
            raise
        finally:
            process.terminate()
            process.wait(timeout=10)
            stream.close()
    print("Headless activation, private API, signed delivery and restart deduplication: OK")
