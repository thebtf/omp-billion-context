"""Archive-retention checks for scripts/capture_incidents.py.

Run: python -B -m unittest discover -s test -p test_capture_archive.py

Reuses the public fixture helpers from test_capture_incidents instead of
inheriting its TestCase, so discovery runs those checks once.
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from test_capture_incidents import (
    KEY,
    SCRIPT,
    Fixture,
    Server,
    answer,
    closed_port,
    receipt,
    snapshot,
)

sys.path.insert(0, str(SCRIPT.parent))


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix="capture-archive-"))
        self.output = self.directory / "archive.sqlite3"
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        for path in self.directory.rglob("*"):
            path.unlink()
        self.directory.rmdir()

    def fixture(self, *answers):
        server = Server(("127.0.0.1", 0), Fixture)
        server.seen = []
        server.answers = list(answers)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return server

    def environment(self):
        environment = {k: v for k, v in os.environ.items() if "PROXY" not in k.upper()}
        environment["BILI_MANAGEMENT_KEY"] = KEY
        return environment

    def capture(self, *arguments, base=None):
        command = [sys.executable, "-B", str(SCRIPT)]
        if "--show" in arguments:
            command += ["--output", str(self.output)]
        else:
            base = base or "http://127.0.0.1:%d" % self.servers[0].server_address[1]
            command += ["--base-url", base, "--output", str(self.output), "--once"]
        command += [str(argument) for argument in arguments]
        return subprocess.run(command, capture_output=True, text=True,
                              env=self.environment(), timeout=180, cwd=str(self.directory))

    @staticmethod
    def report(completed):
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        if not lines:
            raise AssertionError("no report on stdout\n" + completed.stderr)
        import json

        return json.loads(lines[-1])

    def rows(self, query, parameters=()):
        connection = sqlite3.connect(self.output.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            return connection.execute(query, parameters).fetchall()
        finally:
            connection.close()

    def show(self):
        completed = self.capture("--show")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return self.report(completed)

    def test_a_failed_poll_still_applies_the_receipt_limit(self):
        self.fixture(answer(snapshot([receipt(seq) for seq in range(1, 4)],
                                    oldest=1, newest=3)))
        first = self.capture()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events")[0][0], 3)

        unavailable = "http://127.0.0.1:%d" % closed_port()
        failed = self.capture("--max-events", "1", base=unavailable)
        self.assertEqual(failed.returncode, 3, failed.stderr)
        self.assertEqual(self.report(failed)["status"], "unreachable")
        self.assertEqual(self.rows("SELECT seq FROM events"), [(3,)])
        self.assertEqual(self.report(failed)["archive"]["events"], 1)

    def test_a_failed_poll_drops_a_cursor_whose_last_poll_was_evicted(self):
        other = "fedcba9876543210fedcba9876543210"
        self.fixture(answer(snapshot([], generation=other, oldest=0, newest=0)))
        first = self.capture("--max-polls", "1")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.rows("SELECT generation FROM generations"), [(other,)])

        unavailable = "http://127.0.0.1:%d" % closed_port()
        failed = self.capture("--max-polls", "1", base=unavailable)
        self.assertEqual(failed.returncode, 3, failed.stderr)
        self.assertEqual(self.rows("SELECT generation FROM generations"), [])
        view = self.show()
        self.assertEqual(view["generations"], [])
        self.assertEqual(view["archive"], {"events": 0, "polls": 1})

    def test_a_start_pruned_in_the_same_commit_is_reported_as_a_tail(self):
        self.fixture(answer(snapshot([receipt(1)], oldest=1, newest=1)))
        self.assertEqual(self.capture().returncode, 0)

        # The transition for incident 1 arrives, and retention of one receipt
        # removes its start in the same commit.
        self.fixture(answer(snapshot([
            receipt(1, incident_seq=1),
            receipt(2, incident_seq=1, outcome="relayed", model_callbacks=1),
        ], oldest=1, newest=2)))
        report = self.report(self.capture("--max-events", "1",
                                         base="http://127.0.0.1:%d"
                                              % self.servers[-1].server_address[1]))
        self.assertEqual(report["stored"], 1)
        self.assertIn("tail_without_start", report["notes"])
        self.assertEqual(self.rows("SELECT seq, incident_seq FROM events"), [(2, 1)])

    def test_the_archive_lock_is_held_across_the_fetch(self):
        arrived = threading.Event()

        class Delayed(Fixture):
            def do_GET(self):
                arrived.set()
                time.sleep(1.5)
                super().do_GET()

        server = Server(("127.0.0.1", 0), Delayed)
        server.seen = []
        server.answers = [answer(snapshot([receipt(1)], oldest=1, newest=1))]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)

        process = subprocess.Popen(
            [sys.executable, "-B", str(SCRIPT), "--base-url",
             "http://127.0.0.1:%d" % server.server_address[1],
             "--output", str(self.output), "--once"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env=self.environment())
        try:
            self.assertTrue(arrived.wait(60), "the fetch never reached the fixture")
            contender = sqlite3.connect(str(self.output), timeout=0.2, isolation_level=None)
            try:
                with self.assertRaises(sqlite3.OperationalError):
                    contender.execute("BEGIN IMMEDIATE")
            finally:
                contender.close()
            _, errors = process.communicate(timeout=180)
            self.assertEqual(process.returncode, 0, errors)
            contender = sqlite3.connect(str(self.output), timeout=0.2, isolation_level=None)
            try:
                contender.execute("BEGIN IMMEDIATE")
                contender.execute("ROLLBACK")
            finally:
                contender.close()
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    def test_overlapping_windows_from_two_collectors_lose_nothing(self):
        lock = threading.Lock()
        windows = [
            answer(snapshot([receipt(seq) for seq in range(2, 6)], oldest=2, newest=5)),
            answer(snapshot([receipt(seq) for seq in range(6, 10)], oldest=6, newest=9)),
        ]
        delivered = []

        class Sequenced(Fixture):
            def do_GET(self):
                with lock:
                    position = len(delivered)
                    delivered.append(position)
                if position == 0:
                    time.sleep(1.0)
                self.server.answers = [windows[min(position, 1)]]
                super().do_GET()

        server = Server(("127.0.0.1", 0), Sequenced)
        server.seen = []
        server.answers = list(windows)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)

        command = [sys.executable, "-B", str(SCRIPT), "--base-url",
                   "http://127.0.0.1:%d" % server.server_address[1],
                   "--output", str(self.output), "--once"]
        first = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True, env=self.environment())
        second = None
        try:
            time.sleep(0.4)  # let the first collector take its lock and start fetching
            second = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      text=True, env=self.environment())
            second_out, second_err = second.communicate(timeout=180)
            first_out, first_err = first.communicate(timeout=180)
        finally:
            for process in (first, second):
                if process is not None and process.poll() is None:
                    process.kill()
                    process.communicate()

        self.assertIsNotNone(second)
        self.assertEqual(second.returncode, 0, second_err)
        self.assertEqual(first.returncode, 0, first_err)
        reports = [json.loads(text) for text in (first_out.strip(), second_out.strip())]
        self.assertEqual([report["status"] for report in reports], ["ok", "ok"])
        self.assertEqual(self.rows("SELECT seq FROM events ORDER BY seq"),
                         [(seq,) for seq in range(2, 10)])

    def test_show_reads_one_transaction(self):
        self.fixture(answer(snapshot([receipt(1), receipt(2, incident_seq=1, outcome="relayed")],
                                    oldest=1, newest=2)))
        self.assertEqual(self.capture().returncode, 0)

        import capture_incidents

        connection = sqlite3.connect(
            self.output.resolve().as_uri() + "?mode=ro", uri=True, isolation_level=None)
        connection.row_factory = sqlite3.Row
        statements = []
        connection.set_trace_callback(statements.append)
        try:
            report = capture_incidents.read_archive(connection, None, 10)
        finally:
            connection.close()
        keywords = [statement.split()[0].upper() for statement in statements
                    if statement.split()]
        self.assertEqual(keywords[0], "BEGIN")
        self.assertEqual(keywords[-1], "COMMIT")
        self.assertEqual(len(report["events"]), 2)
        selects = [index for index, statement in enumerate(statements)
                   if statement.lstrip().upper().startswith("SELECT")]
        self.assertTrue(selects)
        self.assertGreater(selects[0], 0)
        self.assertLess(selects[-1], len(statements) - 1)


if __name__ == "__main__":
    unittest.main()
