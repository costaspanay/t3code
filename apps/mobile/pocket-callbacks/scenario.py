"""Run python3 scenario.py. No Apple calls, private credentials, or user database."""

import http.client
import json
import os
import sqlite3
import tempfile
import threading
import uuid
from pathlib import Path
from http.server import HTTPServer

with tempfile.TemporaryDirectory() as fixture:
    root = Path(fixture)
    t3 = root / "userdata"
    t3.mkdir()
    (t3 / "environment-id").write_text("mini")
    os.environ.update(
        POCKET_DATA=fixture,
        POCKET_T3_HOME=fixture,
        POCKET_OWNER="test-owner",
        POCKET_VOIP_TOPIC="test.voip",
    )
    import service

    src = sqlite3.connect(t3 / "statev2.sqlite")
    src.executescript("""
        CREATE TABLE orchestration_v2_projection_threads(thread_id,title,deleted_at,archived_at);
        CREATE TABLE orchestration_v2_projection_runs(thread_id,run_id,status,ordinal);
        CREATE TABLE orchestration_v2_projection_nodes(node_id,run_id);
        CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,node_id,kind,status);
        CREATE TABLE orchestration_v2_projection_messages(thread_id,run_id,role,streaming,created_at,payload_json);
        CREATE TABLE orchestration_v2_projection_turn_items(thread_id,run_id,type,ordinal,payload_json);
        INSERT INTO orchestration_v2_projection_threads VALUES('thread','Release',NULL,NULL);
        INSERT INTO orchestration_v2_projection_runs VALUES('thread','run','running',1);
        INSERT INTO orchestration_v2_projection_runs VALUES('thread','other','completed',2);
        INSERT INTO orchestration_v2_projection_nodes VALUES('n','run');
    """)
    deliveries = []

    def gateway(ident, token):
        deliveries.append(ident)
        return 503 if len(deliveries) == 1 else 200

    service.send_push = gateway

    # The real handler and SQLite watch store are restarted between arming and delivery.
    def request(data, owner="test-owner", path="/callback", headers=None):
        with HTTPServer(("127.0.0.1", 0), service.Handler) as server:

            def serve():
                server.service = service.Service()
                server.handle_request()
                server.service.db.close()

            worker = threading.Thread(target=serve)
            worker.start()
            client = http.client.HTTPConnection(*server.server_address, timeout=3)
            client.request(
                "POST",
                path,
                body=json.dumps(data),
                headers={
                    "Content-Type": "application/json",
                    "Tailscale-User-Login": owner,
                    **(headers or {}),
                },
            )
            reply = client.getresponse()
            body = reply.read()
            client.close()
            worker.join()
            return reply.status, json.loads(body) if reply.status != 403 else {}

    def tick():
        watch = service.Service()
        with watch.db:
            watch.tick()
        watch.db.close()

    ident = str(uuid.uuid4())
    arm = dict(
        id=ident,
        action="schedule",
        threadId="thread",
        runId="run",
        environmentId="mini",
        token="ab" * 32,
        trigger="either",
    )
    assert request(arm, owner="someone-else")[0] == 403
    assert request(dict(arm, environmentId="air"))[0] == 409
    assert request(arm) == request(arm) == (200, {"state": "armed"})
    tick()
    assert not deliveries
    assert request(dict(id=ident, action="release"))[0] == 200
    tick()
    assert not deliveries, "A different run completed"
    src.execute(
        "INSERT INTO orchestration_v2_projection_runtime_requests VALUES('q','thread','n','user_input','pending')"
    )
    src.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES(?,?,?,?,?)",
        (
            "thread",
            "run",
            "user_input_request",
            1,
            json.dumps({"requestId": "q", "questions": [{"question": "Which build?"}]}),
        ),
    )
    src.commit()
    tick()
    assert deliveries == [ident]
    assert request(dict(id=ident, action="answer"))[0] == 409
    # Advance the retry deadline in the fixture to avoid wall-clock sleeps.
    with sqlite3.connect(root / "callbacks.sqlite") as clock:
        clock.execute("UPDATE calls SET ready=0 WHERE id=?", (ident,))
    tick()
    tick()
    assert deliveries == [ident, ident]
    status, call = request(dict(id=ident, action="answer"))
    assert (
        status == 200
        and call["reason"] == "attention"
        and call["questions"] == ["Which build?"]
    )
    assert (
        request(dict(id=ident, action="send", text="approve", toolId="tool"))[0] == 409
    )
    assert request(dict(id=ident, action="end"))[0] == 200
    assert request(dict(id=ident, action="read"))[0] == 409
    finish = dict(arm, id=str(uuid.uuid4()), trigger="finished")
    assert request(finish)[0] == 200
    assert request(dict(finish, action="release"))[0] == 200
    src.execute(
        "UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'"
    )
    src.execute(
        "UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run'"
    )
    src.commit()
    tick()
    assert request(dict(finish, action="answer"))[1]["reason"] == "finished"
    fake_cli = root / "bin" / "t3"
    fake_cli.parent.mkdir()
    fake_cli.write_text(
        "#!/usr/bin/env python3\nimport json,pathlib,sys\n"
        "pathlib.Path(sys.argv[4], 'sent.json').write_text(json.dumps([sys.argv[1:],sys.stdin.read()]))\n"
    )
    fake_cli.chmod(0o700)
    follow_up = dict(
        id=finish["id"],
        action="send",
        toolId="follow-up",
        text="Please review build two.",
    )
    assert request(follow_up) == (200, {"state": "sent"})
    args, message = json.loads((root / "sent.json").read_text())
    assert (
        args == ["thread", "send", "--base-dir", fixture, "thread", "-"]
        and message == follow_up["text"]
    )
    assert request(follow_up)[0] == 409
    cancel = dict(arm, id=str(uuid.uuid4()))
    assert request(cancel)[0] == 200
    assert request(dict(cancel, action="cancel"))[0] == 200
    tick()
    assert deliveries == [ident, ident, finish["id"]]
    # A tunnel ticket must survive a service restart, stay bound to its paired
    # device and stop both dispatch and reads when that T3 session is revoked.
    src.execute(
        "CREATE TABLE auth_sessions(session_id,scopes,expires_at,revoked_at,proof_key_thumbprint)"
    )
    src.execute(
        "INSERT INTO auth_sessions VALUES(?,?,'2099-01-01',NULL,'key')",
        ("paired", json.dumps(["orchestration:read", "orchestration:operate"])),
    )
    src.commit()
    public = dict(arm, id=str(uuid.uuid4()))
    enrollment = service.Service()
    with enrollment.db:
        secret = enrollment.issue(public["id"], "paired")["credential"]
    enrollment.db.close()

    def public_request(action, credential=secret):
        return request(
            dict(public, action=action),
            path="/pocket/callback",
            headers={"Authorization": "Bearer " + credential},
        )

    assert public_request("schedule", "unrelated")[0] == 403
    assert public_request("schedule")[0] == 200
    assert request(dict(public, action="release"))[0] == 403
    assert public_request("release")[0] == 200
    src.execute(
        "UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE session_id='paired'"
    )
    src.commit()
    tick()
    assert deliveries == [ident, ident, finish["id"]]
    assert public_request("answer")[0] == 403
    print(
        json.dumps(
            {
                "command": "python3 scenario.py",
                "fixture": "two runs, pending question, completion",
                "passed": [
                    "revoked tunnel session suppresses ring and answer",
                    "per-call grant and legacy route isolation",
                    "owner isolation",
                    "environment binding",
                    "idempotent arm",
                    "hang-up release",
                    "restart recovery",
                    "run isolation",
                    "retry on 503",
                    "single delivery after success",
                    "spoken question context",
                    "approval stays pending",
                    "end invalidation",
                    "completion",
                    "thread-bound follow-up via CLI fixture",
                    "duplicate follow-up suppressed",
                    "cancellation",
                ],
                "apns": "simulated",
                "iphone": "unverified",
            },
            indent=2,
        )
    )
