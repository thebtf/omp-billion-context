"""Stage the verified assets for the release storage gate.

The gate needs three artifacts in one directory: the pinned official CLIProxyAPI
build, the plugin library from the published release that immediately precedes
the candidate, and the plugin library from the candidate package. Every archive
is verified against official published evidence before a single byte is staged;
nothing is rebuilt locally and no page limit is assumed when the releases are
listed. The previous plugin version is the only thing written to stdout.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.release import PLUGIN_ID, archive_name, library_name, verify_archive

CPA_REPO = "router-for-me/CLIProxyAPI"
CPA_TAG = "v8.1.11"
CPA_ASSET = "CLIProxyAPI_8.1.11_linux_amd64.tar.gz"
CPA_SHA256 = "413014c2c65798a49ba4d2727c981da440fb856a8416ca92cd0a0b96aaa65af2"
CPA_EXECUTABLE = "cli-proxy-api"
TARGET = "linux-amd64"
CHECKSUMS_ASSET = "checksums.txt"

SEMVER = re.compile(
    r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?"
)
REPOSITORY = re.compile(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+")


class GateError(Exception):
    pass


def parse_semver(text):
    match = SEMVER.fullmatch(text)
    if match is None:
        raise GateError(f"{text!r} is not a semantic version")
    return tuple(int(match.group(index)) for index in (1, 2, 3)), match.group(4) is not None


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def gh(arguments, timeout=900):
    executable = shutil.which("gh")
    if executable is None:
        raise GateError("gh must be on PATH to read official release evidence")
    try:
        result = subprocess.run(
            [executable, *arguments],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        raise GateError(f"gh {' '.join(arguments)} timed out after {error.timeout}s") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise GateError(f"gh {' '.join(arguments)} failed: {detail}")
    return result.stdout


def fetch_releases(repo):
    output = gh(["api", f"repos/{repo}/releases?per_page=100", "--paginate", "--slurp"], timeout=180)
    try:
        pages = json.loads(output)
    except json.JSONDecodeError as error:
        raise GateError(f"gh api releases for {repo} returned invalid JSON: {error}") from error
    if not isinstance(pages, list) or not pages:
        raise GateError(f"gh api releases for {repo} returned no pages")
    releases = []
    for page in pages:
        if not isinstance(page, list):
            raise GateError(f"gh api releases for {repo} returned a page that is not a list")
        for release in page:
            if not isinstance(release, dict):
                raise GateError(f"gh api releases for {repo} returned an entry that is not an object")
            for field in ("tag_name", "draft", "prerelease"):
                if field not in release:
                    raise GateError(f"release evidence without {field}: {release!r:.200}")
            releases.append(release)
    if not releases:
        raise GateError(f"{repo} has no releases")
    print(f"read {len(releases)} releases from {repo} across {len(pages)} page(s)", file=sys.stderr)
    return releases


def select_previous(releases, candidate):
    core, _ = parse_semver(candidate)
    suitable = {}
    for release in releases:
        tag = release["tag_name"]
        if release["draft"] or release["prerelease"]:
            continue
        if not tag.startswith("v"):
            raise GateError(f"published release {tag!r} does not carry a version tag")
        previous_core, is_prerelease = parse_semver(tag[1:])
        if is_prerelease:
            raise GateError(f"published stable release {tag!r} carries a prerelease version")
        if previous_core >= core:
            continue
        if previous_core in suitable:
            raise GateError(
                f"ambiguous release evidence: {suitable[previous_core]['tag_name']} and {tag} are the same version"
            )
        suitable[previous_core] = release
    if not suitable:
        raise GateError(f"no stable published release precedes candidate {candidate}")
    best_core = max(suitable)
    release = suitable[best_core]
    return release["tag_name"][1:], release


def find_asset(release, name):
    for asset in release.get("assets") or []:
        if asset.get("name") == name:
            return asset
    raise GateError(f"release {release['tag_name']} publishes no {name}")


def asset_sha256(asset):
    digest = asset.get("digest")
    if not isinstance(digest, str) or re.fullmatch(r"sha256:[0-9a-f]{64}", digest) is None:
        raise GateError(f"release asset {asset['name']} has no published sha256 digest")
    return digest.split(":", 1)[1]


def verify_sha256(path, expected, label):
    actual = sha256_file(path)
    if actual != expected:
        raise GateError(f"{label} checksum mismatch: expected {expected}, got {actual}")


def published_checksum(checksums, name):
    for line in checksums.read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if len(fields) == 2 and fields[1].lstrip("*") == name:
            digest = fields[0].lower()
            if re.fullmatch(r"[0-9a-f]{64}", digest) is None:
                raise GateError(f"malformed checksum for {name} in {checksums.name}")
            return digest
    raise GateError(f"{checksums.name} lists no checksum for {name}")


def pinned_cpa_asset():
    output = gh(["api", f"repos/{CPA_REPO}/releases/tags/{CPA_TAG}"], timeout=120)
    try:
        release = json.loads(output)
    except json.JSONDecodeError as error:
        raise GateError(f"gh api release {CPA_REPO} {CPA_TAG} returned invalid JSON: {error}") from error
    if not isinstance(release, dict):
        raise GateError(f"gh api release {CPA_REPO} {CPA_TAG} returned no release object")
    if release.get("tag_name") != CPA_TAG or release.get("draft") or release.get("prerelease"):
        raise GateError(f"{CPA_REPO} {CPA_TAG} is not a published stable release")
    asset = find_asset(release, CPA_ASSET)
    published = asset_sha256(asset)
    if published != CPA_SHA256:
        raise GateError(f"{CPA_REPO} {CPA_TAG} publishes {CPA_ASSET} as {published}, pinned {CPA_SHA256}")
    return release["tag_name"]


def download(repo, tag, name, directory):
    gh(["release", "download", tag, "--repo", repo, "--pattern", name, "--dir", str(directory)])
    path = directory / name
    if not path.is_file():
        raise GateError(f"gh downloaded no {name} for {repo} {tag}")
    return path


def check_destination(path):
    if path.exists():
        if not path.is_dir():
            raise GateError(f"destination {path} exists and is not a directory")
        if any(path.iterdir()):
            raise GateError(f"destination {path} is not empty; it is left untouched")


def verify_release_archive(path, release, label):
    try:
        verify_archive(path, release, TARGET)
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        raise GateError(f"{label}: {error}") from error


def extract_member(archive, member, destination):
    with zipfile.ZipFile(archive) as source:
        with source.open(member) as handle:
            with destination.open("wb") as sink:
                shutil.copyfileobj(handle, sink)


def extract_executable(archive, destination):
    with tarfile.open(archive, "r:gz") as source:
        members = [
            member
            for member in source.getmembers()
            if member.name.removeprefix("./") == CPA_EXECUTABLE
        ]
        if len(members) != 1 or not members[0].isfile() or members[0].size == 0:
            raise GateError(f"{archive.name} must contain exactly one nonempty regular {CPA_EXECUTABLE}")
        handle = source.extractfile(members[0])
        if handle is None:
            raise GateError(f"{archive.name} does not expose {CPA_EXECUTABLE} as a file")
        with handle, destination.open("wb") as sink:
            shutil.copyfileobj(handle, sink)


def candidate_version(path):
    prefix = f"{PLUGIN_ID}_"
    suffix = f"_{TARGET.replace('-', '_')}.zip"
    name = path.name
    if not name.startswith(prefix) or not name.endswith(suffix):
        raise GateError(f"{name} is not a {PLUGIN_ID} {TARGET} package for this release")
    release = name[len(prefix) : len(name) - len(suffix)]
    if archive_name(release, TARGET) != name:
        raise GateError(f"{name} does not name the {TARGET} release archive")
    parse_semver(release)
    return release


def stage(repo, candidate_archive, assets):
    if REPOSITORY.fullmatch(repo) is None:
        raise GateError(f"--repo must be OWNER/REPO, got {repo!r}")
    candidate_archive = Path(candidate_archive)
    if not candidate_archive.is_file():
        raise GateError(f"candidate archive not found: {candidate_archive}")
    candidate = candidate_version(candidate_archive)
    verify_release_archive(candidate_archive, candidate, candidate_archive.name)
    print(f"candidate version from archive name: {candidate}", file=sys.stderr)
    check_destination(assets)

    releases = fetch_releases(repo)
    previous, release = select_previous(releases, candidate)
    print(f"previous published version: {previous} ({release['tag_name']} of {repo})", file=sys.stderr)

    previous_archive_name = archive_name(previous, TARGET)
    previous_library_name = library_name(previous, TARGET)
    candidate_library_name = library_name(candidate, TARGET)
    if previous == candidate or previous_library_name == candidate_library_name:
        raise GateError(f"previous {previous} does not differ from candidate {candidate}")

    with tempfile.TemporaryDirectory(prefix="storage-gate-") as workspace:
        directory = Path(workspace)

        archive_asset = find_asset(release, previous_archive_name)
        checksums_asset = find_asset(release, CHECKSUMS_ASSET)
        previous_archive = download(repo, release["tag_name"], previous_archive_name, directory)
        verify_sha256(previous_archive, asset_sha256(archive_asset), previous_archive_name)
        checksums = download(repo, release["tag_name"], CHECKSUMS_ASSET, directory)
        verify_sha256(checksums, asset_sha256(checksums_asset), CHECKSUMS_ASSET)
        verify_sha256(previous_archive, published_checksum(checksums, previous_archive_name), previous_archive_name)
        verify_release_archive(previous_archive, previous, previous_archive_name)
        previous_library = directory / previous_library_name
        extract_member(previous_archive, previous_library_name, previous_library)

        cpa_archive = download(CPA_REPO, pinned_cpa_asset(), CPA_ASSET, directory)
        verify_sha256(cpa_archive, CPA_SHA256, CPA_ASSET)
        executable = directory / CPA_EXECUTABLE
        extract_executable(cpa_archive, executable)

        candidate_library = directory / candidate_library_name
        extract_member(candidate_archive, candidate_library_name, candidate_library)
        if sha256_file(previous_library) == sha256_file(candidate_library):
            raise GateError(f"{previous} and {candidate} libraries are byte-identical")

        if assets.exists() and any(assets.iterdir()):
            raise GateError(f"destination {assets} became nonempty; it is left untouched")
        assets.mkdir(parents=True, exist_ok=True)
        for source, mode in (
            (executable, 0o755),
            (previous_library, None),
            (candidate_library, None),
        ):
            destination = assets / source.name
            with source.open("rb") as handle, destination.open("xb") as sink:
                shutil.copyfileobj(handle, sink)
            if mode is not None:
                destination.chmod(mode)
                if os.name == "posix" and not destination.stat().st_mode & stat.S_IXUSR:
                    raise GateError(f"{destination} did not receive the {mode:o} mode")

    for name in (CPA_EXECUTABLE, previous_library_name, candidate_library_name):
        path = assets / name
        print(f"staged {path} {path.stat().st_size} bytes sha256 {sha256_file(path)}", file=sys.stderr)
    return previous


def main(argv=None):
    parser = argparse.ArgumentParser(description="Stage the verified release storage gate assets.")
    parser.add_argument("--repo", required=True, help="OWNER/REPO whose releases are official for this plugin")
    parser.add_argument("--candidate-archive", required=True, type=Path, help="Linux ZIP from the package job")
    parser.add_argument("--assets", required=True, type=Path, help="destination directory; absent or empty")
    args = parser.parse_args(argv)
    try:
        previous = stage(args.repo, args.candidate_archive, args.assets)
    except (GateError, OSError, ValueError, zipfile.BadZipFile, tarfile.TarError) as error:
        print(f"stage_storage_gate: {error}", file=sys.stderr)
        raise SystemExit(1)
    print(previous)


if __name__ == "__main__":
    main()
