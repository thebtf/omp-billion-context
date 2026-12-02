#!/usr/bin/env python3
"""Collect bounded, anonymised session-incident receipts from one CPA management endpoint.

One explicit ``GET`` per poll against the plugin's read-only diagnostics resource.
Nothing else is requested: no overview, no sessions, no model call. The key is
read from the environment, never from the command line, and the archive holds
only the allowlisted receipt fields.

Limits (all fixed in this file, see ``--help``):
  * response body      262144 bytes
  * request deadline   1-120 seconds, default 10
  * poll interval      5-3600 seconds, default 60
  * retained receipts  5000 rows, default and maximum of the archive
  * retained polls     2000 rows
"""

import argparse
import http.client
import json
import multiprocessing
import os
import re
import socket
import sqlite3
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import namedtuple
from datetime import datetime, timezone
from pathlib import Path


PLUGIN_ID = "omp-billion-context"
ENDPOINT = "/v0/management/plugins/" + PLUGIN_ID + "/webui-data?target=%2Fdiagnostics"
TELEMETRY_ENDPOINT = "/v0/management/plugins/" + PLUGIN_ID + "/webui-data?target=%2Ftelemetry"
KEY_ENV = "BILI_MANAGEMENT_KEY"
KEY_HEADER = "X-Management-Key"
USER_AGENT = PLUGIN_ID + "-incidents/1"

SNAPSHOT_SCHEMA = 1
STORE_VERSION = 1
# application_id and the store table both mark a file as this tool's archive.
# A file without them is never adopted, however empty it looks.
ARCHIVE_APP_ID = 0x42494C49
ARCHIVE_MARKER = "capture_incidents"
# The telemetry archive is a different file with its own pair of markers, so
# neither mode can ever adopt the other's store.
TELEMETRY_APP_ID = 0x42494C54
TELEMETRY_MARKER = "capture_telemetry"
TELEMETRY_STORE_VERSION = 1
MAX_RECENT_TURNS = 128
MAX_IN_FLIGHT = 128

MAX_BODY = 256 * 1024
MAX_SNAPSHOT_EVENTS = 128
DEFAULT_INTERVAL = 60.0
MIN_INTERVAL = 5.0
MAX_INTERVAL = 3600.0
DEFAULT_TIMEOUT = 10.0
MIN_TIMEOUT = 1.0
MAX_TIMEOUT = 120.0
DEFAULT_MAX_EVENTS = 5000
DEFAULT_MAX_POLLS = 2000
DEFAULT_MAX_SNAPSHOTS = 240
MAX_SNAPSHOTS = 2000
DEFAULT_SHOW = 50
BUSY_TIMEOUT_MS = 15000

GENERATION = re.compile(r"[0-9a-f]{32}\Z")
TRACE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")
UTC_STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-]00:00)\Z")
PATH_PREFIX = re.compile(r"/[A-Za-z0-9._~/-]*\Z")
LOOPBACK_V4 = re.compile(r"127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\Z")

PROTOCOLS = frozenset({"chat", "messages", "responses", "unknown"})
OPERATIONS = frozenset({
    "mkdir_sessions", "open_lease", "wait_lease", "create_probe",
    "write_probe", "close_probe", "remove_probe", "unknown",
})
REASONS = frozenset({"full", "quota", "denied", "readonly", "busy", "io", "unknown"})
OUTCOMES = frozenset({"refused", "pending", "dispatching", "relayed", "relay_failed", "unknown"})
PLATFORMS = frozenset({"linux", "darwin", "windows"})

EXIT_OK = 0
EXIT_INTERNAL = 1
EXIT_USAGE = 2
EXIT_UNREACHABLE = 3
EXIT_MALFORMED = 4
EXIT_ARCHIVE = 5
EXIT_UNAUTHORIZED = 6
EXIT_INTERRUPTED = 130

SCHEMA = """
CREATE TABLE IF NOT EXISTS store (
    marker TEXT PRIMARY KEY,
    store_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS generations (
    generation TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    last_seq INTEGER NOT NULL,
    last_overwritten INTEGER NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    generation TEXT NOT NULL,
    seq INTEGER NOT NULL,
    incident_seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    protocol TEXT NOT NULL,
    stream INTEGER NOT NULL,
    operation TEXT NOT NULL,
    reason TEXT NOT NULL,
    outcome TEXT NOT NULL,
    model_callbacks INTEGER NOT NULL,
    elapsed_ms INTEGER,
    trace_id TEXT,
    os_errno INTEGER,
    os TEXT,
    observed_at TEXT NOT NULL,
    UNIQUE (generation, seq),
    CHECK ((os_errno IS NULL) = (os IS NULL))
);
CREATE INDEX IF NOT EXISTS events_incident ON events (generation, incident_seq);
CREATE TABLE IF NOT EXISTS polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observed_at TEXT NOT NULL,
    status TEXT NOT NULL,
    failure TEXT,
    http_status INTEGER,
    generation TEXT,
    started_at TEXT,
    oldest_seq INTEGER,
    newest_seq INTEGER,
    overwritten INTEGER,
    received INTEGER NOT NULL,
    stored INTEGER NOT NULL,
    trace_rejected INTEGER NOT NULL,
    notes TEXT NOT NULL
);
"""

Snapshot = namedtuple(
    "Snapshot",
    "generation started_at oldest_seq newest_seq overwritten events trace_rejected",
)
Receipt = namedtuple(
    "Receipt",
    "seq incident_seq at protocol stream operation reason outcome model_callbacks elapsed_ms"
    " trace_id os_errno os",
)


class UsageRefused(Exception):
    """The operator's arguments or environment cannot produce a safe request."""


class ArchiveRefused(Exception):
    """The output path is not a file this tool may write."""


class Malformed(Exception):
    """The endpoint answered, but not with a schema-1 snapshot."""

    def __init__(self, token):
        super().__init__(token)
        self.token = token


class _RedirectRefused(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # urllib copies request headers onto a redirect, which would carry the
    # management key to whatever host the endpoint names.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise _RedirectRefused("HTTP " + str(code))


def _opener():
    context = ssl.create_default_context()
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=context),
        _NoRedirect,
    )


OPENER = _opener()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _is_loopback(host):
    if host == "::1":
        return True
    match = LOOPBACK_V4.match(host)
    return bool(match) and all(int(part) <= 255 for part in match.groups())


def endpoint_url(raw, endpoint=ENDPOINT):
    try:
        candidate = urllib.parse.urlsplit(raw)
    except ValueError:
        raise UsageRefused("--base-url is not a valid URL") from None
    if candidate.scheme not in ("http", "https"):
        raise UsageRefused("--base-url must start with https:// or http://")
    if candidate.username is not None or candidate.password is not None:
        raise UsageRefused("--base-url must not carry credentials")
    if candidate.query or candidate.fragment:
        raise UsageRefused("--base-url must not carry a query or a fragment")
    host = candidate.hostname
    if not host:
        raise UsageRefused("--base-url must name a host")
    try:
        candidate.port
    except ValueError:
        raise UsageRefused("--base-url has an invalid port")
    if candidate.scheme == "http" and not _is_loopback(host):
        raise UsageRefused("http:// is accepted only for a literal loopback host such as 127.0.0.1")
    prefix = candidate.path
    if prefix in ("", "/"):
        prefix = ""
    elif not PATH_PREFIX.match(prefix) or ".." in prefix.split("/"):
        raise UsageRefused("--base-url may carry only a plain path prefix")
    else:
        prefix = prefix.rstrip("/")
    return candidate.scheme + "://" + candidate.netloc + prefix + endpoint


def management_key():
    key = os.environ.get(KEY_ENV)
    if key is None or not key.strip():
        raise UsageRefused(KEY_ENV + " must hold the CPA management key")
    if key != key.strip() or "\r" in key or "\n" in key:
        raise UsageRefused(KEY_ENV + " must be one trimmed value without line breaks")
    return key


def _count(value, token, low=0, high=(1 << 63) - 1):
    if type(value) is not int or value < low or (high is not None and value > high):
        raise Malformed(token)
    return value


def _stamp(value, token):
    if not isinstance(value, str) or not UTC_STAMP.match(value):
        raise Malformed(token)
    return value


def _choice(value, allowed, token):
    if not isinstance(value, str) or value not in allowed:
        raise Malformed(token)
    return value


def _errno_pair(raw):
    """Read the optional (os_errno, os) pair; both or neither."""
    number = raw.get("os_errno")
    family = raw.get("os")
    if number is None and family is None:
        return None, None
    if number is None or family is None:
        raise Malformed("os_errno")
    return _count(number, "os_errno", 1, 4294967295), _choice(family, PLATFORMS, "os")


def validate(payload):
    if not isinstance(payload, dict):
        raise Malformed("object")
    if type(payload.get("schema")) is not int or payload["schema"] != SNAPSHOT_SCHEMA:
        raise Malformed("schema")
    generation = payload.get("generation")
    if not isinstance(generation, str) or not GENERATION.match(generation):
        raise Malformed("generation")
    started_at = _stamp(payload.get("started_at"), "started_at")
    oldest_seq = _count(payload.get("oldest_seq"), "oldest_seq")
    newest_seq = _count(payload.get("newest_seq"), "newest_seq")
    overwritten = _count(payload.get("overwritten"), "overwritten")
    if newest_seq and oldest_seq < 1:
        raise Malformed("oldest_seq")
    if oldest_seq > newest_seq:
        raise Malformed("window")
    raw_events = payload.get("events")
    if not isinstance(raw_events, list) or len(raw_events) > MAX_SNAPSHOT_EVENTS:
        raise Malformed("events")
    receipts = []
    trace_rejected = 0
    if not raw_events:
        if oldest_seq or newest_seq or overwritten:
            raise Malformed("window")
    elif oldest_seq < 1 or len(raw_events) != newest_seq - oldest_seq + 1 or overwritten != oldest_seq - 1:
        raise Malformed("window")
    previous = oldest_seq - 1
    for raw in raw_events:
        if not isinstance(raw, dict):
            raise Malformed("event")
        seq = _count(raw.get("seq"), "seq", 1)
        if seq != previous + 1:
            raise Malformed("order")
        if newest_seq and (seq < oldest_seq or seq > newest_seq):
            raise Malformed("seq")
        previous = seq
        incident_seq = _count(raw.get("incident_seq"), "incident_seq", 1, seq)
        stream = raw.get("stream")
        if type(stream) is not bool:
            raise Malformed("stream")
        elapsed = raw.get("elapsed_ms")
        if elapsed is not None:
            elapsed = _count(elapsed, "elapsed_ms")
        trace_id = None
        supplied = raw.get("trace_id")
        if supplied is not None:
            if isinstance(supplied, str) and TRACE_ID.match(supplied):
                trace_id = supplied
            else:
                trace_rejected += 1
        os_errno, os_family = _errno_pair(raw)
        receipts.append(Receipt(
            seq=seq,
            incident_seq=incident_seq,
            at=_stamp(raw.get("at"), "at"),
            protocol=_choice(raw.get("protocol"), PROTOCOLS, "protocol"),
            stream=stream,
            operation=_choice(raw.get("operation"), OPERATIONS, "operation"),
            reason=_choice(raw.get("reason"), REASONS, "reason"),
            outcome=_choice(raw.get("outcome"), OUTCOMES, "outcome"),
            model_callbacks=_count(raw.get("model_callbacks"), "model_callbacks", 0, 1),
            elapsed_ms=elapsed,
            trace_id=trace_id,
            os_errno=os_errno,
            os=os_family,
        ))
    return Snapshot(
        generation=generation,
        started_at=started_at,
        oldest_seq=oldest_seq,
        newest_seq=newest_seq,
        overwritten=overwritten,
        events=tuple(receipts),
        trace_rejected=trace_rejected,
    )


def transport_reason(reason):
    if isinstance(reason, ssl.SSLCertVerificationError):
        return "tls_verify"
    if isinstance(reason, ssl.SSLError):
        return "tls"
    if isinstance(reason, (socket.gaierror, socket.herror)):
        return "dns"
    if isinstance(reason, TimeoutError):
        return "timeout"
    if isinstance(reason, ConnectionRefusedError):
        return "refused"
    if isinstance(reason, (ConnectionResetError, ConnectionAbortedError)):
        return "reset"
    return "network"


def _failure(status, failure, http_status):
    return {
        "status": status,
        "failure": failure,
        "http_status": http_status,
    }


def _poll_worker(sink, url, key, timeout, validator):
    with sink:
        sink.send(_network_snapshot(url, key, timeout, validator))


def fetch_snapshot(url, key, timeout, validator=validate):
    # Socket timeouts are idle limits. DNS and a trickle of HTTP headers can
    # outlive them, so an isolated network reader owns the whole poll.
    deadline = time.monotonic() + timeout
    ctx = multiprocessing.get_context("spawn")
    source, sink = ctx.Pipe(duplex=False)
    process = ctx.Process(target=_poll_worker, args=(sink, url, key, timeout, validator), daemon=True)
    with source, sink:
        process.start()
        try:
            sink.close()
            if not source.poll(max(0, deadline - time.monotonic())):
                return None, _failure("unreachable", "timeout", None)
            try:
                return source.recv()
            except EOFError:
                return None, _failure("unreachable", "network", None)
        finally:
            if process.is_alive():
                process.kill()
            process.join()
            process.close()


def _network_snapshot(url, key, timeout, validator=validate):
    deadline = time.monotonic() + timeout
    request = urllib.request.Request(url, method="GET")
    request.add_header(KEY_HEADER, key)
    request.add_header("Accept", "application/json")
    request.add_header("User-Agent", USER_AGENT)
    status = None
    try:
        with OPENER.open(request, timeout=timeout) as response:
            status = response.status
            if status != 200:
                return None, _failure("unreachable", "http", status)
            declared = response.headers.get("Content-Length")
            if declared is not None:
                try:
                    declared_length = int(declared)
                except ValueError:
                    return None, _failure("malformed", "content-length", status)
                if declared_length > MAX_BODY:
                    return None, _failure("malformed", "oversized", status)
            body = bytearray()
            # read1 is one socket read: a slowly trickled body cannot hold the
            # poll past its deadline the way a size-based read would.
            reader = getattr(response, "read1", None) or response.read
            while len(body) <= MAX_BODY:
                if time.monotonic() > deadline:
                    return None, _failure("unreachable", "timeout", status)
                chunk = reader(min(16 * 1024, MAX_BODY + 1 - len(body)))
                if not chunk:
                    break
                body += chunk
            if declared is not None and len(body) < declared_length:
                return None, _failure("unreachable", "incomplete", status)
    except http.client.IncompleteRead:
        return None, _failure("unreachable", "incomplete", status)
    except http.client.HTTPException:
        return None, _failure("unreachable", "protocol", status)
    except _RedirectRefused:
        return None, _failure("unreachable", "redirect", None)
    except urllib.error.HTTPError as error:
        code = error.code
        error.close()
        status = "unauthorized" if code in (401, 403) else "unreachable"
        return None, _failure(status, "http", code)
    except urllib.error.URLError as error:
        return None, _failure("unreachable", transport_reason(error.reason), None)
    except TimeoutError:
        return None, _failure("unreachable", "timeout", None)
    except OSError as error:
        return None, _failure("unreachable", transport_reason(error), None)
    if len(body) > MAX_BODY:
        return None, _failure("malformed", "oversized", status)
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        return None, _failure("malformed", "json", status)
    try:
        return validator(payload), None
    except Malformed as error:
        return None, _failure("malformed", error.token, status)


ARCHIVE_TABLES = ("store", "generations", "events", "polls")


def _owned(connection, app_id=ARCHIVE_APP_ID, marker=ARCHIVE_MARKER, version=STORE_VERSION):
    """True only for a file this tool created: both markers must be present."""
    if connection.execute("PRAGMA application_id").fetchone()[0] != app_id:
        return False
    row = connection.execute(
        "SELECT store_version FROM store WHERE marker = ?", (marker,)
    ).fetchone()
    return row is not None and row[0] == version


def _connect(path, mutable):
    try:
        if mutable:
            connection = sqlite3.connect(str(path), timeout=BUSY_TIMEOUT_MS / 1000,
                                         isolation_level=None)
        else:
            connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True,
                                         timeout=BUSY_TIMEOUT_MS / 1000, isolation_level=None)
    except sqlite3.Error:
        raise ArchiveRefused("--output is not a readable archive")
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout = " + str(BUSY_TIMEOUT_MS))
    return connection


def _adopt(path, app_id=ARCHIVE_APP_ID, marker=ARCHIVE_MARKER, version=STORE_VERSION,
           tables=ARCHIVE_TABLES):
    connection = _connect(path, mutable=True)
    try:
        if not _owned(connection, app_id, marker, version):
            raise ArchiveRefused("--output is an existing file this tool did not create")
        existing = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        if not set(tables) <= existing:
            raise ArchiveRefused("--output belongs to an older archive layout")
    except BaseException:
        connection.close()
        raise
    return connection


def open_archive(path, app_id=ARCHIVE_APP_ID, marker=ARCHIVE_MARKER,
                 version=STORE_VERSION, tables=ARCHIVE_TABLES, schema=SCHEMA):
    """Open the archive for writing, creating it only when nothing is there.

    A new archive is fully initialised in a temporary file next to the target
    and published with an atomic hard link, so no concurrent collector can ever
    see or adopt a half-built file. An existing file is adopted only when it
    carries both ownership markers. Anything else - an unrelated SQLite
    database, an empty file, an older layout - is refused untouched.
    """
    if not path.parent.is_dir():
        path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        if not path.is_file():
            raise ArchiveRefused("--output must be a regular file")
        return _adopt(path, app_id, marker, version, tables)
    staging = path.with_name(".%s.%d.tmp" % (path.name, os.getpid()))
    try:
        descriptor = os.open(staging, os.O_RDWR | os.O_CREAT | os.O_EXCL
                             | getattr(os, "O_BINARY", 0), 0o600)
    except OSError:
        raise ArchiveRefused("--output cannot be created")
    os.close(descriptor)
    try:
        connection = _connect(staging, mutable=True)
        try:
            connection.execute("PRAGMA application_id = " + str(app_id))
            connection.executescript(schema)
            connection.execute("INSERT INTO store (marker, store_version) VALUES (?, ?)",
                               (marker, version))
            connection.execute("PRAGMA user_version = " + str(version))
        finally:
            connection.close()
        try:
            os.link(staging, path)
        except FileExistsError:
            return _adopt(path, app_id, marker, version, tables)
        except OSError:
            raise ArchiveRefused("--output cannot be created")
    finally:
        try:
            os.unlink(staging)
        except OSError:
            pass
    return _adopt(path, app_id, marker, version, tables)


def open_archive_read_only(path, app_id=ARCHIVE_APP_ID, marker=ARCHIVE_MARKER,
                           version=STORE_VERSION):
    if not path.exists() or not path.is_file():
        raise ArchiveRefused("--output does not hold a capture archive yet")
    connection = _connect(path, mutable=False)
    try:
        if not _owned(connection, app_id, marker, version):
            raise ArchiveRefused("--output is an existing file this tool did not create")
    except BaseException:
        connection.close()
        raise
    return connection


def _prune(connection, table, limit):
    connection.execute(
        "DELETE FROM " + table + " WHERE id NOT IN (SELECT id FROM " + table + " ORDER BY id DESC LIMIT ?)",
        (limit,),
    )


def _prune_cursors(connection):
    """Drop cursors for generations that left neither a receipt nor a poll.

    The cursor only prevents replays while its generation is still inside the
    retention window; keeping one with nothing behind it would grow the archive
    without bound.
    """
    connection.execute(
        "DELETE FROM generations WHERE generation NOT IN (SELECT generation FROM events)"
        " AND generation NOT IN (SELECT generation FROM polls WHERE generation IS NOT NULL)"
    )


def _archive_counts(connection):
    return {
        "events": connection.execute("SELECT COUNT(*) FROM events").fetchone()[0],
        "polls": connection.execute("SELECT COUNT(*) FROM polls").fetchone()[0],
    }


def _insert_event(connection, generation, receipt, observed):
    cursor = connection.execute(
        "INSERT OR IGNORE INTO events (generation, seq, incident_seq, at, protocol, stream, operation,"
        " reason, outcome, model_callbacks, elapsed_ms, trace_id, os_errno, os, observed_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            generation, receipt.seq, receipt.incident_seq, receipt.at, receipt.protocol,
            1 if receipt.stream else 0, receipt.operation, receipt.reason, receipt.outcome,
            receipt.model_callbacks, receipt.elapsed_ms, receipt.trace_id,
            receipt.os_errno, receipt.os, observed,
        ),
    )
    return cursor.rowcount


def _insert_poll(connection, observed, status, failure, http_status, snapshot, received, stored, rejected, notes):
    connection.execute(
        "INSERT INTO polls (observed_at, status, failure, http_status, generation, started_at,"
        " oldest_seq, newest_seq, overwritten, received, stored, trace_rejected, notes)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            observed, status, failure, http_status,
            snapshot.generation if snapshot else None,
            snapshot.started_at if snapshot else None,
            snapshot.oldest_seq if snapshot else None,
            snapshot.newest_seq if snapshot else None,
            snapshot.overwritten if snapshot else None,
            received, stored, rejected, " ".join(notes),
        ),
    )


def record_poll(connection, observed, snapshot, failure, max_events, max_polls):
    """Apply one poll inside the caller's write transaction."""
    last_poll = connection.execute("SELECT status FROM polls ORDER BY id DESC LIMIT 1").fetchone()
    if snapshot is None:
        _insert_poll(connection, observed, failure["status"], failure["failure"],
                     failure["http_status"], None, 0, 0, 0, [])
        # Retention is a property of the archive, not of a successful fetch:
        # a long outage must still apply a lowered --max-events.
        _prune(connection, "events", max_events)
        _prune(connection, "polls", max_polls)
        _prune_cursors(connection)
        counts = _archive_counts(connection)
        report = dict(failure)
        report.update(at=observed, notes=[], archive=counts)
        return report
    cursor = connection.execute(
        "SELECT * FROM generations WHERE generation = ?", (snapshot.generation,)
    ).fetchone()
    notes = []
    if last_poll is not None and last_poll["status"] != "ok":
        notes.append("recovered")
    if cursor is None:
        known = connection.execute("SELECT COUNT(*) FROM generations").fetchone()[0]
        notes.append("restarted" if known else "first")
        if snapshot.overwritten > 0 or snapshot.oldest_seq > 1:
            notes.append("overwritten")
    elif snapshot.oldest_seq > cursor["last_seq"] + 1:
        # The endpoint dropped receipts between the last confirmed seq and
        # this window; the archive records the hole instead of closing it.
        notes.append("gap")
    if cursor is not None and snapshot.overwritten > cursor["last_overwritten"]:
        notes.append("overwritten")
    if not snapshot.events and snapshot.newest_seq == 0:
        notes.append("empty")
    # The confirmed cursor decides identity, not the current rows: a
    # receipt pruned from this archive or evicted from the endpoint window
    # must not be stored again when it reappears.
    confirmed = cursor["last_seq"] if cursor is not None else 0
    fresh = [receipt for receipt in snapshot.events if receipt.seq > confirmed]
    inserted = sum(_insert_event(connection, snapshot.generation, receipt, observed)
                   for receipt in fresh)
    duplicates = len(snapshot.events) - inserted
    last_seq = max(cursor["last_seq"] if cursor is not None else 0, snapshot.newest_seq)
    last_overwritten = max(cursor["last_overwritten"] if cursor is not None else 0,
                           snapshot.overwritten)
    connection.execute(
        "INSERT INTO generations (generation, started_at, last_seq, last_overwritten,"
        " first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (generation) DO UPDATE SET started_at = excluded.started_at,"
        " last_seq = excluded.last_seq, last_overwritten = excluded.last_overwritten,"
        " last_seen_at = excluded.last_seen_at",
        (snapshot.generation, snapshot.started_at, last_seq, last_overwritten, observed, observed),
    )
    _prune(connection, "events", max_events)
    # A transition whose start was pruned just now leaves only the tail, and
    # the report must say so; the check therefore runs on surviving rows.
    for receipt in fresh:
        if receipt.incident_seq == receipt.seq:
            continue
        head = connection.execute(
            "SELECT 1 FROM events WHERE generation = ? AND seq = ?",
            (snapshot.generation, receipt.incident_seq),
        ).fetchone()
        if head is None:
            if "tail_without_start" not in notes:
                notes.append("tail_without_start")
            break
    _insert_poll(connection, observed, "ok", None, 200, snapshot,
                 len(snapshot.events), inserted, snapshot.trace_rejected, notes)
    _prune(connection, "polls", max_polls)
    _prune_cursors(connection)
    counts = _archive_counts(connection)
    return {
        "at": observed,
        "status": "ok",
        "generation": snapshot.generation,
        "started_at": snapshot.started_at,
        "oldest_seq": snapshot.oldest_seq,
        "newest_seq": snapshot.newest_seq,
        "overwritten": snapshot.overwritten,
        "received": len(snapshot.events),
        "stored": inserted,
        "duplicates": duplicates,
        "trace_rejected": snapshot.trace_rejected,
        "notes": notes,
        "archive": counts,
    }


PERMANENT = {"unauthorized": EXIT_UNAUTHORIZED, "malformed": EXIT_MALFORMED}


def _exit_code(report):
    status = report["status"]
    if status == "ok":
        return EXIT_OK
    return PERMANENT.get(status, EXIT_UNREACHABLE)


def _stop_code(report):
    """A permanent answer ends an unattended run; a transient one does not."""
    return PERMANENT.get(report["status"], EXIT_OK)


def _emit(report):
    print(json.dumps(report, sort_keys=True, ensure_ascii=True), flush=True)


def capture(arguments):
    url = endpoint_url(arguments.base_url)
    key = management_key()
    try:
        connection = open_archive(Path(arguments.output))
    except ArchiveRefused as error:
        print("capture_incidents: " + str(error), file=sys.stderr)
        return EXIT_ARCHIVE
    try:
        while True:
            # The window is fetched and committed under one archive lock, so a
            # collector behind this one cannot advance the cursor past receipts
            # this fetch has already seen. The lock is bounded by the request
            # deadline and is not held by any browser or model path.
            connection.execute("BEGIN IMMEDIATE")
            try:
                observed = utc_now()
                snapshot, failure = fetch_snapshot(url, key, arguments.timeout)
                report = record_poll(connection, observed, snapshot, failure,
                                     arguments.max_events, arguments.max_polls)
                connection.execute("COMMIT")
            except BaseException:
                connection.execute("ROLLBACK")
                raise
            _emit(report)
            if arguments.once:
                return _exit_code(report)
            stop = _stop_code(report)
            if stop != EXIT_OK:
                return stop
            time.sleep(arguments.interval)
    finally:
        connection.close()


def _row_notes(row):
    return row["notes"].split() if row["notes"] else []


def _event_payload(row):
    payload = {
        "generation": row["generation"],
        "seq": row["seq"],
        "incident_seq": row["incident_seq"],
        "at": row["at"],
        "protocol": row["protocol"],
        "stream": bool(row["stream"]),
        "operation": row["operation"],
        "reason": row["reason"],
        "outcome": row["outcome"],
        "model_callbacks": row["model_callbacks"],
        "observed_at": row["observed_at"],
    }
    if row["elapsed_ms"] is not None:
        payload["elapsed_ms"] = row["elapsed_ms"]
    if row["trace_id"] is not None:
        payload["trace_id"] = row["trace_id"]
    if row["os_errno"] is not None:
        payload["os_errno"] = row["os_errno"]
        payload["os"] = row["os"]
    return payload


def read_archive(connection, generation, limit):
    """Build one report from a single read snapshot."""
    connection.execute("BEGIN")
    try:
        report = _read_report(connection, generation, limit)
        connection.execute("COMMIT")
    except BaseException:
        connection.execute("ROLLBACK")
        raise
    return report


def _read_report(connection, generation, limit):
    if generation:
        rows = connection.execute(
            "SELECT * FROM events WHERE generation = ? ORDER BY seq LIMIT ?", (generation, limit)
        ).fetchall()
    else:
        rows = list(reversed(connection.execute(
            "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()))
    generations = []
    for row in connection.execute(
        "SELECT g.generation, g.started_at, g.last_seq, g.last_overwritten,"
        " g.first_seen_at, g.last_seen_at,"
        " (SELECT COUNT(*) FROM events e WHERE e.generation = g.generation) AS events,"
        " (SELECT COUNT(DISTINCT e.incident_seq) FROM events e"
        "  WHERE e.generation = g.generation) AS incidents,"
        " (SELECT MIN(e.seq) FROM events e WHERE e.generation = g.generation) AS first_seq"
        " FROM generations g ORDER BY g.last_seen_at DESC, g.generation"
    ):
        generations.append({
            "generation": row["generation"],
            "started_at": row["started_at"],
            "events": row["events"],
            "incidents": row["incidents"],
            "first_seq": row["first_seq"],
            "last_seq": row["last_seq"],
            "overwritten": row["last_overwritten"],
            "newest_seq": row["last_seq"],
            "first_seen_at": row["first_seen_at"],
            "last_seen_at": row["last_seen_at"],
        })
    last = connection.execute("SELECT * FROM polls ORDER BY id DESC LIMIT 1").fetchone()
    return {
        "archive": _archive_counts(connection),
        "generations": generations,
        "last_poll": None if last is None else {
            "observed_at": last["observed_at"],
            "status": last["status"],
            "failure": last["failure"],
            "http_status": last["http_status"],
            "generation": last["generation"],
            "newest_seq": last["newest_seq"],
            "overwritten": last["overwritten"],
            "notes": _row_notes(last),
        },
        "events": [_event_payload(row) for row in rows],
    }


TELEMETRY_SCHEMA = """
CREATE TABLE IF NOT EXISTS store (
    marker TEXT PRIMARY KEY,
    store_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    generation TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    started_at TEXT NOT NULL,
    version TEXT NOT NULL,
    started INTEGER NOT NULL,
    finished INTEGER NOT NULL,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshots_generation ON snapshots (generation, id);
CREATE TABLE IF NOT EXISTS polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observed_at TEXT NOT NULL,
    status TEXT NOT NULL,
    failure TEXT,
    http_status INTEGER,
    generation TEXT,
    finished INTEGER,
    stored INTEGER NOT NULL,
    notes TEXT NOT NULL
);
"""

TELEMETRY_TABLES = ("store", "snapshots", "polls")
TELEMETRY_STAGES = frozenset({
    "queue", "worker", "working", "stream_read", "summary_model", "main_model",
})
TELEMETRY_OUTCOMES = frozenset({
    "ok", "timeout", "canceled", "busy", "unsupported", "provider_error",
    "compression_error", "storage_error", "other_error",
})
TELEMETRY_DECISIONS = frozenset({
    "unobserved", "not_recommended", "private_tools", "protected", "passthrough",
    "replay_changed", "advisory", "required", "inline", "storage_degraded",
    "storage_refused", "managed",
})
# Every value route_reason.go can emit, plus the eligible marker.
ROUTE_REASONS = frozenset({
    "compressible", "multiple_choices", "other_endpoint", "unsupported_format",
    "alternate_mode", "missing_caller_scope", "nested_callback", "websocket",
    "invalid_payload", "empty_conversation", "previous_response_id",
    "server_conversation", "background", "compaction_input", "context_management",
    "unsupported_history", "item_reference", "encrypted_reasoning",
    "reasoning_context", "active_reasoning_turn", "protected_requires_session_id",
    "missing_session_id", "ambiguous_session_id", "unusable_session_id",
})
FOLD_KEY = re.compile(r"(?:advisory|required|inline)_(?:empty|saved|rejected|uncertain)\Z")
# All native packages embed the version from the release file.
# Anything else could carry a path, a model name or a session identifier into
# the archive, so the snapshot is refused rather than stored.
VERSION_TEXT = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\Z")

TELEMETRY_TURN_REQUIRED = frozenset({
    "seq", "started_at", "elapsed_ms", "worker_ms", "model_ms", "protocol", "stream",
    "outcome", "decision", "main_calls", "summary_calls", "folds", "cache",
    "main_cache", "summary_cache", "reads",
})
TELEMETRY_TURN_OPTIONAL = frozenset({"error_status", "trace_id", "incident_seq"})
TELEMETRY_FLIGHT_REQUIRED = frozenset({"started_at", "elapsed_ms", "protocol", "stream", "stage"})
TELEMETRY_FLIGHT_OPTIONAL = frozenset({"trace_id"})
HANDOFF_FIELDS = ("requested", "available", "empty", "failed")


def _exact_fields(raw, required, optional, token):
    if not isinstance(raw, dict) or not required <= set(raw) or set(raw) - required - optional:
        raise Malformed(token)


def _cache(raw, token):
    _exact_fields(raw, frozenset({"measured_calls", "hit_tokens", "miss_tokens"}),
                  frozenset(), token)
    return {
        "measured_calls": _count(raw["measured_calls"], token, 0, (1 << 31) - 1),
        "hit_tokens": _count(raw["hit_tokens"], token),
        "miss_tokens": _count(raw["miss_tokens"], token),
    }


def _folds(raw):
    if not isinstance(raw, dict) or len(raw) > 64:
        raise Malformed("folds")
    folds = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not FOLD_KEY.match(key):
            raise Malformed("folds")
        folds[key] = _count(value, "folds", 0, (1 << 31) - 1)
    return folds


def _telemetry_turn(raw, expected_seq):
    _exact_fields(raw, TELEMETRY_TURN_REQUIRED, TELEMETRY_TURN_OPTIONAL, "recent")
    if _count(raw["seq"], "seq", 1) != expected_seq:
        raise Malformed("seq")
    if type(raw["stream"]) is not bool:
        raise Malformed("stream")
    turn = {
        "seq": expected_seq,
        "started_at": _stamp(raw["started_at"], "started_at"),
        "elapsed_ms": _count(raw["elapsed_ms"], "elapsed_ms"),
        "worker_ms": _count(raw["worker_ms"], "worker_ms"),
        "model_ms": _count(raw["model_ms"], "model_ms"),
        "protocol": _choice(raw["protocol"], PROTOCOLS, "protocol"),
        "stream": raw["stream"],
        "outcome": _choice(raw["outcome"], TELEMETRY_OUTCOMES, "outcome"),
        "decision": _choice(raw["decision"], TELEMETRY_DECISIONS, "decision"),
        "main_calls": _count(raw["main_calls"], "main_calls", 0, (1 << 31) - 1),
        "summary_calls": _count(raw["summary_calls"], "summary_calls", 0, (1 << 31) - 1),
        "folds": _folds(raw["folds"]),
        "cache": _cache(raw["cache"], "cache"),
        "main_cache": _cache(raw["main_cache"], "main_cache"),
        "summary_cache": _cache(raw["summary_cache"], "summary_cache"),
        "reads": _count(raw["reads"], "reads", 0, (1 << 31) - 1),
    }
    if "error_status" in raw:
        turn["error_status"] = _count(raw["error_status"], "error_status", 400, 599)
    if "trace_id" in raw:
        trace = raw["trace_id"]
        if not isinstance(trace, str) or not TRACE_ID.match(trace):
            raise Malformed("trace_id")
        turn["trace_id"] = trace
    if "incident_seq" in raw:
        # incident_seq numbers the separate incident window, not the turn
        # sequence; a later turn may cite an earlier incident and vice versa.
        turn["incident_seq"] = _count(raw["incident_seq"], "incident_seq", 1)
    return turn


def _telemetry_flight(raw):
    _exact_fields(raw, TELEMETRY_FLIGHT_REQUIRED, TELEMETRY_FLIGHT_OPTIONAL, "in_flight")
    if type(raw["stream"]) is not bool:
        raise Malformed("stream")
    flight = {
        "started_at": _stamp(raw["started_at"], "started_at"),
        "elapsed_ms": _count(raw["elapsed_ms"], "elapsed_ms"),
        "protocol": _choice(raw["protocol"], PROTOCOLS, "protocol"),
        "stream": raw["stream"],
        "stage": _choice(raw["stage"], TELEMETRY_STAGES, "stage"),
    }
    if "trace_id" in raw:
        trace = raw["trace_id"]
        if not isinstance(trace, str) or not TRACE_ID.match(trace):
            raise Malformed("trace_id")
        flight["trace_id"] = trace
    return flight


def _counter_map(raw, allowed, token):
    if not isinstance(raw, dict) or set(raw) - allowed:
        raise Malformed(token)
    return {key: _count(value, token) for key, value in raw.items()}


def validate_telemetry(payload):
    """Return the allowlisted schema-1 snapshot, or refuse the answer."""
    _exact_fields(payload, frozenset({
        "schema", "version", "generation", "started_at", "started", "finished",
        "active", "overwritten", "recent", "in_flight", "outcomes", "main_calls",
        "summary_calls", "routes", "handoff",
    }), frozenset(), "object")
    if type(payload["schema"]) is not int or payload["schema"] != SNAPSHOT_SCHEMA:
        raise Malformed("schema")
    version = payload["version"]
    if not isinstance(version, str) or len(version) > 64 or not VERSION_TEXT.match(version):
        raise Malformed("version")
    generation = payload["generation"]
    if not isinstance(generation, str) or not GENERATION.match(generation):
        raise Malformed("generation")
    started = _count(payload["started"], "started")
    finished = _count(payload["finished"], "finished")
    if finished > started or _count(payload["active"], "active") != started - finished:
        raise Malformed("active")
    raw_recent = payload["recent"]
    # The server sends the tail of one contiguous sequence ending at finished
    # and holds exactly min(finished, 128) rows, so a shorter tail would hide
    # a turn that this run is known to have completed.
    if not isinstance(raw_recent, list) or len(raw_recent) != min(finished, MAX_RECENT_TURNS):
        raise Malformed("recent")
    if _count(payload["overwritten"], "overwritten") != finished - len(raw_recent):
        raise Malformed("overwritten")
    first = finished - len(raw_recent) + 1
    recent = [_telemetry_turn(raw, first + index) for index, raw in enumerate(raw_recent)]
    raw_flight = payload["in_flight"]
    # Every sampled turn is one unfinished execution. The sample may be empty
    # or partial while executions are active, because the producer stops
    # sampling at 128, but it can never outnumber the unfinished turns.
    if not isinstance(raw_flight, list) or len(raw_flight) > MAX_IN_FLIGHT \
            or len(raw_flight) > started - finished:
        raise Malformed("in_flight")
    routes = payload["routes"]
    _exact_fields(routes, frozenset({"claimed", "bypassed", "reasons"}), frozenset(), "routes")
    handoff = payload["handoff"]
    _exact_fields(handoff, frozenset(HANDOFF_FIELDS), frozenset(), "handoff")
    outcomes = _counter_map(payload["outcomes"], TELEMETRY_OUTCOMES, "outcomes")
    if sum(outcomes.values()) != finished:
        raise Malformed("outcomes")
    return {
        "schema": SNAPSHOT_SCHEMA,
        "version": version,
        "generation": generation,
        "started_at": _stamp(payload["started_at"], "started_at"),
        "started": started,
        "finished": finished,
        "active": started - finished,
        "overwritten": finished - len(raw_recent),
        "recent": recent,
        "in_flight": [_telemetry_flight(raw) for raw in raw_flight],
        "outcomes": outcomes,
        "main_calls": _count(payload["main_calls"], "main_calls"),
        "summary_calls": _count(payload["summary_calls"], "summary_calls"),
        "routes": {
            "claimed": _count(routes["claimed"], "claimed"),
            "bypassed": _count(routes["bypassed"], "bypassed"),
            "reasons": _counter_map(routes["reasons"], ROUTE_REASONS, "reasons"),
        },
        "handoff": {field: _count(handoff[field], field) for field in HANDOFF_FIELDS},
    }


def record_telemetry_poll(connection, observed, snapshot, failure, max_snapshots, max_polls):
    """Apply one telemetry poll inside the caller's write transaction."""
    last = connection.execute(
        "SELECT status, generation FROM polls ORDER BY id DESC LIMIT 1").fetchone()
    if snapshot is None:
        connection.execute(
            "INSERT INTO polls (observed_at, status, failure, http_status, generation,"
            " finished, stored, notes) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)",
            (observed, failure["status"], failure["failure"], failure["http_status"], ""),
        )
        _prune(connection, "snapshots", max_snapshots)
        _prune(connection, "polls", max_polls)
        report = dict(failure)
        report.update(at=observed, notes=[], archive=_telemetry_counts(connection))
        return report
    notes = []
    if last is None:
        notes.append("first")
    elif last["status"] != "ok":
        # The last poll failed, so it carries no generation: recovery and a
        # restart are separate events here. Two runs of one generation across
        # an outage are a recovery; a different generation is also a restart.
        notes.append("recovered")
        previous = connection.execute(
            "SELECT generation FROM snapshots ORDER BY id DESC LIMIT 1").fetchone()
        if previous is not None and previous["generation"] != snapshot["generation"]:
            notes.append("restarted")
    elif last["generation"] != snapshot["generation"]:
        notes.append("restarted")
    connection.execute(
        "INSERT INTO snapshots (generation, observed_at, started_at, version, started,"
        " finished, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (snapshot["generation"], observed, snapshot["started_at"], snapshot["version"],
         snapshot["started"], snapshot["finished"],
         json.dumps(snapshot, sort_keys=True, ensure_ascii=True)),
    )
    connection.execute(
        "INSERT INTO polls (observed_at, status, failure, http_status, generation,"
        " finished, stored, notes) VALUES (?, 'ok', NULL, 200, ?, ?, 1, ?)",
        (observed, snapshot["generation"], snapshot["finished"], " ".join(notes)),
    )
    _prune(connection, "snapshots", max_snapshots)
    _prune(connection, "polls", max_polls)
    return {
        "at": observed,
        "status": "ok",
        "generation": snapshot["generation"],
        "version": snapshot["version"],
        "started": snapshot["started"],
        "finished": snapshot["finished"],
        "stored": 1,
        "notes": notes,
        "archive": _telemetry_counts(connection),
    }


def _telemetry_counts(connection):
    return {
        "snapshots": connection.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0],
        "polls": connection.execute("SELECT COUNT(*) FROM polls").fetchone()[0],
    }


def capture_telemetry(arguments):
    url = endpoint_url(arguments.base_url, TELEMETRY_ENDPOINT)
    key = management_key()
    try:
        connection = open_archive(Path(arguments.output), TELEMETRY_APP_ID, TELEMETRY_MARKER,
                                  TELEMETRY_STORE_VERSION, TELEMETRY_TABLES, TELEMETRY_SCHEMA)
    except ArchiveRefused as error:
        print("capture_incidents: " + str(error), file=sys.stderr)
        return EXIT_ARCHIVE
    try:
        while True:
            connection.execute("BEGIN IMMEDIATE")
            try:
                observed = utc_now()
                snapshot, failure = fetch_snapshot(url, key, arguments.timeout,
                                                   validate_telemetry)
                report = record_telemetry_poll(connection, observed, snapshot, failure,
                                               arguments.max_snapshots, arguments.max_polls)
                connection.execute("COMMIT")
            except BaseException:
                connection.execute("ROLLBACK")
                raise
            _emit(report)
            if arguments.once:
                return _exit_code(report)
            stop = _stop_code(report)
            if stop != EXIT_OK:
                return stop
            time.sleep(arguments.interval)
    finally:
        connection.close()


def telemetry_show(arguments):
    try:
        connection = open_archive_read_only(Path(arguments.output), TELEMETRY_APP_ID,
                                            TELEMETRY_MARKER, TELEMETRY_STORE_VERSION)
    except ArchiveRefused as error:
        print("capture_incidents: " + str(error), file=sys.stderr)
        return EXIT_ARCHIVE
    try:
        last = connection.execute(
            "SELECT * FROM polls ORDER BY id DESC LIMIT 1").fetchone()
        if last is None:
            _emit({"status": "empty", "failure": "no_poll",
                   "detail": "the archive holds no telemetry poll yet"})
            return EXIT_ARCHIVE
        # A snapshot is only current while the newest poll succeeded. After a
        # 503 the stored sample is history, and --show says so instead of
        # handing an old body to the compare CLI as if it were now.
        if last["status"] != "ok" and arguments.generation is None:
            _emit({
                "status": last["status"],
                "failure": last["failure"],
                "http_status": last["http_status"],
                "observed_at": last["observed_at"],
                "stale": True,
                "detail": "the latest poll did not return a snapshot; no current sample exists",
            })
            return EXIT_UNREACHABLE
        if arguments.generation is not None:
            row = connection.execute(
                "SELECT body, observed_at FROM snapshots WHERE generation = ?"
                " ORDER BY id DESC LIMIT 1", (arguments.generation,)).fetchone()
            if row is None:
                _emit({"status": "missing_generation", "generation": arguments.generation,
                       "detail": "no snapshot for that generation is retained"})
                return EXIT_ARCHIVE
        else:
            row = connection.execute(
                "SELECT body, observed_at FROM snapshots ORDER BY id DESC LIMIT 1").fetchone()
            if row is None:
                _emit({"status": "empty", "failure": "no_snapshot",
                       "detail": "the archive holds no successful snapshot yet"})
                return EXIT_ARCHIVE
        print(row["body"], flush=True)
    finally:
        connection.close()
    return EXIT_OK


def show(arguments):
    try:
        connection = open_archive_read_only(Path(arguments.output))
    except ArchiveRefused as error:
        print("capture_incidents: " + str(error), file=sys.stderr)
        return EXIT_ARCHIVE
    try:
        _emit(read_archive(connection, arguments.generation, arguments.limit))
    finally:
        connection.close()
    return EXIT_OK


def _positive(text):
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("expected a positive integer")
    if not 1 <= value <= (1 << 63) - 1:
        raise argparse.ArgumentTypeError("expected a positive integer within the SQLite limit")
    return value


def _bounded(low, high):
    def parse(text):
        try:
            value = float(text)
        except ValueError:
            raise argparse.ArgumentTypeError("expected a number")
        if not low <= value <= high:
            raise argparse.ArgumentTypeError("expected a value between %g and %g" % (low, high))
        return value
    return parse


def parse_arguments(argv):
    parser = argparse.ArgumentParser(
        prog="capture_incidents.py",
        description=(
            "Read one read-only snapshot of one CPA instance and keep it in a bounded local"
            " SQLite archive. Two scopes: the default collects session-incident receipts from"
            " /diagnostics; --telemetry collects general execution snapshots from /telemetry."
            " The management key is taken from " + KEY_ENV + " and never from the command line."
        ),
        epilog=(
            "scopes\n"
            "  default      /diagnostics -> receipts (seq, incident_seq, operation, reason,\n"
            "               outcome, model_callbacks, optional elapsed_ms/trace_id/os_errno+os)\n"
            "  --telemetry  /telemetry   -> general execution snapshots: version, generation,\n"
            "               started_at, started, finished, active, overwritten, recent turns\n"
            "               (seq, times, protocol, stream, outcome, error_status?, decision,\n"
            "               main/summary calls, folds, cache/main_cache/summary_cache, reads),\n"
            "               in_flight, outcomes, main_calls, summary_calls, routes\n"
            "               {claimed, bypassed, reasons}, handoff. Each scope has its own\n"
            "               archive marker and refuses the other's file. recent holds exactly\n"
            "               min(finished, 128) turns and in_flight at most min(active, 128), so\n"
            "               a shorter tail or a larger sample is refused. version must be a\n"
            "               release semver; an empty or any other text makes the snapshot\n"
            "               malformed. incident_seq numbers the incident\n"
            "               window, not the turn sequence, so it is kept as any count >= 1.\n"
            "\n"
            "limits\n"
            "  response body      %(body)d bytes; a larger answer is refused, not truncated\n"
            "  deadline           %(tmin)g-%(tmax)g seconds per poll (--timeout, default %(td)d)\n"
            "  interval           %(imin)g-%(imax)g seconds between polls (--interval, default %(id)d)\n"
            "  retained receipts  %(events)d rows (--max-events), oldest pruned first\n"
            "  retained polls     %(polls)d rows (--max-polls), oldest pruned first\n"
            "  retained snapshots %(snaps)d rows (--max-snapshots, --telemetry), oldest first\n"
            "  dedup window       while a generation keeps a receipt or a poll in the retained\n"
            "                     rows. Older cursors are dropped, so a receipt pruned from the\n"
            "                     archive or outside the endpoint window can be stored again.\n"
            "                     The confirmed (generation, seq) cursor stores a receipt once\n"
            "                     within the retention window.\n"
            "\n"
            "archive\n"
            "  a single SQLite file created exclusively at --output when nothing is there: it is\n"
            "  built next to the target and published with one atomic link. An existing file is\n"
            "  written only when it carries this scope's two ownership markers (PRAGMA\n"
            "  application_id and the store table); any other file - another SQLite database, an\n"
            "  empty file, the other scope's archive, an older layout - is refused untouched.\n"
            "  --show opens the file read-only and never creates it.\n"
            "\n"
            "network\n"
            "  https:// with certificate and hostname verification, or http:// only for a literal\n"
            "  loopback host. Credentials, a query or a fragment in --base-url are refused.\n"
            "  Redirects are refused before any second request. Proxy environment variables are\n"
            "  ignored. Nothing else is requested and no service is installed.\n"
            "\n"
            "running unattended\n"
            "  without --once a transient failure (unreachable host, TLS, timeout, redirect) is\n"
            "  recorded and retried after --interval. --once polls once and prints one JSON\n"
            "  line on stdout: {at, status, generation?, version?, started?, finished?, stored,\n"
            "  notes, archive{snapshots, polls}} for a success, or {at, status, failure,\n"
            "  http_status, notes, archive} for a failure, and exits with that outcome's code.\n"
            "  A refused management key (6) or a malformed snapshot (4) stops either mode\n"
            "  instead of repeating the same request.\n"
            "\n"
            "exit codes\n"
            "  0 stored   1 internal   2 usage   3 unreachable   4 malformed snapshot\n"
            "  5 archive refused   6 management key rejected\n"
            "\n"
            "inspect\n"
            "  incidents   python scripts/capture_incidents.py --output <file> --show\n"
            "              [--limit 50] [--generation <hex>]\n"
            "  telemetry   python scripts/capture_incidents.py --telemetry --output <file> --show\n"
            "              prints the latest successful schema-1 snapshot verbatim, ready for the\n"
            "              compare CLI. After a failed poll it prints the failure and exits 3\n"
            "              instead of passing an old body off as current; export a prior run with\n"
            "              --generation <hex>."
        ) % {
            "body": MAX_BODY,
            "tmin": MIN_TIMEOUT, "tmax": MAX_TIMEOUT, "td": int(DEFAULT_TIMEOUT),
            "imin": MIN_INTERVAL, "imax": MAX_INTERVAL, "id": int(DEFAULT_INTERVAL),
            "events": DEFAULT_MAX_EVENTS, "polls": DEFAULT_MAX_POLLS,
            "snaps": DEFAULT_MAX_SNAPSHOTS,
        },
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--base-url", help="CPA origin, for example https://cpa.example:8317")
    parser.add_argument("--output", required=True, help="archive file, created when missing")
    parser.add_argument("--once", action="store_true", help="poll once and exit; use this for tests")
    parser.add_argument("--interval", type=_bounded(MIN_INTERVAL, MAX_INTERVAL),
                        default=DEFAULT_INTERVAL, help="seconds between polls")
    parser.add_argument("--timeout", type=_bounded(MIN_TIMEOUT, MAX_TIMEOUT),
                        default=DEFAULT_TIMEOUT, help="seconds allowed for one poll")
    parser.add_argument("--max-events", type=_positive, default=DEFAULT_MAX_EVENTS,
                        help="receipts retained in the archive")
    parser.add_argument("--max-polls", type=_positive, default=DEFAULT_MAX_POLLS,
                        help="poll results retained in the archive")
    parser.add_argument("--max-snapshots", type=_positive, default=DEFAULT_MAX_SNAPSHOTS,
                        help="telemetry snapshots retained in the archive")
    parser.add_argument("--telemetry", action="store_true",
                        help="collect /telemetry execution snapshots instead of incident receipts")
    parser.add_argument("--show", action="store_true", help="print the stored archive and exit")
    parser.add_argument("--limit", type=_positive, default=DEFAULT_SHOW,
                        help="receipts printed by --show")
    parser.add_argument("--generation", help="restrict --show to one 32-hex generation")
    arguments = parser.parse_args(argv)
    if arguments.max_events > DEFAULT_MAX_EVENTS or arguments.limit > DEFAULT_MAX_EVENTS or arguments.max_polls > DEFAULT_MAX_POLLS or arguments.max_snapshots > MAX_SNAPSHOTS:
        parser.error("counts exceed archive retention limits (5000 events, 2000 polls, 2000 snapshots)")
    if arguments.show:
        if arguments.base_url is not None:
            parser.error("--show reads the archive; drop --base-url")
        if arguments.generation is not None and not GENERATION.match(arguments.generation):
            parser.error("--generation must be 32 lowercase hex characters")
        if arguments.telemetry:
            if arguments.limit != DEFAULT_SHOW or arguments.max_events != DEFAULT_MAX_EVENTS \
                    or arguments.max_polls != DEFAULT_MAX_POLLS \
                    or arguments.max_snapshots != DEFAULT_MAX_SNAPSHOTS:
                parser.error("--telemetry --show takes only --output and --generation")
        elif arguments.max_snapshots != DEFAULT_MAX_SNAPSHOTS:
            parser.error("--max-snapshots is only used with --telemetry")
    else:
        if arguments.base_url is None:
            parser.error("--base-url is required unless --show is used")
        if arguments.generation is not None:
            parser.error("--generation is only used with --show")
        if arguments.telemetry:
            if arguments.max_events != DEFAULT_MAX_EVENTS or arguments.limit != DEFAULT_SHOW:
                parser.error("--max-events and --limit belong to the incident sink")
        elif arguments.max_snapshots != DEFAULT_MAX_SNAPSHOTS:
            parser.error("--max-snapshots is only used with --telemetry")
    return arguments


def main(argv=None):
    arguments = parse_arguments(argv)
    try:
        if arguments.telemetry:
            return telemetry_show(arguments) if arguments.show else capture_telemetry(arguments)
        if arguments.show:
            return show(arguments)
        return capture(arguments)
    except UsageRefused as error:
        print("capture_incidents: " + str(error), file=sys.stderr)
        return EXIT_USAGE
    except KeyboardInterrupt:
        return EXIT_INTERRUPTED
    except sqlite3.Error as error:
        print("capture_incidents: archive failure (" + type(error).__name__ + ")", file=sys.stderr)
        return EXIT_ARCHIVE
    except Exception as error:
        print("capture_incidents: unexpected failure (" + type(error).__name__ + ")", file=sys.stderr)
        return EXIT_INTERNAL


if __name__ == "__main__":
    sys.exit(main())
