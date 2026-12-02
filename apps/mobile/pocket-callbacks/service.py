"""Single-owner Pocket Voice callback service. Loopback companion for the authenticated mobile gateways."""

import hashlib
import hmac
import http.client
import secrets
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(
    os.environ.get("POCKET_DATA", Path.home() / ".local/share/pocket-voice-callbacks")
)
T3 = Path(os.environ.get("POCKET_T3_HOME", Path.home() / ".t3"))
OWNER = os.environ["POCKET_OWNER"]
TOPIC = os.environ["POCKET_VOIP_TOPIC"]
REQUEST = """SELECT q.kind, q.runtime_request_id FROM orchestration_v2_projection_runtime_requests q
 JOIN orchestration_v2_projection_nodes n ON n.node_id=q.node_id
 WHERE q.thread_id=? AND n.run_id=? AND q.status='pending'
 AND q.kind IN ('command','file-read','file-change','permission','mcp-elicitation','user_input') LIMIT 1"""


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode()


def task(db, thread):
    row = db.execute(
        """SELECT title FROM orchestration_v2_projection_threads
        WHERE thread_id=? AND deleted_at IS NULL AND archived_at IS NULL""",
        (thread,),
    ).fetchone()
    if not row:
        raise ValueError("Thread unavailable on this Mac.")
    return row[0]


class Service:
    def __init__(self):
        self.env = (T3 / "userdata/environment-id").read_text().strip()
        self.db = sqlite3.connect(ROOT / "callbacks.sqlite")
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS calls(
          id TEXT PRIMARY KEY, thread TEXT NOT NULL, run TEXT NOT NULL, token TEXT NOT NULL,
          trigger TEXT NOT NULL, state TEXT NOT NULL, expires REAL NOT NULL, ready REAL NOT NULL,
          reason TEXT, retry INTEGER NOT NULL DEFAULT 0)""")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS sends(call TEXT, tool TEXT, PRIMARY KEY(call,tool))"
        )
        self.db.execute("""CREATE TABLE IF NOT EXISTS call_auth(
              id TEXT PRIMARY KEY, session TEXT NOT NULL, digest BLOB NOT NULL, expires REAL NOT NULL)""")
        self.db.commit()

    def active_session(self, src, session):
        row = src.execute(
            """SELECT scopes FROM auth_sessions WHERE session_id=?
            AND revoked_at IS NULL AND julianday(expires_at)>julianday('now')
            AND proof_key_thumbprint IS NOT NULL""",
            (session,),
        ).fetchone()
        return row and {"orchestration:read", "orchestration:operate"} <= set(
            json.loads(row[0])
        )

    def issue(self, ident, session):
        ident = str(uuid.UUID(ident))
        with self.source() as src:
            if not self.active_session(src, session):
                raise PermissionError()
        if self.db.execute("SELECT 1 FROM calls WHERE id=?", (ident,)).fetchone():
            raise ValueError("Callback ID already registered")
        credential = secrets.token_urlsafe(32)
        if not self.db.execute(
            "INSERT OR IGNORE INTO call_auth VALUES(?,?,?,?)",
            (
                ident,
                session,
                hashlib.sha256(credential.encode()).digest(),
                time.time() + 86400,
            ),
        ).rowcount:
            raise ValueError("Callback ID already registered")
        return {"credential": credential, "environmentId": self.env}

    def authorize(self, ident, public, authorization):
        row = self.db.execute(
            "SELECT * FROM call_auth WHERE id=?", (str(uuid.UUID(ident)),)
        ).fetchone()
        if not public:
            if row:
                raise PermissionError()
            return
        if (
            not row
            or row["expires"] <= time.time()
            or not authorization.startswith("Bearer ")
        ):
            raise PermissionError()
        digest = hashlib.sha256(authorization[7:].encode()).digest()
        if not hmac.compare_digest(row["digest"], digest):
            raise PermissionError()
        with self.source() as src:
            if not self.active_session(src, row["session"]):
                raise PermissionError()

    def source(self):
        return closing(
            sqlite3.connect(
                (T3 / "userdata/statev2.sqlite").as_uri() + "?mode=ro", uri=True
            )
        )

    def handle(self, data):
        ident = str(uuid.UUID(data["id"]))
        action = data["action"]
        row = self.db.execute("SELECT * FROM calls WHERE id=?", (ident,)).fetchone()
        now = time.time()
        if action == "schedule":
            thread, token, trigger = data["threadId"], data["token"], data["trigger"]
            if data["environmentId"] != self.env:
                raise ValueError(
                    "Callbacks are available for the paired Mini environment."
                )
            if not re.fullmatch(r"[a-f0-9]{32,256}", token) or trigger not in (
                "finished",
                "attention",
                "either",
            ):
                raise ValueError("Invalid callback request.")
            if row:
                if (row["thread"], row["token"], row["trigger"]) != (
                    thread,
                    token,
                    trigger,
                ):
                    raise ValueError("Callback identity conflict.")
                return {"state": row["state"]}
            with self.source() as src:
                task(src, thread)
                run = src.execute(
                    """SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id=? AND run_id=?""",
                    (thread, data["runId"]),
                ).fetchone()
            if not run:
                raise ValueError("Start a task in that thread first.")
            self.db.execute(
                """UPDATE calls SET state='cancelled' WHERE thread=? AND token=?
                AND state IN ('armed','ringing')""",
                (thread, token),
            )
            self.db.execute(
                "INSERT INTO calls VALUES(?,?,?,?,?,'armed',?,?,NULL,0)",
                (ident, thread, run[0], token, trigger, now + 86400, now + 90),
            )
            return {"state": "armed"}
        if not row or row["expires"] <= now:
            raise ValueError("Callback expired or unavailable.")
        if action == "retoken" and row["state"] == "armed":
            token = data["token"]
            if not re.fullmatch(r"[a-f0-9]{32,256}", token):
                raise ValueError("Invalid device registration.")
            self.db.execute("UPDATE calls SET token=? WHERE id=?", (token, ident))
            return {"state": "armed"}
        if action == "cancel":
            self.db.execute("UPDATE calls SET state='cancelled' WHERE id=?", (ident,))
            return {"state": "cancelled"}
        if action in ("release", "hold"):
            if row["state"] == "armed":
                self.db.execute(
                    "UPDATE calls SET ready=? WHERE id=?",
                    (now if action == "release" else now + 90, ident),
                )
            return {"state": row["state"]}
        if row["state"] not in ("ringing", "answered"):
            raise ValueError("No current incoming call.")
        if action == "end":
            self.db.execute("UPDATE calls SET state='ended' WHERE id=?", (ident,))
            return {"state": "ended"}
        if action == "busy" and row["state"] == "ringing":
            self.db.execute(
                "UPDATE calls SET state='armed',ready=?,expires=? WHERE id=?",
                (now + 60, now + 1800, ident),
            )
            return {"state": "armed"}
        if action == "answer":
            self.db.execute(
                "UPDATE calls SET state='answered',expires=? WHERE id=?",
                (now + 7200, ident),
            )
        elif row["state"] != "answered" or action not in ("read", "send"):
            raise ValueError("Answer the call first.")
        with self.source() as src:
            title = task(src, row["thread"])
            pending = src.execute(REQUEST, (row["thread"], row["run"])).fetchone()
            latest = src.execute(
                """SELECT json_extract(payload_json,'$.text')
              FROM orchestration_v2_projection_messages WHERE run_id=? AND role='assistant'
              AND streaming=0 ORDER BY created_at DESC LIMIT 1""",
                (row["run"],),
            ).fetchone()
            if action != "send":
                approval = None
                questions = []
                if pending and pending[0] == "user_input":
                    form = src.execute(
                        """SELECT json_extract(payload_json,'$.questions')
                        FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND run_id=?
                        AND type='user_input_request' AND json_extract(payload_json,'$.requestId')=?
                        ORDER BY ordinal DESC LIMIT 1""",
                        (row["thread"], row["run"], pending[1]),
                    ).fetchone()
                    if form and form[0]:
                        questions = [
                            str(q.get("question", ""))[:400]
                            for q in json.loads(form[0])[:5]
                        ]
                elif pending:
                    card = src.execute(
                        """SELECT json_extract(payload_json,'$.prompt'),json_extract(payload_json,'$.reason')
                        FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND run_id=?
                        AND type='approval_request' AND json_extract(payload_json,'$.requestId')=?
                        ORDER BY ordinal DESC LIMIT 1""",
                        (row["thread"], row["run"], pending[1]),
                    ).fetchone()
                    if card:
                        approval = " ".join(str(part) for part in card if part)[:600]
                return {
                    "approval": approval,
                    "thread": title,
                    "reason": row["reason"],
                    "questions": questions,
                    "pending": pending and pending[0],
                    "message": (latest[0] or "")[:3500] if latest else "",
                }
        if pending:
            raise ValueError("Review the pending request in T3 on your phone.")
        text, tool = data["text"], data["toolId"]
        if (
            not isinstance(text, str)
            or not 0 < len(text.strip()) <= 4000
            or not 0 < len(tool) <= 256
        ):
            raise ValueError("Invalid follow-up.")
        if not self.db.execute(
            "INSERT OR IGNORE INTO sends VALUES(?,?)", (ident, tool)
        ).rowcount:
            raise ValueError("This message was already attempted. Check the thread.")
        self.db.commit()
        proc = subprocess.run(
            [
                str(T3 / "bin/t3"),
                "thread",
                "send",
                "--base-dir",
                str(T3),
                row["thread"],
                "-",
            ],
            input=text.encode(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        if proc.returncode:
            raise ValueError("T3 could not confirm the message.")
        return {"state": "sent"}

    def tick(self):
        now = time.time()
        self.db.execute("DELETE FROM calls WHERE expires<=?", (now,))
        self.db.execute("DELETE FROM sends WHERE call NOT IN (SELECT id FROM calls)")
        self.db.execute(
            "DELETE FROM call_auth WHERE expires<=? AND id NOT IN (SELECT id FROM calls)",
            (now,),
        )
        watches = self.db.execute(
            "SELECT * FROM calls WHERE state='armed' AND ready<=?", (now,)
        ).fetchall()
        if not watches:
            return
        with self.source() as src:
            for row in watches:
                auth = self.db.execute(
                    "SELECT session, expires FROM call_auth WHERE id=?", (row["id"],)
                ).fetchone()
                if auth and (
                    auth["expires"] <= now
                    or not self.active_session(src, auth["session"])
                ):
                    self.db.execute(
                        "UPDATE calls SET state='cancelled' WHERE id=?", (row["id"],)
                    )
                    continue
                run = src.execute(
                    "SELECT status FROM orchestration_v2_projection_runs WHERE run_id=?",
                    (row["run"],),
                ).fetchone()
                pending = src.execute(REQUEST, (row["thread"], row["run"])).fetchone()
                reason = None
                if pending and row["trigger"] != "finished":
                    reason = "attention"
                elif run and run[0] == "failed":
                    reason = "failed"
                elif run and run[0] == "completed" and row["trigger"] != "attention":
                    reason = "finished"
                if not reason:
                    if not run or run[0] in (
                        "interrupted",
                        "cancelled",
                        "rolled_back",
                        "completed",
                    ):
                        self.db.execute(
                            "UPDATE calls SET state='ended' WHERE id=?", (row["id"],)
                        )
                    continue
                status = send_push(row["id"], row["token"])
                if status == 200:
                    self.db.execute(
                        "UPDATE calls SET state='ringing',reason=?,expires=? WHERE id=?",
                        (reason, now + 120, row["id"]),
                    )
                elif status in (400, 410):
                    self.db.execute(
                        "UPDATE calls SET state='invalid' WHERE id=?", (row["id"],)
                    )
                else:
                    self.db.execute(
                        "UPDATE calls SET ready=?,retry=retry+1 WHERE id=?",
                        (now + min(300, 2 ** min(9, row["retry"] + 1)), row["id"]),
                    )


def send_push(ident, token):
    # Personal device tokens stay out of process arguments and logs.
    options = 'url = "https://api.push.apple.com/3/device/' + token + '"\n'
    body = encode({"aps": {}, "callId": ident}).decode()
    proc = subprocess.run(
        [
            "/usr/bin/curl",
            "-sS",
            "--http2",
            "--max-time",
            "8",
            "--config",
            "-",
            "--cert",
            str(ROOT / "voip-provider.pem"),
            "--key",
            str(ROOT / "provider.key"),
            "-H",
            "apns-topic: " + TOPIC,
            "-H",
            "apns-push-type: voip",
            "-H",
            "apns-priority: 10",
            "-H",
            "apns-expiration: 0",
            "-H",
            "apns-id: " + ident,
            "--data-binary",
            body,
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
        ],
        input=options.encode(),
        capture_output=True,
    )
    return int(proc.stdout or b"0") if proc.returncode == 0 else 0


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def do_GET(self):
        if self.path != "/pocket/grant" or self.headers.get("Origin"):
            return self.reply(403, {})
        try:
            ident = str(uuid.UUID(self.headers.get("X-Pocket-Callback-Id", "")))
            host = (ROOT / "tunnel/host").read_text().strip()
            proof = self.headers.get("DPoP", "")
            auth = self.headers.get("Authorization", "")
            if (
                self.headers.get("Host") != host
                or not proof
                or len(proof) > 8192
                or not auth.startswith("DPoP ")
                or len(auth) > 8192
            ):
                raise PermissionError()
            # T3 validates the device proof against its original HTTPS URL.
            with closing(
                http.client.HTTPConnection("127.0.0.1", 3773, timeout=4)
            ) as t3:
                t3.request(
                    "GET",
                    "/api/auth/session",
                    headers={
                        "Host": host,
                        "X-Forwarded-Host": host,
                        "X-Forwarded-Proto": "https",
                        "DPoP": proof,
                        "Authorization": auth,
                    },
                )
                response = t3.getresponse()
                if response.status != 200:
                    raise PermissionError()
                me = json.loads(response.read(65536))
            if me.get("authenticated") is not True or not me.get("sessionId"):
                raise PermissionError()
            with self.server.service.db:
                grant = self.server.service.issue(ident, me["sessionId"])
            self.reply(200, grant)
        except PermissionError:
            self.reply(403, {})
        except (ValueError, TypeError, KeyError):
            self.reply(409, {})
        except (OSError, sqlite3.Error, http.client.HTTPException):
            self.reply(503, {})

    def do_POST(self):
        public = self.path == "/pocket/callback"
        if self.headers.get("Origin") or (
            not public
            and (
                self.path != "/callback"
                or self.headers.get("Tailscale-User-Login") != OWNER
            )
        ):
            return self.reply(403, {})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if (
                not 0 < length <= 8192
                or self.headers.get_content_type() != "application/json"
            ):
                raise ValueError("Invalid callback.")
            data = json.loads(self.rfile.read(length))
            with self.server.service.db:
                self.server.service.authorize(
                    data["id"], public, self.headers.get("Authorization", "")
                )
                result = self.server.service.handle(data)
            status = 200
        except PermissionError:
            status, result = 403, {}
        except (KeyError, TypeError, ValueError, AttributeError):
            status, result = (
                409,
                {"error": "Callback unavailable for this thread or no longer active."},
            )
        except (OSError, sqlite3.Error, subprocess.SubprocessError):
            status, result = (
                503,
                {"error": "Callback service is temporarily unavailable."},
            )
        self.reply(status, result)

    def reply(self, status, result):
        body = encode(result)
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    os.umask(0o077)
    server = HTTPServer(("127.0.0.1", int(os.getenv("POCKET_PORT", "37891"))), Handler)
    server.service = Service()
    server.timeout = 1
    next_tick = 0
    while True:
        server.handle_request()
        if time.monotonic() >= next_tick:
            try:
                with server.service.db:
                    server.service.tick()
            except (OSError, sqlite3.Error, subprocess.SubprocessError) as exc:
                print(
                    "Callback check failed:",
                    type(exc).__name__,
                    file=sys.stderr,
                    flush=True,
                )
            next_tick = time.monotonic() + 2
