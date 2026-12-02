"""Focused checks for the --telemetry scope of scripts/capture_incidents.py.

Run: python -B -m unittest discover -s test -p test_capture_telemetry.py

The snapshots here mirror telemetry.go: the collector must store exactly the
schema-1 allowlist and nothing else, so every payload below is either the real
shape or one field away from it.
"""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from test_capture_incidents import KEY, SCRIPT, Fixture, Server, answer, closed_port

GENERATION = "0123456789abcdef0123456789abcdef"
PREVIOUS_GENERATION = "fedcba9876543210fedcba9876543210"
TRACE_ID = "0192f3a4-5b6c-7d8e-9f01-23456789abcd"
ENDPOINT_PATH = "/v0/management/plugins/omp-billion-context/webui-data"


def cache(measured=0, hits=0, misses=0):
    return {"measured_calls": measured, "hit_tokens": hits, "miss_tokens": misses}


def turn(seq, outcome="ok", decision="required", **extra):
    row = {
        "seq": seq,
        "started_at": "2026-12-02T13:41:%02d.500000000Z" % (seq % 60),
        "elapsed_ms": 1200 + seq,
        "worker_ms": 40,
        "model_ms": 900,
        "protocol": "chat",
        "stream": True,
        "outcome": outcome,
        "decision": decision,
        "main_calls": 1,
        "summary_calls": 1 if decision != "not_recommended" else 0,
        "folds": {"advisory_saved": 1} if decision != "not_recommended" else {},
        "cache": cache(2, 500, 300),
        "main_cache": cache(1, 400, 200),
        "summary_cache": cache(1, 100, 100),
        "reads": 1,
    }
    row.update(extra)
    return row


def snapshot(recent, generation=GENERATION, version="0.6.8", started=None, in_flight=None,
             outcomes=None, reasons=None, **extra):
    finished = recent[-1]["seq"] if recent else 0
    total = finished if started is None else started
    payload = {
        "schema": 1,
        "version": version,
        "generation": generation,
        "started_at": "2026-12-02T13:40:00Z",
        "started": total,
        "finished": finished,
        "active": total - finished,
        "overwritten": finished - len(recent),
        "recent": recent,
        "in_flight": in_flight or [],
        "outcomes": outcomes or ({"ok": finished} if finished else {}),
        "main_calls": finished,
        "summary_calls": finished,
        "routes": {"claimed": finished, "bypassed": 0, "reasons": reasons or {}},
        "handoff": {"requested": 0, "available": 0, "empty": 0, "failed": 0},
    }
    payload.update(extra)
    return payload


class TelemetryCaptureTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix="capture-telemetry-"))
        self.output = self.directory / "telemetry.sqlite3"
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        shutil.rmtree(self.directory, ignore_errors=True)

    def fixture(self, *answers):
        server = Server(("127.0.0.1", 0), Fixture)
        server.seen = []
        server.answers = list(answers)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return server

    def base_for(self, server):
        return "http://127.0.0.1:%d" % server.server_address[1]

    def run_capture(self, *arguments, base=None, output=None, once=True):
        environment = {k: v for k, v in os.environ.items() if "PROXY" not in k.upper()}
        environment.pop("BILI_MANAGEMENT_KEY", None)
        environment["BILI_MANAGEMENT_KEY"] = KEY
        target = str(output or self.output)
        command = [sys.executable, "-B", str(SCRIPT), "--telemetry", "--output", target]
        if not (arguments and "--show" in arguments):
            base = base or self.base_for(self.servers[0])
            command += ["--base-url", base]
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

    def show(self, *arguments):
        return self.run_capture("--show", *arguments)

    def test_a_normal_turn_and_a_timeout_are_stored_with_typed_fields(self):
        server = self.fixture(answer(snapshot([
            turn(1),
            turn(2, outcome="timeout", error_status=504, trace_id=TRACE_ID),
        ], started=3, in_flight=[{
            "started_at": "2026-12-02T13:41:09Z", "elapsed_ms": 250,
            "protocol": "messages", "stream": False, "stage": "main_model",
        }], reasons={"missing_session_id": 4})))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        report = self.report(completed)
        self.assertEqual(report["status"], "ok")
        self.assertEqual(report["generation"], GENERATION)
        self.assertEqual(report["version"], "0.6.8")
        self.assertEqual(report["notes"], ["first"])
        self.assertEqual(report["archive"], {"snapshots": 1, "polls": 1})

        request = server.seen[0]
        self.assertEqual(request["key"], KEY)
        self.assertEqual(request["path"],
                         ENDPOINT_PATH + "?target=%2Ftelemetry")

        view = self.show()
        self.assertEqual(view.returncode, 0, view.stderr)
        body = self.report(view)
        self.assertEqual(body["schema"], 1)
        self.assertEqual([row["seq"] for row in body["recent"]], [1, 2])
        self.assertEqual(body["recent"][1]["outcome"], "timeout")
        self.assertEqual(body["recent"][1]["error_status"], 504)
        self.assertEqual(body["recent"][1]["trace_id"], TRACE_ID)
        self.assertNotIn("error_status", body["recent"][0])
        self.assertEqual(body["recent"][0]["main_cache"], cache(1, 400, 200))
        self.assertEqual(body["recent"][0]["summary_cache"], cache(1, 100, 100))
        self.assertEqual(body["recent"][0]["folds"], {"advisory_saved": 1})
        self.assertEqual(body["in_flight"][0]["stage"], "main_model")
        self.assertEqual(body["routes"]["reasons"], {"missing_session_id": 4})
        self.assertEqual(body["active"], 1)

    def test_a_repeated_snapshot_is_not_a_new_turn(self):
        payload = snapshot([turn(1)], started=1)
        self.fixture(answer(payload), answer(payload), answer(payload))
        reports = []
        for _ in range(3):
            completed = self.run_capture()
            self.assertEqual(completed.returncode, 0, completed.stderr)
            reports.append(self.report(completed))
        self.assertEqual([report["finished"] for report in reports], [1, 1, 1])
        self.assertEqual([report["notes"] for report in reports],
                         [["first"], [], []])
        view = self.report(self.show())
        self.assertEqual([row["seq"] for row in view["recent"]], [1])
        self.assertEqual(view["finished"], 1)

    def test_a_503_leaves_the_last_snapshot_history_not_current(self):
        self.fixture(answer(snapshot([turn(1)], started=1)),
                     answer(b"telemetry unavailable", status=503))
        self.assertEqual(self.run_capture().returncode, 0)
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 3, completed.stdout + completed.stderr)
        report = self.report(completed)
        self.assertEqual(report["status"], "unreachable")
        self.assertEqual(report["http_status"], 503)

        view = self.show()
        self.assertEqual(view.returncode, 3, view.stdout + view.stderr)
        failure = self.report(view)
        self.assertTrue(failure["stale"])
        self.assertNotIn("recent", failure)

        # The prior sample is still exportable, but only when asked for by name.
        prior = self.show("--generation", GENERATION)
        self.assertEqual(prior.returncode, 0, prior.stderr)
        self.assertEqual(self.report(prior)["generation"], GENERATION)

    def test_an_unknown_schema_is_refused_and_does_not_become_current(self):
        self.fixture(answer(snapshot([turn(1)], started=1)),
                     answer(snapshot([turn(2)], started=2, schema=2)))
        self.assertEqual(self.run_capture().returncode, 0)
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "schema")
        view = self.show()
        self.assertEqual(view.returncode, 3)
        self.assertTrue(self.report(view)["stale"])

    def test_a_restart_across_two_releases_keeps_both_generations_exportable(self):
        self.fixture(answer(snapshot([turn(1)], generation=PREVIOUS_GENERATION, version="0.6.8")),
                     answer(snapshot([turn(1)], generation=GENERATION, version="0.6.9")))
        self.assertEqual(self.run_capture().returncode, 0)
        second = self.run_capture()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.report(second)["notes"], ["restarted"])

        current = self.report(self.show())
        self.assertEqual((current["generation"], current["version"]), (GENERATION, "0.6.9"))
        prior = self.report(self.show("--generation", PREVIOUS_GENERATION))
        self.assertEqual((prior["generation"], prior["version"]),
                         (PREVIOUS_GENERATION, "0.6.8"))
        missing = self.show("--generation", "0" * 32)
        self.assertEqual(missing.returncode, 5)

    def test_a_malicious_extra_field_is_refused_before_storage(self):
        payload = snapshot([turn(1)], started=1)
        payload["sessions"] = ["/plugins/omp-billion-context/sessions/private.json"]
        turn_payload = snapshot([turn(1, prompt="secret text")], started=1)
        routes = snapshot([turn(1)], started=1)
        routes["routes"]["reasons"]["made_up_reason"] = 3
        self.fixture(answer(payload), answer(turn_payload), answer(routes))
        for token in ("object", "recent", "reasons"):
            completed = self.run_capture()
            self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
            self.assertEqual(self.report(completed)["failure"], token)
        with self.output.open("rb") as stream:
            archive = stream.read()
        for secret in (b"private.json", b"secret text", b"made_up_reason", KEY.encode()):
            self.assertNotIn(secret, archive)
        self.assertEqual(
            sqlite3.connect(str(self.output)).execute(
                "SELECT COUNT(*) FROM snapshots").fetchone()[0], 0)

    def test_the_incident_archive_is_never_adopted_as_a_telemetry_one(self):
        self.fixture(answer({
            "schema": 1, "generation": GENERATION, "started_at": "2026-12-02T13:40:00Z",
            "oldest_seq": 1, "newest_seq": 1, "overwritten": 0,
            "events": [{
                "seq": 1, "incident_seq": 1, "at": "2026-12-02T13:41:00Z",
                "protocol": "chat", "stream": False, "operation": "mkdir_sessions",
                "reason": "full", "outcome": "refused", "model_callbacks": 0,
            }],
        }))
        command = [sys.executable, "-B", str(SCRIPT), "--base-url",
                   self.base_for(self.servers[0]), "--output", str(self.output), "--once"]
        environment = dict(os.environ, BILI_MANAGEMENT_KEY=KEY)
        environment = {k: v for k, v in environment.items() if "PROXY" not in k.upper()}
        self.assertEqual(subprocess.run(command, capture_output=True, text=True,
                                        env=environment, timeout=180).returncode, 0)

        completed = self.run_capture()
        self.assertEqual(completed.returncode, 5, completed.stdout + completed.stderr)
        self.assertIn("did not create", completed.stderr)
        # The incident archive is untouched and still readable in its own scope.
        incident = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--output", str(self.output), "--show"],
            capture_output=True, text=True, timeout=180)
        self.assertEqual(incident.returncode, 0, incident.stderr)
        self.assertEqual(len(self.report(incident)["events"]), 1)

    def test_show_refuses_an_archive_that_does_not_exist(self):
        completed = self.show()
        self.assertEqual(completed.returncode, 5)
        self.assertFalse(self.output.exists())

    def test_an_unreachable_endpoint_is_recorded_not_hidden(self):
        port = closed_port()
        completed = self.run_capture(base="http://127.0.0.1:%d" % port)
        self.assertEqual(completed.returncode, 3, completed.stderr)
        self.assertEqual(self.report(completed)["status"], "unreachable")
        view = self.show()
        self.assertEqual(view.returncode, 3)
        self.assertEqual(self.report(view)["status"], "unreachable")

    def test_an_incident_from_another_window_is_accepted(self):
        # Release-gate case: the second refused turn of a generation cites
        # incident 4, because incident_seq numbers the incident window.
        payload = snapshot([
            turn(1, outcome="storage_error", decision="storage_refused", incident_seq=1),
            turn(2, outcome="storage_error", decision="storage_refused", incident_seq=4),
        ], started=2)
        self.fixture(answer(payload))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        body = self.report(self.show())
        self.assertEqual([row.get("incident_seq") for row in body["recent"]], [1, 4])
        self.assertEqual([row["outcome"] for row in body["recent"]],
                         ["storage_error", "storage_error"])

    def test_an_incident_seq_below_one_is_refused(self):
        self.fixture(answer(snapshot([turn(1, incident_seq=0)], started=1)))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "incident_seq")

    def test_only_a_release_version_is_stored(self):
        for version in ("0.6.9", "0.6.9-rc.1"):
            server = self.fixture(answer(snapshot([turn(1)], started=1, version=version)))
            completed = self.run_capture(base=self.base_for(server))
            self.assertEqual(completed.returncode, 0,
                             version + ": " + completed.stderr)
            self.assertEqual(self.report(self.show())["version"], version)
        for version in ("C:/private/model-name", "gpt-5 secret", "v0.6.9", "0.6.9+build.7", ""):
            server = self.fixture(answer(snapshot([turn(1)], started=1, version=version)))
            completed = self.run_capture(base=self.base_for(server))
            self.assertEqual(completed.returncode, 4, version + " was accepted")
            self.assertEqual(self.report(completed)["failure"], "version")

    def test_engine_error_is_not_in_the_outcome_vocabulary(self):
        self.fixture(answer(snapshot([turn(1, outcome="engine_error")], started=1)))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "outcome")

    def test_inconsistent_run_outcomes_are_not_archived(self):
        self.fixture(answer(snapshot([turn(1)], outcomes={"ok": 1, "timeout": 1})))
        rejected = self.run_capture()
        self.assertEqual(rejected.returncode, 4, rejected.stdout + rejected.stderr)
        self.assertEqual(self.report(rejected)["failure"], "outcomes")

    def test_a_tail_shorter_than_the_producer_holds_is_refused(self):
        # The producer keeps exactly min(finished, 128) rows. finished=1 with
        # an empty tail says nothing finished while overwritten=1 says the only
        # turn is gone, so the cardinality check has to fire before overwritten.
        short = snapshot([turn(1)], started=1)
        short["recent"] = []
        short["overwritten"] = 1
        # 128 rows are retained at finished=200, so 127 of them is a lost turn
        # rather than an old window.
        full = [turn(seq) for seq in range(73, 201)]
        missing = snapshot(full[1:], started=200)
        self.fixture(answer(short), answer(missing))
        for _ in range(2):
            completed = self.run_capture()
            self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
            self.assertEqual(self.report(completed)["failure"], "recent")
        self.assertEqual(
            sqlite3.connect(str(self.output)).execute(
                "SELECT COUNT(*) FROM snapshots").fetchone()[0], 0)

    def test_a_full_window_of_128_turns_is_stored(self):
        full = [turn(seq) for seq in range(73, 201)]
        self.fixture(answer(snapshot(full, started=200)))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        body = self.report(self.show())
        self.assertEqual(len(body["recent"]), 128)
        self.assertEqual((body["recent"][0]["seq"], body["recent"][-1]["seq"]), (73, 200))
        self.assertEqual(body["overwritten"], 72)

    def test_an_active_sample_larger_than_the_active_turns_is_refused(self):
        flight = {"started_at": "2026-12-02T13:41:09Z", "elapsed_ms": 250,
                  "protocol": "chat", "stream": False, "stage": "summary_model"}
        self.fixture(answer(snapshot([turn(1), turn(2)], started=2, in_flight=[flight])))
        completed = self.run_capture()
        self.assertEqual(completed.returncode, 4, completed.stdout + completed.stderr)
        self.assertEqual(self.report(completed)["failure"], "in_flight")

    def test_a_partial_or_empty_active_sample_is_accepted(self):
        # The producer stops sampling at 128, so a smaller sample is honest
        # while the run still has unfinished turns.
        flight = {"started_at": "2026-12-02T13:41:09Z", "elapsed_ms": 250,
                  "protocol": "chat", "stream": False, "stage": "main_model"}
        self.fixture(answer(snapshot([turn(1), turn(2)], started=5, in_flight=[flight])),
                     answer(snapshot([turn(1), turn(2)], started=6, in_flight=[])))
        partial = self.run_capture()
        self.assertEqual(partial.returncode, 0, partial.stdout + partial.stderr)
        body = self.report(self.show())
        self.assertEqual((body["active"], len(body["in_flight"])), (3, 1))
        empty = self.run_capture()
        self.assertEqual(empty.returncode, 0, empty.stdout + empty.stderr)
        body = self.report(self.show())
        self.assertEqual((body["active"], body["in_flight"]), (4, []))

    def test_a_recovery_from_a_503_in_one_generation_is_only_recovered(self):
        self.fixture(answer(snapshot([turn(1)], started=1)),
                     answer(b"telemetry unavailable", status=503),
                     answer(snapshot([turn(1)], started=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        self.assertEqual(self.run_capture().returncode, 3)
        recovered = self.run_capture()
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        self.assertEqual(self.report(recovered)["notes"], ["recovered"])

    def test_a_recovery_from_a_503_in_a_new_generation_is_recovered_and_restarted(self):
        self.fixture(answer(snapshot([turn(1)], generation=PREVIOUS_GENERATION, started=1)),
                     answer(b"telemetry unavailable", status=503),
                     answer(snapshot([turn(1)], generation=GENERATION, started=1)))
        self.assertEqual(self.run_capture().returncode, 0)
        self.assertEqual(self.run_capture().returncode, 3)
        recovered = self.run_capture()
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        self.assertEqual(self.report(recovered)["notes"], ["recovered", "restarted"])

    def test_help_names_both_scopes(self):
        completed = subprocess.run([sys.executable, "-B", str(SCRIPT), "--help"],
                                   capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        for fragment in ("--telemetry", "/telemetry", "/diagnostics",
                         "retained snapshots 240", "--generation <hex>", "exits 3",
                         "release semver; an empty or any other text"):
            self.assertIn(fragment, completed.stdout)
        self.assertNotIn("empty before it is injected", completed.stdout)


if __name__ == "__main__":
    unittest.main()
