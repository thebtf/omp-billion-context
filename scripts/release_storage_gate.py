import argparse
import errno
import hashlib
import json
import os
import re
import uuid
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


root = Path('/case')
plugins = root / 'plugins'
sessions = plugins / 'omp-billion-context/sessions'
assets = Path('/assets')
base = 'http://127.0.0.1:18417'
IMAGE = 'python@sha256:1284ed9f6807edb3fb05db99bce501971395b964ea445bc6d19d4eb5712ffeb6'
BASELINE = {'0.6.5': '12b8e1cacb0a449333b1edea9572c1075589fda660d4be7231cedbfd09e695b4', '0.6.6': '52a137d70ead63b4a990574b0d9325fb253d00093985ca5aecc089fccdfad426'}
client = 'synthetic-release-client'
mgmt = 'synthetic-release-management'
requests_seen = []


def show(**fields):
    print(json.dumps(fields, ensure_ascii=True), flush=True)


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == '/v1/chat/completions'
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        requests_seen.append(body)
        content = json.dumps({'id': 'chatcmpl-fixture', 'object': 'chat.completion', 'created': 1, 'model': body['model'], 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'fixture-ok'}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 32, 'completion_tokens': 1, 'total_tokens': 33}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def http(path, method='GET', payload=None, headers=None):
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode() if payload is not None else None, method=method, headers={'Content-Type': 'application/json', **(headers or {})})
    try:
        resp = urllib.request.urlopen(req, timeout=16)
    except urllib.error.HTTPError as error:
        resp = error
    with resp:
        return resp.status, json.loads(resp.read())


def wait_version(version):
    until = time.monotonic() + 25
    while time.monotonic() < until:
        try:
            status, data = http('/v8/management/plugins', headers={'X-Management-Key': mgmt})
            entry = next((p for p in data['plugins'] if p['id'] == 'omp-billion-context'), {})
            if status == 200 and entry.get('registered') and entry.get('effective_enabled') and entry.get('metadata', {}).get('version') == version and entry['path'].endswith('-v' + version + '.so'):
                return
        except (OSError, KeyError, ValueError):
            pass
        time.sleep(.15)
    raise RuntimeError('CPA did not report enabled registration of ' + version)


def stage(version):
    name = 'omp-billion-context-v' + version + '.so'
    tmp = root / 'staging'
    shutil.copyfile(assets / name, tmp)
    tmp.rename(plugins / name)


def call(messages):
    before = len(requests_seen)
    status, data = http('/v1/chat/completions', 'POST', {'model': 'release-chat', 'messages': messages, 'prompt_cache_key': 'fixture-stable-key'}, {'Authorization': 'Bearer ' + client, 'X-ACP-Session': 'same-conversation'})
    count = len(requests_seen) - before
    if status == 200:
        assert data['choices'][0]['message']['content'] == 'fixture-ok' and count == 1
        assert requests_seen[-1]['prompt_cache_key'] == 'fixture-stable-key'
        wire = requests_seen[-1]['messages']
        cursor = 0
        for original in messages:
            while cursor < len(wire) and not (wire[cursor]['role'] == original['role'] and original['content'] in str(wire[cursor].get('content', ''))):
                cursor += 1
            assert cursor < len(wire), 'Provider did not receive the original conversation in order'
            cursor += 1
    return status, count, data.get('error', {}).get('message', '')


def diagnostic_snapshot(key=mgmt):
    path = '/v0/management/plugins/omp-billion-context/webui-data?target=%2Fdiagnostics'
    return http(path, headers={'X-Management-Key': key} if key else {})


def turn_snapshot():
    path = '/v0/management/plugins/omp-billion-context/webui-data?target=%2Ftelemetry'
    status, snapshot = http(path, headers={'X-Management-Key': mgmt})
    assert status == 200 and snapshot['schema'] == 1
    return snapshot


def check_turns(candidate, calls, outcomes, incidents):
    snapshot = turn_snapshot()
    rows = snapshot['recent']
    assert snapshot['version'] == candidate and snapshot['active'] == 0 and snapshot['finished'] == len(calls)
    assert snapshot['started'] == len(calls) and not snapshot['in_flight'] and snapshot['overwritten'] == 0
    assert [r['main_calls'] for r in rows] == calls and all(r['summary_calls'] == 0 for r in rows)
    assert [r['outcome'] for r in rows] == outcomes
    assert [r.get('incident_seq') for r in rows] == incidents
    assert [r['seq'] for r in rows] == list(range(1, len(rows) + 1))
    assert snapshot['main_calls'] == sum(calls) and snapshot['summary_calls'] == 0
    for row in rows:
        assert row['protocol'] == 'chat' and row['model_ms'] <= row['elapsed_ms'] and row['worker_ms'] <= row['elapsed_ms']
        assert row['cache']['measured_calls'] == 0, 'The fixture supplied no cache split'
    encoded = json.dumps(snapshot)
    assert all(secret not in encoded for secret in (client, mgmt, 'fixture-stable-key', 'same-conversation', 'private-synthetic-chat-content'))
    capture_args = [sys.executable, '-IB', '/capture.py', '--telemetry', '--output', str(root / 'turns.archive')]
    subprocess.run([*capture_args, '--base-url', base, '--once'], env={**os.environ,'BILI_MANAGEMENT_KEY':mgmt}, check=True, capture_output=True, timeout=20)
    exported = json.loads(subprocess.check_output([*capture_args, '--show'], timeout=16))
    assert exported['generation'] == snapshot['generation'] and exported['finished'] == snapshot['finished']
    assert [(r['seq'],r['main_calls'],r['outcome']) for r in exported['recent']] == [(r['seq'],r['main_calls'],r['outcome']) for r in rows]
    show(telemetry='verified', outcomes=outcomes, main_callbacks=calls, incidents=incidents, archived=len(exported['recent']))


def capture_cli(*args):
    report = subprocess.run([sys.executable, '-IB', '/capture.py', '--output', str(root / 'operator-receipts.sqlite'), *args],
                            env={**os.environ, 'BILI_MANAGEMENT_KEY': mgmt}, check=True, capture_output=True, timeout=16)
    return json.loads(report.stdout)


def verify_pressure_receipts(second):
    before = len(requests_seen)
    status, snapshot = diagnostic_snapshot()
    assert status == 200 and snapshot['schema'] == 1
    generation = snapshot['generation']
    assert re.fullmatch(r'[0-9a-f]{32}', generation)
    short = snapshot['events']
    assert [row['outcome'] for row in short] == ['pending', 'dispatching', 'relayed'], short
    assert [row['model_callbacks'] for row in short] == [0, 1, 1]
    assert all(row['incident_seq'] == short[0]['seq'] for row in short)
    canary = 'private-synthetic-chat-content'
    long_chat = second + [{'role': 'assistant', 'content': 'fixture-ok'}, {'role': 'user', 'content': canary}] * 2
    status, calls, message = call(long_chat)
    assert (status, calls) == (503, 0), 'An unbounded degraded turn must stay refused without a model callback'
    status, snapshot = diagnostic_snapshot()
    assert status == 200 and snapshot['generation'] == generation
    assert snapshot['events'][:-1] == short
    refusal = snapshot['events'][-1]
    assert refusal['outcome'] == 'refused' and refusal['model_callbacks'] == 0
    assert refusal['seq'] == refusal['incident_seq'] == snapshot['newest_seq']
    assert f"[bili:{generation}:{refusal['incident_seq']}]" in message, 'Client and management must identify the same incident'
    assert snapshot['oldest_seq'] == short[0]['seq'] and snapshot['overwritten'] == 0
    for row in snapshot['events']:
        assert row['operation'] in ('create_probe', 'write_probe', 'close_probe') and row['reason'] == 'full'
        assert row['protocol'] == 'chat' and row['stream'] is False
        assert row['os'] == 'linux' and row['os_errno'] == errno.ENOSPC
    encoded = json.dumps(snapshot)
    assert all(secret not in encoded for secret in (canary, mgmt, client, 'fixture-stable-key', 'same-conversation', str(sessions)))
    for expected in (len(snapshot['events']), 0):
        archived = capture_cli('--base-url', base, '--once')
        assert archived['status'] == 'ok' and archived['stored'] == expected
    assert len(requests_seen) == before
    show(incident_check='pressure', short_transitions=len(short), long_chat_http=503, long_chat_callbacks=0, client_ref_matches=True)
    return snapshot


def fill_private_volume():
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    assert any(line.split(' - ')[0].split()[4] == str(sessions) and line.split(' - ')[1].startswith('tmpfs ') for line in mounts)
    assert sessions == Path('/case/plugins/omp-billion-context/sessions') and sessions.is_mount()
    fs = os.statvfs(sessions)
    assert 0 < fs.f_blocks * fs.f_frsize <= 8 * 1024 * 1024
    ballast = sessions / 'capacity-fixture'
    with ballast.open('xb', buffering=0) as writer:
        try:
            for i in range(9 * 1024):
                writer.write(b'x' * 1024)
            raise AssertionError('the private test filesystem never returned ENOSPC')
        except OSError as err:
            assert err.errno == errno.ENOSPC, err
    assert os.statvfs(sessions).f_bavail == 0
    return ballast


def managed_turn():
    return any(tool.get('function', {}).get('name') == 'compress' for tool in requests_seen[-1].get('tools', []))


def probe(mode, previous, candidate):
    versions = [previous, candidate]
    assert mode in ('normal', 'pressure') and sessions.is_mount() and plugins.is_dir()
    assert os.path.ismount(root) and not list(sessions.iterdir())
    receiver = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
    threading.Thread(target=receiver.serve_forever, daemon=True).start()
    stage(versions[0])
    config = root / 'cpa.yaml'
    config.write_text('''host: 127.0.0.1
port: 18417
auth-dir: /case/auth
access:
  api-keys: [synthetic-release-client]
remote-management:
  secret-key: synthetic-release-management
  disable-control-panel: true
plugins:
  enabled: true
  dir: /case/plugins
  configs:
    omp-billion-context:
      enabled: true
openai-compatibility:
  - name: synthetic-release-provider
    base-url: http://127.0.0.1:%s/v1
    api-key-entries:
      - api-key: synthetic-upstream-test
    models:
      - name: gpt-5.4
        alias: release-chat
''' % receiver.server_port, encoding='utf8')
    log = (root / 'cpa.log').open('wb')
    cpa = subprocess.Popen(['/assets/cli-proxy-api', '-config', str(config), '-local-model', '-password', 'synthetic-watchdog'], cwd=root, env={'HOME': '/case', 'PATH': '/usr/bin:/bin', 'TMPDIR': '/case'}, stdout=log, stderr=subprocess.STDOUT)
    ballast = None
    succeeded = False
    try:
        wait_version(versions[0])
        first = [{'role': 'user', 'content': 'Remember the synthetic release check.'}]
        second = first + [{'role': 'assistant', 'content': 'fixture-ok'}, {'role': 'user', 'content': 'Continue the same synthetic chat.'}]
        assert call(first)[:2] == (200, 1) and managed_turn()
        settings_path = '/v0/management/plugins/omp-billion-context/webui-data?target=%2F__bili%2Fsettings'
        status, _ = http(settings_path, 'PUT', {'visibilityMarkers': False}, {'X-Management-Key': mgmt})
        assert status == 200
        saved = list((sessions / 'kernel-v1').glob('*.session'))
        assert len(saved) == 1
        old_hash = hashlib.sha256(saved[0].read_bytes()).digest()
        stage(versions[1])
        status, _ = http('/v0/management/plugins/omp-billion-context/config', 'PUT', {'enabled': True, 'priority': 12}, {'X-Management-Key': mgmt})
        assert status == 200
        wait_version(versions[1])
        diagnostics = tuple(map(int, candidate.partition('-')[0].split('.'))) >= (0, 6, 8)
        telemetry = tuple(map(int, candidate.partition('-')[0].split('.'))) >= (0, 6, 9)
        if telemetry:
            assert turn_snapshot()['recent'] == []
            denied, _ = http('/v0/management/plugins/omp-billion-context/webui-data?target=%2Ftelemetry', headers={'X-Management-Key':client})
            assert denied in (401,403)
        if diagnostics:
            assert diagnostic_snapshot('')[0] in (401, 403)
            assert diagnostic_snapshot(client)[0] in (401, 403)
            status, initial = diagnostic_snapshot()
            assert status == 200 and initial['events'] == [] and initial['newest_seq'] == 0
        if mode == 'pressure':
            ballast = fill_private_volume()
        status, calls, error = call(second)
        unchanged = hashlib.sha256(saved[0].read_bytes()).digest() == old_hash
        if mode == 'normal':
            assert managed_turn() and not unchanged, 'The healthy candidate must own and update the conversation'
        if ballast:
            assert unchanged, 'Unwritable state must not be reported or rewritten as saved'
        show(mode=mode, prior=versions[0], candidate=versions[1], registered=True, client_http=status, provider_calls=calls, error=error, previous_session_unchanged=unchanged)
        succeeded = status == 200 and calls == 1
        if ballast:
            recorded = verify_pressure_receipts(second) if diagnostics else None
            ballast.unlink(); ballast = None
            continuation = second + [{'role': 'assistant', 'content': 'fixture-ok'}, {'role': 'user', 'content': 'Check persistence after storage recovery.'}] if succeeded else second
            status, calls, _ = call(continuation)
            assert status == 200 and calls == 1 and managed_turn()
            assert hashlib.sha256(saved[0].read_bytes()).digest() != old_hash
            show(mode=mode, after_freeing_test_space=status, provider_calls=calls)
            if diagnostics:
                _, recovered = diagnostic_snapshot()
                assert recovered['generation'] == recorded['generation'] and recovered['events'] == recorded['events']
        if telemetry:
            if mode == 'pressure':
                check_turns(candidate, [1, 0, 1], ['ok', 'storage_error', 'ok'], [recorded['events'][0]['incident_seq'], recorded['events'][-1]['incident_seq'], None])
            else:
                check_turns(candidate, [1], ['ok'], [None])
        assert list((sessions / 'kernel-v1').glob('*.session')) == saved
        status, settings = http(settings_path, headers={'X-Management-Key': mgmt})
        assert status == 200 and settings['visibilityMarkers'] is False, 'Stored preferences did not survive the upgrade'
    finally:
        if ballast:
            ballast.unlink()
        cpa.send_signal(signal.SIGTERM)
        try:
            cpa.wait(8)
        except subprocess.TimeoutExpired:
            cpa.kill(); cpa.wait()
        log.close(); receiver.shutdown(); receiver.server_close()
    if succeeded and mode == 'pressure' and diagnostics:
        archived = capture_cli('--show')
        rows = archived['events']
        assert len(rows) == len(recorded['events'])
        for row, original in zip(rows, recorded['events']):
            assert row['generation'] == recorded['generation']
            assert all(row[field] == value for field, value in original.items())
        show(offline_archive_transitions=len(rows), retained_after_host_exit=True)
    if not succeeded:
        raise SystemExit(2)


def digest(path):
    with path.open('rb') as binary:
        return hashlib.file_digest(binary, 'sha256').hexdigest()


def container(mode, previous, candidate, directory):
    run = 'bili-storage-' + uuid.uuid4().hex[:12]
    script = Path(__file__).resolve()
    args = ['docker', 'run', '--rm', '--platform', 'linux/amd64', '--name', run,
            '--label', 'project=omp-billion-context', '--label', 'run=' + run,
            '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
            '--cpus', '1', '--memory', '1500m', '--memory-swap', '1500m', '--pids-limit', '96', '--log-driver', 'none',
            '--tmpfs', '/tmp:rw,noexec,size=16m', '--tmpfs', '/case:rw,exec,size=640m',
            '--tmpfs', sessions.as_posix() + ':rw,noexec,size=4m',
            '--mount', f'type=bind,source={directory},target=/assets,readonly',
            '--mount', f'type=bind,source={script},target=/probe.py,readonly',
            '--mount', f'type=bind,source={script.with_name("capture_incidents.py")},target=/capture.py,readonly',
            '--entrypoint', '/usr/bin/timeout', IMAGE, '-k', '3', '95', '/usr/local/bin/python3', '-IB', '/probe.py',
            'probe', mode, previous, candidate]
    result = subprocess.run(args, stdout=subprocess.PIPE, text=True)
    print(result.stdout, end='', flush=True)
    return result


def main():
    if not __debug__:
        raise RuntimeError('Assertions must be enabled')
    if sys.argv[1:2] == ['probe']:
        probe(*sys.argv[2:])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['check', 'verify-baseline'])
    parser.add_argument('--assets', required=True, type=Path)
    parser.add_argument('--previous')
    parser.add_argument('--candidate')
    opt = parser.parse_args()
    directory = opt.assets.resolve(strict=True)
    if opt.action == 'verify-baseline':
        previous, candidate = BASELINE.keys()
    else:
        previous, candidate = opt.previous, opt.candidate
    if not all(v and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?', v) for v in (previous, candidate)) or previous == candidate:
        parser.error('Two distinct release versions are required')
    if digest(directory / 'cli-proxy-api') != '596604de561a4123b4c0476c3f8805406f26fb891fdced81da1d9187d1240bc3':
        raise ValueError('Expected the verified Linux amd64 executable from CPA 8.1.11')
    hashes = {v: digest(directory / f'omp-billion-context-v{v}.so') for v in (previous, candidate)}
    assert len(set(hashes.values())) == 2, 'The same binary cannot stand for an upgrade'
    if opt.action == 'verify-baseline':
        assert hashes == BASELINE, 'Negative control requires the two official release libraries'
    show(libraries=hashes, candidate=candidate, previous=previous)
    container('normal', previous, candidate, directory).check_returncode()
    pressure = container('pressure', previous, candidate, directory)
    if opt.action == 'check':
        if pressure.returncode == 2:
            raise SystemExit('Release blocked: the client did not receive its answer while session storage was full. Recovery afterward is not a pass.')
        pressure.check_returncode()
        return
    rows = [json.loads(line) for line in pressure.stdout.splitlines()]
    assert pressure.returncode == 2 and len(rows) == 2
    assert rows[0]['client_http'] == 503 and rows[0]['provider_calls'] == 0 and rows[0]['previous_session_unchanged']
    assert 'shared session store is unavailable' in rows[0]['error'] and rows[1]['after_freeing_test_space'] == 200 and rows[1]['provider_calls'] == 1
    print('Negative control reproduced. The publication check rejects v0.6.6.')


if __name__ == '__main__':
    main()
