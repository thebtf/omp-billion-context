"""Focused checks for scripts/capture_incidents.py against a loopback HTTP fixture.

Run: python -B -m unittest discover -s test -p test_capture_incidents.py
"""

import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "capture_incidents.py"
KEY = "synthetic-management-key"
GENERATION = "0123456789abcdef0123456789abcdef"
OTHER_GENERATION = "fedcba9876543210fedcba9876543210"
TRACE_ID = "0192f3a4-5b6c-7d8e-9f01-23456789abcd"
ENDPOINT_PATH = "/v0/management/plugins/omp-billion-context/webui-data"


def receipt(seq, incident_seq=None, outcome="refused", **extra):
    row = {
        "seq": seq,
        "incident_seq": seq if incident_seq is None else incident_seq,
        "at": "2026-12-02T13:41:0%d.123456789Z" % (seq % 10),
        "protocol": "chat",
        "stream": False,
        "operation": "mkdir_sessions",
        "reason": "full",
        "outcome": outcome,
        "model_callbacks": 0,
    }
    row.update(extra)
    return row


def snapshot(events, generation=GENERATION, oldest=None, newest=None, overwritten=None, schema=1):
    start = oldest if oldest is not None else (events[0]["seq"] if events else 0)
    return {
        "schema": schema,
        "generation": generation,
        "started_at": "2026-12-02T13:40:00Z",
        "oldest_seq": start,
        "newest_seq": newest if newest is not None else (events[-1]["seq"] if events else 0),
        "overwritten": max(0, start - 1) if overwritten is None else overwritten,
        "events": events,
    }


def answer(payload, status=200, headers=None):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return status, body, headers or {}


class Server(ThreadingHTTPServer):
    seen: list
    answers: list


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.seen.append({
            "path": self.path,
            "key": self.headers.get("X-Management-Key"),
            "user_agent": self.headers.get("User-Agent"),
        })
        status, body, headers = self.server.answers.pop(0) if len(self.server.answers) > 1 \
            else self.server.answers[0]
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Type", "application/json")
        if "Transfer-Encoding" not in headers and "Content-Length" not in headers and not getattr(self.server, "omit_length", False):
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def closed_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix="capture-incidents-"))
        self.output = self.directory / "archive.sqlite3"
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        shutil.rmtree(self.directory, ignore_errors=True)
        self.assertFalse(self.directory.exists(), "fixture directory was left behind")

    def fixture(self, *answers):
        server = Server(("127.0.0.1", 0), Fixture)
        server.seen = []
        server.answers = list(answers)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return server

    def base_for(self, server):
        return "http://127.0.0.1:%d" % server.server_address[1]

    def run_capture(self, *arguments, key=KEY, base=None, output=None, once=True, env_extra=None):
        environment = {k: v for k, v in os.environ.items() if "PROXY" not in k.upper()}
        environment.pop("BILI_MANAGEMENT_KEY", None)
        if key is not None:
            environment["BILI_MANAGEMENT_KEY"] = key
        environment.update(env_extra or {})
        target = str(output or self.output)
        command = [sys.executable, "-B", str(SCRIPT)]
        if "--show" in arguments:
            command += ["--output", target]
        else:
            base = base or self.base_for(self.servers[0])
            command += ["--base-url", base, "--output", target]
            if once:
                command.append("--once")
        command += [str(argument) for argument in arguments]
        return subprocess.run(command, capture_output=True, text=True, env=environment,
                              timeout=180, cwd=str(self.directory))

    @staticmethod
    def report(completed):
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        if not lines:
            raise AssertionError("no report on stdout\n" + completed.stderr)
        return json.loads(lines[-1])

    def rows(self, query, parameters=()):
        connection = sqlite3.connect(self.output.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            return connection.execute(query, parameters).fetchall()
        finally:
            connection.close()

    def show(self):
        completed = self.run_capture("--show")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return self.report(completed)

    def test_help_documents_limits_without_a_key(self):
        completed = subprocess.run([sys.executable, "-B", str(SCRIPT), "--help"],
                                   capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        for fragment in ("retained receipts  5000", "retained polls     2000",
                         "response body      262144", "BILI_MANAGEMENT_KEY", "--show",
                         "Redirects are refused", "Proxy environment variables",
                         "dedup window", "the retention window"):
            self.assertIn(fragment, completed.stdout)
        self.assertNotIn("about 2 MB", completed.stdout)

    def test_once_records_an_allowlisted_snapshot(self):
        secret_path = "/plugins/omp-billion-context/sessions/private-session.json"
        payload = snapshot([
            receipt(1, incident_seq=1, outcome="pending", elapsed_ms=12),
            receipt(2, incident_seq=1, outcome="dispatching", model_callbacks=1),
            receipt(3, incident_seq=1, outcome="relayed", model_callbacks=1, trace_id=TRACE_ID),
        ], oldest=1, newest=3)
        for row in payload["events"]:
            row["path"] = secret_path
            row["message"] = "ENOSPC while writing " + secret_path
        server = self.fixture(answer(payload))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        report = self.report(completed)
        self.assertEqual(report["status"], "ok")
        self.assertEqual((report["stored"], report["duplicates"]), (3, 0))
        self.assertEqual(report["generation"], GENERATION)
        self.assertEqual(report["notes"], ["first"])

        self.assertEqual(len(server.seen), 1)
        request = server.seen[0]
        self.assertEqual(request["key"], KEY)
        self.assertEqual(urllib.parse.urlsplit(request["path"]).path, ENDPOINT_PATH)
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(request["path"]).query),
                         {"target": ["/diagnostics"]})
        self.assertEqual(report["archive"], {"events": 3, "polls": 1})

        stored = self.rows("SELECT seq, incident_seq, outcome, model_callbacks, elapsed_ms, trace_id"
                           " FROM events ORDER BY seq")
        self.assertEqual([row[0] for row in stored], [1, 2, 3])
        self.assertEqual([row[1] for row in stored], [1, 1, 1])
        self.assertEqual([row[2] for row in stored], ["pending", "dispatching", "relayed"])
        self.assertEqual([row[3] for row in stored], [0, 1, 1])
        self.assertEqual(stored[0][4], 12)
        self.assertIsNone(stored[0][5])
        self.assertEqual(stored[2][5], TRACE_ID)

        with self.output.open("rb") as stream:
            archive = stream.read()
        for secret in (secret_path.encode(), b"ENOSPC", KEY.encode(), OTHER_GENERATION.encode()):
            self.assertNotIn(secret, archive)
        # The generation is the archive's own key by contract, so it is
        # expected; no receipt field may smuggle a path or the key.
        stored_row = self.rows("SELECT * FROM events WHERE seq = 3")[0]
        self.assertNotIn(secret_path, str(stored_row))
        self.assertNotIn(KEY, str(stored_row))

        view = self.show()
        self.assertEqual(len(view["events"]), 3)
        self.assertEqual({row["generation"] for row in view["events"]}, {GENERATION})
        self.assertNotIn(secret_path, json.dumps(view))
        self.assertEqual(view["generations"][0]["generation"], GENERATION)
        self.assertEqual(view["generations"][0]["incidents"], 1)
        self.assertEqual(view["generations"][0]["newest_seq"], 3)
        self.assertEqual(view["last_poll"]["status"], "ok")

    def test_second_run_after_restart_stores_nothing_twice(self):
        first_payload = snapshot([
            receipt(1, incident_seq=1),
            receipt(2, incident_seq=2, outcome="pending"),
            receipt(3, incident_seq=2, outcome="relayed", model_callbacks=1),
        ], oldest=1, newest=3)
        self.fixture(answer(first_payload))
        first = self.run_capture()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.report(first)["stored"], 3)

        # A fresh process reading the same window must recognise every row.
        second = self.run_capture()
        self.assertEqual(second.returncode, 0, second.stderr)
        report = self.report(second)
        self.assertEqual((report["stored"], report["duplicates"]), (0, 3))
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 3)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM polls")[0][0], 2)

        # A contradictory retelling of a stored row must not overwrite it.
        retold = snapshot([
            receipt(1, incident_seq=1),
            receipt(2, incident_seq=2, outcome="pending"),
            receipt(3, incident_seq=2, outcome="unknown"),
        ], oldest=1, newest=3)
        self.fixture(answer(retold))
        third = self.run_capture(base=self.base_for(self.servers[-1]))
        self.assertEqual(third.returncode, 0, third.stderr)
        self.assertEqual(self.report(third)["stored"], 0)
        self.assertEqual(self.rows("SELECT outcome FROM events WHERE seq = 3")[0][0], "relayed")

    def test_a_tail_beyond_the_stored_window_is_a_gap_not_replay(self):
        self.fixture(answer(snapshot([receipt(1), receipt(2)], oldest=1, newest=2)))
        self.assertEqual(self.run_capture().returncode, 0)
        tail = snapshot([receipt(5), receipt(6)], oldest=5, newest=6)
        self.fixture(answer(tail))
        report = self.report(self.run_capture(base=self.base_for(self.servers[-1])))
        self.assertIn("gap", report["notes"])
        self.assertEqual(report["stored"], 2)
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq")[0][0], 1)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 4)

    def test_gap_restart_and_overwrite_are_distinct_from_empty(self):
        self.fixture(answer(snapshot([receipt(4), receipt(5)], oldest=4, newest=5, overwritten=3)))
        first = self.report(self.run_capture())
        self.assertEqual(first["notes"], ["first", "overwritten"])

        self.fixture(answer(snapshot([receipt(9), receipt(10)], oldest=9, newest=10, overwritten=8)))
        gap = self.report(self.run_capture(base=self.base_for(self.servers[-1])))
        self.assertIn("gap", gap["notes"])
        self.assertIn("overwritten", gap["notes"])

        self.fixture(answer(snapshot([], generation=OTHER_GENERATION)))
        restarted = self.report(self.run_capture(base=self.base_for(self.servers[-1])))
        self.assertIn("restarted", restarted["notes"])
        self.assertIn("empty", restarted["notes"])
        self.assertEqual((restarted["newest_seq"], restarted["stored"]), (0, 0))

        self.fixture(answer(snapshot([], generation=OTHER_GENERATION)))
        repeated = self.report(self.run_capture(base=self.base_for(self.servers[-1])))
        self.assertEqual(repeated["notes"], ["empty"])

        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 4)
        self.assertEqual(self.rows("SELECT COUNT(DISTINCT generation) FROM events")[0][0], 1)

        records = self.rows("SELECT generation, newest_seq, notes FROM polls ORDER BY id")
        self.assertEqual([row[1] for row in records], [5, 10, 0, 0])
        self.assertEqual([row[2] for row in records][-1], "empty")

    def test_unreachable_is_not_an_empty_window(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        before = self.rows("SELECT COUNT(*) FROM events")[0][0]

        missing = self.run_capture(base="http://127.0.0.1:%d" % closed_port())
        self.assertEqual(missing.returncode, 3, missing.stderr)
        failure = self.report(missing)
        self.assertEqual(failure["status"], "unreachable")
        self.assertIn(failure["failure"], ("refused", "dns", "network", "reset", "timeout"))
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], before)

        view = self.show()
        self.assertEqual(view["last_poll"]["status"], "unreachable")
        self.assertIsNone(view["last_poll"]["newest_seq"])
        self.assertEqual(len(view["events"]), before)
        self.assertEqual(view["generations"][0]["events"], 1)

    def test_management_key_is_required_from_the_environment(self):
        server = self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        absent = self.run_capture(key=None)
        self.assertEqual(absent.returncode, 2, absent.stderr)
        self.assertEqual(server.seen, [])
        self.assertFalse(self.output.exists())

        blank = self.run_capture(key="  ")
        self.assertEqual(blank.returncode, 2, blank.stderr)
        self.assertEqual(server.seen, [])

        for attempt in (["--key", KEY], ["--management-key", KEY], ["--token", KEY]):
            refused = self.run_capture(*attempt)
            self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertEqual(server.seen, [])

    def test_credentials_and_plain_http_outside_loopback_are_refused(self):
        server = self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        port = server.server_address[1]
        for base in (
            "https://user:secret@127.0.0.1:%d" % port,
            "https://127.0.0.1:%d/?target=x" % port,
            "https://127.0.0.1:%d/#fragment" % port,
            "https://127.0.0.1:%d#fragment" % port,
            "http://cpa.example:%d" % port,
            "http://127.0.0.1.evil.example:%d" % port,
            "ftp://127.0.0.1:%d" % port,
        ):
            with self.subTest(base=base):
                completed = self.run_capture(base=base)
                self.assertEqual(completed.returncode, 2, completed.stderr)
                self.assertNotIn("secret", completed.stdout + completed.stderr)
        self.assertEqual(server.seen, [])
        self.assertFalse(self.output.exists())

    def test_redirect_never_receives_the_management_key(self):
        sink = self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        target = "%s%s?target=%%2Fdiagnostics" % (self.base_for(sink), ENDPOINT_PATH)
        for status in (301, 302, 307, 308):
            with self.subTest(status=status):
                source = self.fixture(answer(b"", status, {"Location": target}))
                completed = self.run_capture(base=self.base_for(source))
                self.assertEqual(completed.returncode, 3, completed.stdout + completed.stderr)
                report = self.report(completed)
                self.assertEqual((report["status"], report["failure"]), ("unreachable", "redirect"))
                self.assertEqual(len(source.seen), 1)
        self.assertEqual(sink.seen, [])
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 0)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM polls")[0][0], 4)

    def test_malformed_reports_are_refused_without_touching_stored_rows(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.run_capture().returncode, 0)

        bad = [
            [dict(receipt(2), stream="false")],
            [dict(receipt(2), stream=1)],
            [dict(receipt(2), protocol="grpc")],
            [dict(receipt(2), reason="disk")],
            [dict(receipt(2), operation="unlink")],
            [dict(receipt(2), outcome="ok")],
            [dict(receipt(2), model_callbacks=2)],
            [dict(receipt(2), model_callbacks=-1)],
            [dict(receipt(2), incident_seq=5)],
            [dict(receipt(2), incident_seq=0)],
            [dict(receipt(2), at="2026-12-02 13:41:00")],
            [dict(receipt(2), at="2026-12-02T13:41:00")],
            [return_to for return_to in (receipt(1), receipt(2))],
            [dict(receipt(2), seq="2")],
        ]
        payloads = [snapshot(events, oldest=2, newest=2) for events in bad]
        payloads += [
            # seq outside the reported window, and an unordered window.
            dict(snapshot([]), oldest_seq=2, newest_seq=2, events=[receipt(9)]),
            dict(snapshot([]), oldest_seq=5, newest_seq=6, events=[receipt(1)]),
            dict(snapshot([]), oldest_seq=2, newest_seq=3, events=[receipt(3), receipt(2)]),
            dict(snapshot([receipt(2)], oldest=2, newest=2), generation="0" * 31),
            dict(snapshot([receipt(2)], oldest=2, newest=2), generation="0" * 32 + "A"),
            dict(snapshot([receipt(2)], oldest=2, newest=2), schema=2),
            dict(snapshot([receipt(2)], oldest=2, newest=2), schema="1"),
            dict(snapshot([receipt(2)], oldest=2, newest=2), events={}),
            dict(snapshot([receipt(2)], oldest=2, newest=2), events=[receipt(2)] * 129),
            dict(snapshot([], oldest=3, newest=2)),
            snapshot([], oldest=8, newest=11),
            snapshot([receipt(1), receipt(3)], oldest=1, newest=3),
            snapshot([receipt(1)], oldest=0, newest=0),
            snapshot([receipt(1 << 64)]),
            dict(snapshot([], oldest=0, newest=4)),
            {"schema": 1, "generation": GENERATION},
            [snapshot([receipt(2)], oldest=2, newest=2)],
        ]
        for payload in payloads:
            with self.subTest(payload=str(payload)[:48]):
                self.fixture(answer(payload))
                completed = self.run_capture(base=self.base_for(self.servers[-1]))
                self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
                self.assertEqual(self.report(completed)["status"], "malformed")
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 1)

        self.fixture(answer(b'{"schema": 1, "generation": "'))
        broken = self.run_capture(base=self.base_for(self.servers[-1]))
        self.assertEqual(broken.returncode, 4, broken.stderr)
        self.assertEqual(self.report(broken)["failure"], "json")

    def test_oversized_answer_is_refused(self):
        payload = snapshot([receipt(1)], oldest=1, newest=1)
        payload["padding"] = "x" * (300 * 1024)
        self.fixture(answer(payload))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 4, completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "oversized")
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 0)

        # A body without a usable Content-Length is bounded by the reader.
        self.fixture(answer(b'{"schema":1,"padding":"' + b"y" * (300 * 1024) + b'"}')).omit_length = True
        streamed = self.run_capture(base=self.base_for(self.servers[-1]))
        self.assertEqual(streamed.returncode, 4, streamed.stderr)

    def test_a_bad_trace_id_is_dropped_and_counted(self):
        payload = snapshot([
            receipt(1, trace_id="0192F3A4-5B6C-7D8E-9F01-23456789ABCD"),
            receipt(2, trace_id="0192f3a4-5b6c-4d8e-9f01-23456789abcd"),
            receipt(3, trace_id=TRACE_ID),
            receipt(4, trace_id="not-a-uuid"),
            receipt(5, trace_id=42),
        ], oldest=1, newest=5)
        self.fixture(answer(payload))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(self.report(completed)["trace_rejected"], 4)
        self.assertEqual([row[0] for row in self.rows("SELECT trace_id FROM events ORDER BY seq")],
                         [None, None, TRACE_ID, None, None])

    def test_retention_prunes_oldest_rows_and_keeps_the_window(self):
        events = [receipt(seq, outcome="relayed", model_callbacks=1) for seq in range(1, 6)]
        self.fixture(answer(snapshot(events, oldest=1, newest=5)))
        completed = self.run_capture("--max-events", "3", "--max-polls", "1")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq"), [(3,), (4,), (5,)])
        self.assertEqual(self.rows("SELECT COUNT(*) FROM polls")[0][0], 1)
        self.assertEqual(self.rows("PRAGMA integrity_check")[0][0], "ok")
        self.assertEqual(self.report(completed)["archive"], {"events": 3, "polls": 1})

    def test_an_unrelated_file_is_never_overwritten(self):
        notes = "operator notes, not an archive\n"
        self.output.write_text(notes, encoding="utf8")
        server = self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 5, completed.stderr)
        self.assertEqual(self.output.read_text(encoding="utf8"), notes)
        self.assertEqual(server.seen, [])

        other = self.directory / "other.sqlite3"
        connection = sqlite3.connect(str(other))
        try:
            connection.execute("CREATE TABLE important (value TEXT)")
            connection.execute("INSERT INTO important VALUES ('keep me')")
            connection.commit()
        finally:
            connection.close()
        refused = self.run_capture("--show", output=other)
        self.assertEqual(refused.returncode, 5, refused.stderr)
        connection = sqlite3.connect(str(other))
        try:
            self.assertEqual(connection.execute("SELECT value FROM important").fetchall(), [("keep me",)])
        finally:
            connection.close()

        folder = self.directory / "folder"
        folder.mkdir()
        self.assertEqual(self.run_capture(output=folder).returncode, 5)
        missing = self.run_capture("--show", output=self.directory / "absent.sqlite3")
        self.assertEqual(missing.returncode, 5, missing.stderr)
        self.assertFalse((self.directory / "absent.sqlite3").exists())

    def test_two_collectors_on_one_archive_stay_consistent(self):
        payload = snapshot([receipt(seq, incident_seq=1, outcome="relayed") for seq in range(1, 21)],
                           oldest=1, newest=20)
        server = self.fixture(answer(payload))
        command = [sys.executable, "-B", str(SCRIPT), "--base-url", self.base_for(server),
                   "--output", str(self.output), "--once"]
        environment = {k: v for k, v in os.environ.items() if "PROXY" not in k.upper()}
        environment["BILI_MANAGEMENT_KEY"] = KEY
        workers = [subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, env=environment) for _ in range(4)]
        for worker in workers:
            _, errors = worker.communicate(timeout=180)
            self.assertEqual(worker.returncode, 0, errors)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 20)
        self.assertEqual(
            self.rows("SELECT COUNT(DISTINCT generation || ':' || seq) FROM events")[0][0], 20)
        self.assertEqual(self.rows("PRAGMA integrity_check")[0][0], "ok")
        self.assertEqual(len(server.seen), 4)

    def test_proxy_environment_is_ignored(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        completed = self.run_capture(env_extra={
            "HTTP_PROXY": "http://127.0.0.1:%d" % closed_port(),
            "HTTPS_PROXY": "http://127.0.0.1:%d" % closed_port(),
            "ALL_PROXY": "http://127.0.0.1:%d" % closed_port(),
        })
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(self.report(completed)["stored"], 1)

    def test_polling_loop_stops_on_a_refused_answer(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)),
                     answer({"schema": 1, "generation": GENERATION}))
        completed = self.run_capture("--interval", "5", "--timeout", "5", once=False)
        self.assertEqual(completed.returncode, 4, completed.stderr)
        statuses = [json.loads(line)["status"] for line in completed.stdout.splitlines() if line.strip()]
        self.assertEqual(statuses, ["ok", "malformed"])
        self.assertEqual(len(self.servers[0].seen), 2)

    def test_invalid_ipv6_origin_is_a_usage_error(self):
        run = self.run_capture(base="http://[127.0.0.1")
        self.assertEqual(run.returncode, 2, run.stderr)
        self.assertNotIn("Traceback", run.stderr)

    def test_an_interval_outside_the_bounds_is_refused(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        for arguments, message in (
            (("--interval", "1"), "between 5 and 3600"),
            (("--interval", "4000"), "between 5 and 3600"),
            (("--timeout", "0"), "between 1 and 120"),
            (("--timeout", "600"), "between 1 and 120"),
            (("--max-events", "0"), "positive integer"),
            (("--limit", str(1 << 80)), "positive integer"),
            (("--max-events", "5001"), "retention limits"),
            (("--max-polls", "2001"), "retention limits"),
        ):
            with self.subTest(arguments=arguments):
                completed = self.run_capture(*arguments)
                self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
                self.assertIn(message, completed.stderr)
        self.assertEqual(self.servers[0].seen, [])

    def test_unattended_run_survives_transient_failures_and_recovers(self):
        server = self.fixture(answer(snapshot([], generation=GENERATION, oldest=0, newest=0)),
                              (503, b"", {}),
                              answer(snapshot([receipt(1)], oldest=1, newest=1)),
                              answer({}, status=401))
        errors = {k: v for k, v in os.environ.items() if "PROXY" not in k.upper()}
        errors["BILI_MANAGEMENT_KEY"] = KEY
        command = [sys.executable, "-B", str(SCRIPT), "--base-url", self.base_for(server),
                   "--output", str(self.output), "--interval", "5", "--timeout", "5"]
        run = subprocess.run(command, capture_output=True, text=True, env=errors, timeout=60)
        self.assertEqual(run.returncode, 6, run.stderr)
        lines = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual([line["status"] for line in lines], ["ok", "unreachable", "ok", "unauthorized"])
        self.assertEqual(lines[2]["stored"], 1)
        self.assertIn("recovered", lines[2]["notes"])
        self.assertEqual(len(server.seen), 4)

    def test_interrupted_http_frames_are_recorded_and_retried(self):
        server = self.fixture((200, b'10\r\nshort', {'Transfer-Encoding': 'chunked'}),
                              (200, b'{}', {'Content-Length': '20'}),
                              answer(snapshot([receipt(1)])), (403, b'', {}))
        run = self.run_capture('--interval', '5', once=False)
        self.assertEqual(run.returncode, 6, run.stderr)
        reports = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual([r['status'] for r in reports], ['unreachable', 'unreachable', 'ok', 'unauthorized'])
        self.assertEqual([r['failure'] for r in reports[:2]], ['incomplete', 'incomplete'])
        self.assertIn('recovered', reports[2]['notes'])
        self.assertEqual(len(server.seen), 4)
        self.assertEqual(self.rows('SELECT COUNT(*) FROM events'), [(1,)])

    def test_a_refused_key_stops_the_loop_immediately(self):
        server = self.fixture((401, b'{"error":"unauthorized"}', {}))
        completed = self.run_capture("--interval", "5", once=False)
        self.assertEqual(completed.returncode, 6, completed.stderr)
        self.assertEqual(len(server.seen), 1)
        self.assertEqual(self.report(completed)["status"], "unauthorized")

    def test_an_existing_empty_file_or_foreign_database_is_never_adopted(self):
        server = self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        empty = self.directory / "empty.sqlite3"
        empty.write_bytes(b"")
        completed = self.run_capture(output=empty)
        self.assertEqual(completed.returncode, 5, completed.stderr)
        self.assertEqual(empty.stat().st_size, 0)

        unmarked = self.directory / "unmarked.sqlite3"
        connection = sqlite3.connect(str(unmarked))
        try:
            connection.execute("PRAGMA application_id = 1")
            connection.execute("CREATE TABLE store (marker TEXT PRIMARY KEY, store_version INTEGER)")
            connection.execute("INSERT INTO store VALUES ('capture_incidents', 1)")
            connection.execute("CREATE TABLE generations (generation TEXT)")
            connection.execute("CREATE TABLE events (generation TEXT)")
            connection.execute("CREATE TABLE polls (generation TEXT)")
            connection.commit()
        finally:
            connection.close()
        refused = self.run_capture(output=unmarked)
        self.assertEqual(refused.returncode, 5, refused.stderr)
        self.assertEqual(self.run_capture("--show", output=unmarked).returncode, 5)
        self.assertEqual(server.seen, [])

        created = self.run_capture(output=self.output)
        self.assertEqual(created.returncode, 0, created.stderr)
        connection = sqlite3.connect(str(self.output))
        try:
            self.assertEqual(connection.execute("PRAGMA application_id").fetchone()[0], 0x42494C49)
            self.assertEqual(connection.execute("SELECT marker, store_version FROM store").fetchall(),
                             [("capture_incidents", 1)])
        finally:
            connection.close()

    def test_show_never_writes_an_archive(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        before = (self.output.stat().st_size, self.output.stat().st_mtime_ns,
                  self.output.read_bytes())
        shown = self.run_capture("--show")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        after = (self.output.stat().st_size, self.output.stat().st_mtime_ns,
                 self.output.read_bytes())
        self.assertEqual(before, after)

        absent = self.directory / "never-created.sqlite3"
        missing = self.run_capture("--show", output=absent)
        self.assertEqual(missing.returncode, 5, missing.stderr)
        self.assertFalse(absent.exists())

    def test_pruned_receipts_are_not_stored_again(self):
        payload = snapshot([receipt(seq, outcome="relayed") for seq in range(1, 6)],
                           oldest=1, newest=5)
        self.fixture(answer(payload))
        first = self.run_capture("--max-events", "2")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq"), [(4,), (5,)])

        # The same window arrives again: the cursor, not the surviving rows,
        # decides that 1-3 were already seen.
        again = self.run_capture("--max-events", "2")
        self.assertEqual(again.returncode, 0, again.stderr)
        report = self.report(again)
        self.assertEqual((report["stored"], report["duplicates"]), (0, 5))
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq"), [(4,), (5,)])

        # A window that starts after the cursor still records the gap.
        advanced = snapshot([receipt(seq) for seq in range(1, 9)], oldest=1, newest=8)
        self.fixture(answer(advanced))
        report = self.report(self.run_capture("--max-events", "2",
                                             base=self.base_for(self.servers[-1])))
        self.assertEqual(report["stored"], 3)
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq"), [(7,), (8,)])

        gap = snapshot([receipt(seq) for seq in range(20, 23)], oldest=20, newest=22)
        self.fixture(answer(gap))
        report = self.report(self.run_capture("--max-events", "2",
                                             base=self.base_for(self.servers[-1])))
        self.assertIn("gap", report["notes"])
        self.assertEqual(report["stored"], 3)
        view = self.show()
        self.assertEqual(view["generations"][0]["last_seq"], 22)

    def test_two_generations_are_distinguishable_and_old_cursors_are_dropped(self):
        self.fixture(answer(snapshot([receipt(1), receipt(2, incident_seq=1, outcome="relayed")],
                                    oldest=1, newest=2)))
        self.assertEqual(self.run_capture().returncode, 0)

        # A reload restarts seq numbering: the same seq must stay two rows.
        self.fixture(answer(snapshot([receipt(1)], generation=OTHER_GENERATION,
                                    oldest=1, newest=1)))
        restarted = self.report(self.run_capture(base=self.base_for(self.servers[-1])))
        self.assertIn("restarted", restarted["notes"])
        self.assertEqual(restarted["stored"], 1)

        view = self.show()
        pairs = sorted((row["generation"], row["seq"]) for row in view["events"])
        self.assertEqual(pairs, sorted([(GENERATION, 1), (GENERATION, 2),
                                       (OTHER_GENERATION, 1)]))
        self.assertEqual(len(view["generations"]), 2)
        self.assertEqual({row["generation"] for row in view["generations"]},
                         {GENERATION, OTHER_GENERATION})

        # With retention of one receipt, the older generation keeps neither a
        # receipt nor a poll, so its cursor is dropped rather than growing.
        self.fixture(answer(snapshot([receipt(1)], generation=OTHER_GENERATION,
                                    oldest=1, newest=1)))
        trimmed = self.report(self.run_capture("--max-events", "1", "--max-polls", "1",
                                              base=self.base_for(self.servers[-1])))
        self.assertEqual(trimmed["archive"], {"events": 1, "polls": 1})
        cursor = sqlite3.connect(self.output.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            generations = cursor.execute("SELECT generation FROM generations").fetchall()
        finally:
            cursor.close()
        self.assertEqual(generations, [(OTHER_GENERATION,)])

    def test_a_slow_body_stops_at_the_deadline(self):
        class Slow(Fixture):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "1000")
                self.end_headers()
                try:
                    for _ in range(50):
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(0.2)
                except OSError:
                    pass

        server = Server(("127.0.0.1", 0), Slow)
        server.seen = []
        server.answers = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        started = time.monotonic()
        completed = self.run_capture("--timeout", "2", base=self.base_for(server))
        elapsed = time.monotonic() - started
        self.assertEqual(completed.returncode, 3, completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "timeout")
        self.assertLess(elapsed, 8, "the body read ignored the deadline")

    def test_trickled_headers_cannot_hold_the_poll(self):
        class SlowHeaders(Fixture):
            def do_GET(self):
                try:
                    self.wfile.write(b'HTTP/1.0 200 OK\r\nX-Hold: ')
                    for _ in range(80):
                        self.wfile.write(b'1')
                        self.wfile.flush()
                        time.sleep(.1)
                except OSError:
                    pass
        server = Server(('127.0.0.1', 0), SlowHeaders)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        start = time.monotonic()
        result = self.run_capture('--timeout', '1', base=self.base_for(server))
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(self.report(result)['failure'], 'timeout')
        self.assertLess(time.monotonic() - start, 5)

    def test_the_errno_pair_is_kept_only_as_a_strict_pair(self):
        payload = snapshot([
            receipt(1, os_errno=28, os="linux"),
            receipt(2, os_errno=4294967295, os="windows"),
            receipt(3),
            receipt(4, os_errno=5, os="darwin"),
        ], oldest=1, newest=4)
        self.fixture(answer(payload))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        stored = self.rows("SELECT os_errno, os FROM events ORDER BY seq")
        self.assertEqual(stored, [(28, "linux"), (4294967295, "windows"), (None, None), (5, "darwin")])
        view = self.show()
        pairs = [(row.get("os_errno"), row.get("os")) for row in view["events"]]
        self.assertEqual(pairs, [(28, "linux"), (4294967295, "windows"), (None, None), (5, "darwin")])

        for broken in (
            {"os_errno": 28},
            {"os": "linux"},
            {"os_errno": 0, "os": "linux"},
            {"os_errno": 4294967296, "os": "linux"},
            {"os_errno": "28", "os": "linux"},
            {"os_errno": 28, "os": "freebsd"},
            {"os_errno": True, "os": "linux"},
        ):
            with self.subTest(event=broken):
                self.fixture(answer(snapshot([dict(receipt(1), **broken)], oldest=1, newest=1)))
                refused = self.run_capture(base=self.base_for(self.servers[-1]))
                self.assertEqual(refused.returncode, 4, refused.stdout + refused.stderr)

    def test_a_store_from_a_newer_layout_is_refused_untouched(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        connection = sqlite3.connect(str(self.output))
        try:
            connection.execute("UPDATE store SET store_version = 2")
            connection.commit()
        finally:
            connection.close()
        before = self.output.read_bytes()
        refused = self.run_capture()
        self.assertEqual(refused.returncode, 5, refused.stderr)
        self.assertEqual(self.output.read_bytes(), before)
        self.assertEqual(self.run_capture("--show").returncode, 5)

    def test_an_unchanged_seq_is_not_an_incident(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        repeated = self.run_capture()
        self.assertEqual(repeated.returncode, 0, repeated.stderr)
        report = self.report(repeated)
        self.assertEqual(report["notes"], [])
        self.assertEqual((report["stored"], report["duplicates"]), (0, 1))


if __name__ == "__main__":
    unittest.main()
