import argparse
import contextlib
import gzip
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "third_party"

# acp-kernel 0.0.216 is not in the npm registry, so the runtime dependency is a
# local tarball assembled from the kernel tree of the pinned standalone commit
# with the toolchain that tree's own lockfile fixes. Every value below was
# observed, not assumed; a rebuild from another tree, lock or compiler produces
# another digest and is refused instead of quietly replacing the artifact.
PINNED = {
    "version": "0.0.216",
    "source_sha": "459b5d23a5463f280e423ca6139c651b0b2a5430",
    "kernel_tree": "e615244d13a43303826aa7576e7540bb7cd72226",
    "package_sha256": "67af3f6127d107faafcf0fa60effe427ca544ca4a56e9a7a0b1e74be7355f62a",
    "lock_sha256": "d04f15630696039bf9e29d90e17be04bab007158cde488843530ff17cb59c9a9",
    "source_tree_sha256": "0099764158f51238ad5c469e8401b8fe74b4d95ab9c616a4866b60d690152ab2",
    "src_tree": "cdcb66d44fedfad160dcfdbd3b54e2aed1833f13",
    "artifact_sha256": "8041076c3d42bb38c80ba95835263b2d59181a5478ce921f98fd517608ed87ca",
    "dist_sha256": "e6f4f56c9425b6e2f4f480adeaf5306deec9123b41fa5034cc7dda0601557c94",
}
ARTIFACT = f"acp-kernel-{PINNED['version']}.tgz"
DOCUMENTS = ("LICENSE", "README.md", "DESIGN.md", "PROVENANCE.md")
EXPORTS = (".", "./wire", "./panel", "./persist")
MAP_COMMENT = re.compile(r"\n//# sourceMappingURL=[^\n]*")
CHUNK = re.compile(r"chunk-[A-Z0-9]{8}\.js")


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1 << 20):
            hasher.update(chunk)
    return hasher.hexdigest()


def member_order(path):
    # Preserve the ordering of the original Windows-built artifact on every host.
    return tuple(part.casefold() for part in path.parts), path.as_posix()


def tree_digest(root):
    """Content digest of a directory: sorted relative path plus file bytes."""
    hasher = hashlib.sha256()
    for path in sorted((p for p in root.rglob("*") if p.is_file()), key=member_order):
        name = path.relative_to(root).as_posix()
        hasher.update(name.encode() + b"\0" + hashlib.sha256(path.read_bytes()).digest() + b"\n")
    return hasher.hexdigest()


def reference_digest(root):
    """Digest that ignores source maps and tsup's content-hashed chunk names.

    A build that writes maps differs from this artifact in two ways that are
    not code: extra ``.map`` members and one ``sourceMappingURL`` comment per
    module, and a chunk file whose hash moved because that comment shifted its
    content. Normalising those lets an independent upstream build answer the
    only question asked of it: does it carry the same modules.
    """
    hasher = hashlib.sha256()
    named, unnamed = [], []
    for path in sorted((p for p in root.rglob("*") if p.is_file() and p.suffix != ".map"), key=member_order):
        if path.name == "provenance.json":
            # A marker that names the source a build came from, written by the
            # reference stager. It says where the code came from, not what it is.
            continue
        text = path.read_text(encoding="utf-8").replace("\r\n", "\n")
        text = CHUNK.sub("chunk-<hash>.js", MAP_COMMENT.sub("", text)).rstrip("\n")
        name = path.relative_to(root).as_posix()
        record = hashlib.sha256(text.encode()).hexdigest()
        if name.startswith("chunk-"):
            unnamed.append(record)
        else:
            named.append(f"{name}\0{record}\n")
    for line in named + [f"chunk\0{record}\n" for record in sorted(unnamed)]:
        hasher.update(line.encode())
    return hasher.hexdigest()


def git(repo, *arguments):
    return subprocess.run(
        ["git", "-C", str(repo), *arguments], check=True, capture_output=True, text=True
    ).stdout.strip()


def require_pinned_source(source):
    """Accept the pinned kernel either as a clean git checkout or as an export.

    ``git archive <sha>:kernel`` produces the same files without repository
    metadata, which is what a verification run usually has. That form is
    identified by its own digest of file names and contents.
    """
    repo = source.parent
    if (repo / ".git").exists():
        if git(repo, "rev-parse", "HEAD") != PINNED["source_sha"]:
            raise SystemExit(f"{repo} is not at the pinned source commit {PINNED['source_sha']}")
        if git(repo, "rev-parse", f"HEAD:{source.name}") != PINNED["kernel_tree"]:
            raise SystemExit(f"{source} is not the pinned kernel tree {PINNED['kernel_tree']}")
        if git(repo, "status", "--porcelain", "--", source.name):
            raise SystemExit(f"{source} has uncommitted changes; the artifact must come from the pinned tree")
        for name, expected in (("package.json", PINNED["package_sha256"]), ("package-lock.json", PINNED["lock_sha256"])):
            if digest(source / name) != expected:
                raise SystemExit(f"{source / name} does not match its pinned digest")
        return
    for name in ("dist", "node_modules"):
        if (source / name).exists():
            raise SystemExit(f"{source / name} exists; an export must be pristine")
    actual = tree_digest(source)
    if actual != PINNED["source_tree_sha256"]:
        raise SystemExit(f"{source} is not the pinned kernel export: tree digest {actual}")


def npm_launcher():
    """The npm CLI script that belongs to the running Node installation.

    npm is a ``.cmd`` shim on Windows, which ``CreateProcess`` cannot start
    without a shell, so the build never calls the shim. On POSIX the shim is a
    script npm installs into the bin directory, and the module directory sits
    next to Node or one level up in ``lib/node_modules``.
    """
    node = Path(shutil.which("node") or sys.executable)
    candidates = [
        node.parent / "node_modules/npm/bin/npm-cli.js",
        node.parent / "lib/node_modules/npm/bin/npm-cli.js",
        node.parent.parent / "lib/node_modules/npm/bin/npm-cli.js",
        Path("/usr/lib/node_modules/npm/bin/npm-cli.js"),
        Path("/usr/local/lib/node_modules/npm/bin/npm-cli.js"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return node, candidate
    raise SystemExit(f"cannot find npm-cli.js for {node}; set PATH to the npm that belongs to this Node")


def run(command, cwd):
    subprocess.run([str(part) for part in command], cwd=cwd, check=True)


def stage_source(source, work):
    """Copy the verified kernel tree without its build outputs.

    The caller's tree is never cleaned or written: a pre-existing ``dist`` or
    ``node_modules`` would otherwise be deleted or reused as if it came from the
    pinned commit, and an independent reference build lives in exactly that
    place. Any such object is a refusal, not something to remove.
    """
    for name in ("dist", "node_modules"):
        if (source / name).exists():
            raise SystemExit(f"{source / name} already exists; check out a pristine pinned tree instead")
    staged = work / "kernel"
    staged.mkdir(parents=True)
    for path in sorted(p for p in source.rglob("*") if p.is_file()):
        destination = staged / path.relative_to(source)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, destination)
    return staged


def assemble_tree(source, offline, work):
    """Build the pinned source into a ready package root inside ``work``."""
    require_pinned_source(source)
    staged = stage_source(source, work / "src")
    install = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]
    if offline:
        install.append("--offline")
    node, npm_cli = npm_launcher()
    run([node, npm_cli, *install], staged)
    # The upstream build writes source maps; the runtime needs the modules and
    # their declarations. The same locked tsup and tsc therefore run with only
    # the map outputs off, and no module keeps a dangling map comment.
    run([node, "node_modules/tsup/dist/cli-default.js", "--no-sourcemap"], staged)
    run([node, "node_modules/typescript/bin/tsc", "--emitDeclarationOnly", "--declarationMap", "false"], staged)
    package = work / "package"
    package.mkdir()
    assemble(staged, package)
    return package, tree_digest(staged / "dist")


def build(source, offline, staged_artifact):
    with tempfile.TemporaryDirectory(prefix="kernel-build-") as directory:
        work = Path(directory)
        package, built = assemble_tree(source, offline, work)
        # The tarball root holds the package alone; the staged sources that
        # produced it stay outside it.
        root = work / "artifact"
        root.mkdir()
        package.rename(root / "package")
        pack(root, staged_artifact)
    return built


def reference(dist, source, target):
    """Mount an independently built ``dist`` so acceptance can import it.

    The dist is trusted only after ``verify`` has compared every module it
    carries with the shipped artifact; a build of a different tree fails there
    instead of being relabelled as the pinned source. The target is created
    exclusively, so an existing reference package is never overwritten and a
    failed check writes nothing.
    """
    dist = dist.resolve()
    require_pinned_source(source.resolve())
    if not (dist / "index.js").is_file() or not (dist / "wire" / "index.js").is_file():
        raise SystemExit(f"{dist} is not a built kernel dist; it has no index.js and wire/index.js")
    verify(reference=dist)
    target = target.resolve()
    if target.exists():
        raise SystemExit(f"{target} already exists; refusing to overwrite a reference package")
    target.mkdir(parents=True, exist_ok=False)
    for name in ("package.json", *DOCUMENTS):
        shutil.copy2(source / name, target / name)
    shutil.copytree(dist, target / "dist")
    (target / "dist" / "provenance.json").write_text(json.dumps({
        "sourceTree": PINNED["src_tree"],
        "sourceCommit": PINNED["source_sha"],
        "sourceTreeSha256": PINNED["source_tree_sha256"],
        "package": {"name": "acp-kernel", "version": PINNED["version"]},
        "builtFrom": f"{dist} as built by the upstream build, compared module for module with {ARTIFACT}",
    }, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"{target} mounts {dist} as kernel tree {PINNED['src_tree']}")
    return target


def assemble(staged, package):
    dist = staged / "dist"
    if not (dist / "index.js").is_file():
        raise SystemExit(f"{dist} does not contain the built entry point")
    maps = [path for path in dist.rglob("*") if path.suffix == ".map"]
    commented = [path for path in dist.rglob("*") if path.is_file() and b"sourceMappingURL" in path.read_bytes()]
    if maps or commented:
        raise SystemExit("the built kernel still carries source maps; refusing to package it")

    metadata = json.loads((staged / "package.json").read_text(encoding="utf-8"))
    if {key for key in metadata.get("exports", {})} != set(EXPORTS):
        raise SystemExit(f"the pinned package no longer exports exactly {list(EXPORTS)}")

    for name in ("package.json", *DOCUMENTS):
        if not (staged / name).is_file():
            raise SystemExit(f"{staged / name} is missing; the artifact must carry the license and attribution")
        shutil.copy2(staged / name, package / name)

    modules = sorted(p for p in dist.rglob("*.js") if p.is_file())
    declarations = sorted(p for p in dist.rglob("*.d.ts") if p.is_file())
    entries = []
    for key in EXPORTS:
        entry = metadata["exports"][key]
        for field in ("import", "types"):
            target = dist / entry[field].removeprefix("./dist/")
            if not target.is_file():
                raise SystemExit(f"the {key} export declares {entry[field]} but the build has no such file")
            entries.append(target)
    required = set(entries)
    if len(required) != 2 * len(EXPORTS):
        raise SystemExit(f"expected {2 * len(EXPORTS)} export files, resolved {len(required)}")
    chunks = set(modules) - required
    if len(chunks) != 3:
        raise SystemExit(f"expected the three shared chunks, found {sorted(p.name for p in chunks)}")
    referenced = set()
    for path in modules:
        for target in re.findall(r'from\s+"(\./[^"]+)"', path.read_text(encoding="utf-8")):
            referenced.add((path.parent / target).resolve())
    missing = sorted(p.name for p in chunks if p.resolve() not in referenced)
    if missing:
        raise SystemExit(f"shared chunks no built module imports: {missing}")

    for path in modules + declarations:
        destination = package / "dist" / path.relative_to(dist)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, destination)


def pack(assembly, artifact):
    members = sorted((p for p in assembly.rglob("*") if p.is_file()), key=member_order)
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for path in members:
            data = path.read_bytes()
            entry = tarfile.TarInfo(path.relative_to(assembly).as_posix())
            entry.size = len(data)
            entry.mtime = 0
            entry.mode = 0o644
            entry.uid = entry.gid = 0
            entry.uname = entry.gname = ""
            archive.addfile(entry, io.BytesIO(data))
    with artifact.open("wb") as target:
        with gzip.GzipFile(filename="", mode="wb", fileobj=target, mtime=0, compresslevel=9) as compressor:
            compressor.write(raw.getvalue())


def publish(artifact, dist_digest):
    actual = digest(artifact)
    if PINNED["dist_sha256"] and dist_digest != PINNED["dist_sha256"]:
        raise SystemExit(f"assembled dist {dist_digest} but the pinned dist is {PINNED['dist_sha256']}; nothing was published")
    VENDOR.mkdir(exist_ok=True)
    target = VENDOR / ARTIFACT
    if PINNED["artifact_sha256"]:
        if actual != PINNED["artifact_sha256"]:
            raise SystemExit(f"assembled {actual} but the pinned artifact is {PINNED['artifact_sha256']}; nothing was published")
        if target.is_file() and digest(target) != actual:
            raise SystemExit(f"{target} holds a different artifact; refusing to overwrite the verified one")
        if not target.is_file():
            staging = VENDOR / f".{ARTIFACT}.new"
            shutil.copy2(artifact, staging)
            staging.replace(target)
        return target
    if target.is_file():
        raise SystemExit(f"{target} already exists and the script carries no pinned digest; refusing to replace it")
    shutil.copy2(artifact, target)
    return target


@contextlib.contextmanager
def read_artifact(artifact):
    if not artifact.is_file():
        raise SystemExit(f"{artifact} is missing; run the build subcommand against the pinned source")
    actual = digest(artifact)
    if PINNED["artifact_sha256"] and actual != PINNED["artifact_sha256"]:
        raise SystemExit(f"{artifact.name} sha256 {actual} does not match the pinned {PINNED['artifact_sha256']}")
    with tempfile.TemporaryDirectory(prefix="kernel-verify-") as directory:
        unpacked = Path(directory)
        with tarfile.open(artifact, "r:gz") as archive:
            names = archive.getnames()
            violation = [
                name for name in names
                if not name.startswith("package/")
                or name.split("/", 1)[1] in ("", "..")
                or name.endswith(".map")
                or "/../" in name
            ]
            if violation:
                raise SystemExit(f"{artifact.name} carries foreign members: {sorted(violation)}")
            archive.extractall(unpacked, filter="data")
        yield unpacked / "package"


def verify(reference=None):
    artifact = VENDOR / ARTIFACT
    with read_artifact(artifact) as package:
        metadata = json.loads((package / "package.json").read_text(encoding="utf-8"))
        if metadata["name"] != "acp-kernel" or metadata["version"] != PINNED["version"]:
            raise SystemExit(f"{artifact.name} is not acp-kernel {PINNED['version']}")
        if metadata.get("license") != "MIT":
            raise SystemExit(f"{artifact.name} does not carry the MIT license field")
        if {key for key in metadata.get("exports", {})} != set(EXPORTS):
            raise SystemExit(f"{artifact.name} lost one of the exports {list(EXPORTS)}")
        for key in EXPORTS:
            entry = metadata["exports"][key]["import"].removeprefix("./")
            if not (package / entry).is_file():
                raise SystemExit(f"{artifact.name} declares {key} but does not carry {entry}")
        for name in DOCUMENTS:
            if not (package / name).is_file() or (package / name).stat().st_size == 0:
                raise SystemExit(f"{artifact.name} does not carry {name}")
        built = tree_digest(package / "dist")
        if PINNED["dist_sha256"] and built != PINNED["dist_sha256"]:
            raise SystemExit(f"{artifact.name} dist digest {built} does not match the pinned {PINNED['dist_sha256']}")
        print(f"{artifact.name} sha256 {digest(artifact)}")
        print(f"dist digest {built}")
        if reference is not None:
            expected = reference_digest(Path(reference))
            delivered = reference_digest(package / "dist")
            if expected != delivered:
                raise SystemExit(f"the build under {reference} differs from the artifact: {expected} != {delivered}")
            print(f"reference build at {reference} carries the same modules")
    return artifact


def main():
    parser = argparse.ArgumentParser(description="Build or verify the vendored acp-kernel runtime package")
    commands = parser.add_subparsers(dest="command", required=True)
    build_command = commands.add_parser("build")
    build_command.add_argument("--source", required=True, type=Path, help="the kernel directory of a checkout at the pinned commit")
    build_command.add_argument("--offline", action="store_true", help="install the locked toolchain from the local npm cache only")
    check_command = commands.add_parser("verify")
    check_command.add_argument("--reference", type=Path, help="an independently built kernel dist to compare against")
    reference_command = commands.add_parser("reference", help="mount an independently built kernel dist as an importable package")
    reference_command.add_argument("--dist", required=True, type=Path, help="the kernel dist built from the pinned source")
    reference_command.add_argument("--source", required=True, type=Path, help="the pinned kernel source the dist was built from")
    reference_command.add_argument("--target", required=True, type=Path, help="directory to receive the package root")
    args = parser.parse_args()
    if args.command == "build":
        with tempfile.TemporaryDirectory(prefix="kernel-vendor-") as directory:
            artifact = Path(directory) / ARTIFACT
            built = build(args.source.resolve(), args.offline, artifact)
            print(f"built dist digest {built}")
            published = publish(artifact, built)
        print(f"{published} sha256 {digest(published)}")
    elif args.command == "reference":
        reference(args.dist.resolve(), args.source.resolve(), args.target.resolve())
    else:
        verify(args.reference.resolve() if args.reference else None)


if __name__ == "__main__":
    main()
