"""Exercise publisher commands with copies of the specified R7 or R8 package and original ledger.

Run from a clean repository with the original release directory and optional --unstarted.
The synthetic host redirects publisher inspection and writer observations into a
private temporary directory. The test never loads either generated plugin.
"""

import hashlib
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

if len(sys.argv) not in (2, 3) or sys.argv[2:] not in (
    [],
    ["--unstarted"],
    ["--review-pair"],
):
    raise SystemExit(
        "Usage: python3 scripts/fixtures/verify-r7-partial-handoff.py /path/to/owner-pilot-v5-r7-or-r8 [--unstarted|--review-pair]"
    )
real = Path(sys.argv[1]).resolve(strict=True)
if real.name not in {"owner-pilot-v5-r7", "owner-pilot-v5-r8"}:
    raise ValueError("Expected original R7 or R8 package")
release = real.name.rsplit("-", 1)[1]


def stop(signum, frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGTERM, stop)


def load(path):
    return json.loads(path.read_bytes())


def save(p, obj):
    p.write_text(json.dumps(obj))


def sha(b):
    return hashlib.sha256(b).hexdigest()


def ident(p):
    return subprocess.check_output(
        [
            "node",
            "-e",
            "const s=require('fs').lstatSync(process.argv[1],{bigint:true});console.log([s.dev,s.ino,s.birthtimeNs].join('/'))",
            p,
        ],
        timeout=5,
        text=True,
    ).strip()


with tempfile.TemporaryDirectory(prefix="r7-partial-") as temporary:
    root = Path(temporary).resolve()
    home = root / "home"
    data = home / ".local/share/cingcing"
    profile = home / "Library/Application Support/orca"
    repo = root / "repo"
    archives = repo / ".superpowers/releases"
    previous_stage = archives / real.name
    next_stage = archives / "next-fixture"
    data.mkdir(parents=True)
    (profile / "plugins-data").mkdir(parents=True)
    previous_stage.mkdir(parents=True)

    def load_site(stage):
        return load(stage / "site.json")

    old = load_site(real)
    if release == "r8":
        # Build the post-verification failure using the local owner and provider fixtures.
        # R8 may be in live writer recovery; do not open its state directory.
        original = root / "synthetic-r8"
        original.mkdir()
        subprocess.run(
            [
                "timeout",
                "-k",
                "4",
                "90",
                "node",
                "--test",
                "--test-name-pattern=renew-after-open",
                "test/prompt-integration.test.mjs",
            ],
            env={**os.environ, "CINGCING_R8_HANDOFF_FIXTURE": str(original)},
            check=True,
            timeout=100,
        )
        save(original / "credential-intents.json", {"version": 1, "keys": {}})
    else:
        original = Path(old["stateDir"])
    sql = data / "conversations.sqlite"
    for sub in ["candidate", "rollback"]:
        shutil.copytree(
            (
                real / "retired-pilot-root"
                if sub == "candidate" and (real / "retired-pilot-root").exists()
                else real / sub
            ),
            previous_stage / sub,
            ignore=shutil.ignore_patterns(".orca"),
        )
    shutil.copy(real / "artifacts.json", previous_stage / "artifacts.json")
    for f in ["conversations.sqlite", "state.json", "credential-intents.json"]:
        origin = original / f
        if f.endswith(".sqlite"):
            assert (release == "r8" or ident(origin) == old["sqliteId"]) and not any(
                Path(str(origin) + e).exists() for e in ["-wal", "-shm", "-journal"]
            )
        b = origin.read_bytes()
        (data / f).write_bytes(b)
        if f.endswith(".sqlite"):
            assert not any(
                Path(str(origin) + e).exists() for e in ["-wal", "-shm", "-journal"]
            )
            assert origin.read_bytes() == b and (
                release == "r8" or ident(origin) == old["sqliteId"]
            )
    sqlid = ident(sql)
    sqlite3.connect(str(sql) + ".owner.sqlite").close()
    state = load(data / "state.json")
    state["ownerPilotLedger"]["ledgerFileId"] = sha(sqlid.encode())
    if release == "r8":
        anchor = state["ownerPilotLedger"]
        old["projectId"] = anchor["projectId"]
        old["scopeDigest"] = sha(
            json.dumps(
                [
                    anchor[k]
                    for k in [
                        "projectId",
                        "appId",
                        "ownerId",
                        "chatId",
                        "bindingRevision",
                    ]
                ],
                separators=(",", ":"),
            ).encode()
        )
        project = next(p for p in state["projects"] if p["id"] == old["projectId"])
        project["bindingRevision"] = anchor["bindingRevision"]
        state["contextService"] = {"projectIds": [project["id"]]}
        state["worker"] = {"lifecycle": "running", "startup": "complete"}
        state["projects"].extend(
            {**project, "id": f"other-project-{i}"} for i in range(8)
        )
    target = old["projectId"]
    active = [a for a in state["projects"] if a["status"] == "active"]
    others = [a for a in active if a["id"] != target]
    assert len(active) == 9
    # Use the actual project records, model the reported three online deterministically.
    for a in active:
        a["connectionStatus"] = (
            "connected" if a["id"] == target or a in others[:2] else "reconnecting"
        )

    def write_state():
        save(data / "state.json", state)

    write_state()
    worker_pid = 999998
    context_pid = 999997
    host = os.getpid()
    (data / "worker.lock").write_text(str(worker_pid))
    audit = [
        dict(
            actor="plugin:local.cingcing",
            method="secrets.set",
            summary="fixture",
            outcome=x,
        )
        for x in ["attempt", "ok"]
    ]
    (profile / "plugins-data/audit.log").write_text("\n".join(map(json.dumps, audit)))
    retired = root / "previous-retired"
    retired.mkdir()
    old.update(
        stage=str(previous_stage),
        hostPid=host,
        hostProfile=str(profile),
        home=str(home),
        stateDir=str(data),
        oldRoot=str(root / "prior-root"),
        retiredRoot=str(retired),
        oldRootId=ident(retired),
        stateDirId=ident(data),
        sqliteId=sqlid,
        candidate=str(previous_stage / "candidate"),
        candidateId=ident(previous_stage / "candidate"),
        retiredCandidate=str(previous_stage / "retired-pilot-root"),
        fallback=str(previous_stage / "rollback"),
        oldWorker=worker_pid,
        oldContext=context_pid,
        backup=str(previous_stage / "stopped-backup"),
    )
    # Model the already-retired R5 with an unused owner port.
    old["atomicPredecessor"] = {"stage": str(root / "r5"), "ports": [55001]}
    old["hostProcess"] = subprocess.check_output(
        ["/bin/ps", "-ww", "-p", str(host), "-o", "ppid=,lstart=,command="],
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        text=True,
    ).strip()
    save(previous_stage / "site.json", old)

    def record_writer(stage):
        save(stage / "candidate-attempt.json", dict(pid=worker_pid, hostPid=host))
        save(
            stage / "candidate-writer.json",
            dict(
                stage=str(stage), pid=worker_pid, contextPid=context_pid, sqliteId=sqlid
            ),
        )

    record_writer(previous_stage)
    mock = root / "host.mjs"
    mock.write_text(
        r"""
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const original = cp.execFileSync,
  environment = process.env,
  registration = {
    pluginKey: "local.cingcing",
    isDev: true,
    status: "running",
    needsReconsent: false,
  };
cp.execFileSync = (exe, args, ...rest) => {
  if (exe === "git" && args[0] === "worktree")
    return "worktree " + environment.MOCK_REPO + "\n";
  if (exe === "/Applications/Orca.app/Contents/Resources/bin/orca") {
    const snapshot = {
      ownerPilotStartAvailable: true,
      worker: { startup: "complete" },
    };
    const result =
      args[0] === "status"
        ? {
            app: { pid: +environment.MOCK_PID },
            runtime: {
              runtimeId: environment.MOCK_RUNTIME,
              appVersion: "1.4.267",
            },
          }
        : args[1] === "list"
          ? {
              plugins:
                environment.MOCK_PHASE === "running" ? [registration] : [],
            }
          : { result: snapshot };
    return JSON.stringify({ ok: true, result });
  }
  if (exe === "/bin/ps" && args.includes("-axo"))
    return (
      "999997 999998 node " + environment.MOCK_PACKAGE + "/context-worker.mjs"
    );
  if (exe === "/bin/ps" && args[2] === "999998")
    return environment.MOCK_PID + " fixture " + environment.MOCK_LOADER;
  if (exe === "/bin/ps" && args[2] === "999997")
    return "999998 fixture " + environment.MOCK_PACKAGE + "/context-worker.mjs";
  if (exe === "/usr/sbin/lsof")
    return environment.MOCK_PHASE === "running"
      ? args[1].startsWith("-iTCP")
        ? "p999998\nn127.0.0.1:" + args[1].split(":")[1]
        : "p999997\nau"
      : "";
  return original(exe, args, ...rest);
};
syncBuiltinESMExports();
"""
    )
    phase = "running"
    current_package = previous_stage / "candidate"

    def run(action, stage, *flags, why=None):
        env = dict(
            os.environ,
            HOME=str(home),
            MOCK_REPO=str(repo),
            MOCK_PID=str(host),
            MOCK_PACKAGE=str(current_package),
            MOCK_RUNTIME=old["runtimeId"],
            MOCK_PHASE=phase,
        )
        env["MOCK_LOADER"] = subprocess.check_output(
            [
                "node",
                "--input-type=module",
                "-e",
                "import{loader}from'./scripts/release/owner-pilot-site.mjs';console.log(loader)",
            ],
            text=True,
            timeout=4,
        ).strip()
        process = subprocess.Popen(
            [
                "node",
                "--import",
                mock,
                "scripts/stage-owner-pilot.mjs",
                action,
                stage,
                *flags,
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            output, errors = process.communicate(timeout=45)
        except BaseException:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
            raise
        if why:
            assert process.returncode and why in errors, (action, why, errors[-1100:])
            print(action, "refused:", why, flush=True)
        else:
            if process.returncode:
                raise RuntimeError(action + " " + errors[-1500:])
            print(action, "passed", flush=True)
            return output

    if "--review-pair" in sys.argv:
        # Packaging-only review. No live site attestation, writer or load receipt is issued.
        assert release == "r8"
        assert (
            sha((previous_stage / "artifacts.json").read_bytes())
            == "5c590773feb9510d62a968c6e6602209771f0c4b2e806c6f0cc143d20074ed65"
        )
        run("verify-packages", previous_stage)
        next_stage.mkdir()
        candidate, rollback = next_stage / "candidate", next_stage / "rollback"
        subprocess.run(
            ["node", "scripts/build.mjs"],
            env={**os.environ, "CINGCING_BUILD_DIR": str(rollback)},
            check=True,
            timeout=45,
        )
        shutil.copytree(rollback, candidate)
        site = {
            **old,
            "stage": str(next_stage),
            "candidate": str(candidate),
            "fallback": str(rollback),
            "candidateId": ident(candidate),
            "atomicPredecessor": {"release": release, "stage": str(previous_stage)},
            "retiredCandidate": str(next_stage / "retired-pilot-root"),
            "activeProjects": [p["id"] for p in active],
            "connectedAtPrepare": [
                p["id"] for p in active if p["connectionStatus"] == "connected"
            ],
        }
        save(next_stage / "site.json", site)
        subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                """import {readFileSync} from 'node:fs';
               import {bundleOwnerPair} from './scripts/release/bundle-owner-pair.mjs';
               await bundleOwnerPair(process.cwd(),JSON.parse(readFileSync(process.argv[1])));""",
                next_stage / "site.json",
            ],
            check=True,
            timeout=45,
        )
        save(
            next_stage / "artifacts.json",
            {
                folder.name: {
                    file.relative_to(folder).as_posix(): sha(file.read_bytes())
                    for file in folder.rglob("*")
                    if file.is_file()
                }
                for folder in (candidate, rollback)
            },
        )
        run("verify-packages", next_stage)
        for folder in (candidate, rollback):
            subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "-e",
                    """import assert from 'node:assert/strict'; import {pathToFileURL} from 'node:url';
                   const entry=await import(pathToFileURL(process.argv[1]));
                   await assert.rejects(entry.default({}), /Unexpected .*loader/);""",
                    folder / "main.mjs",
                ],
                env={**os.environ, "HOME": str(home)},
                check=True,
                timeout=15,
            )
        print(
            "Both review entries verified and refused a non-Orca loader; no cutover receipt created"
        )
        sys.exit(0)
    run("prepare-after-" + release, next_stage)
    site = load_site(next_stage)
    assert len(site["connectedAtPrepare"]) == 3
    run("verify-packages", next_stage)
    # Set up the pre-closure predecessor lifecycle in the copy even if the owner has since ended it.
    route = state["managedRuntimeRoutes"]["activations"][2 if release == "r8" else 1]
    route.update(state="enabled", code="enabled")
    with sqlite3.connect(sql) as c:
        c.execute(
            "DELETE FROM managed_enrollment_lifecycle WHERE enrollment=?",
            (route["enrollmentId"],),
        )
    c.close()
    write_state()
    run("verify", next_stage, why="unconfirmed")
    # Model the old Main's acknowledged end only inside this disposable copy.
    route.update(state="blocked", code="closed")
    c = sqlite3.connect(sql)
    c.execute(
        "INSERT INTO managed_enrollment_lifecycle VALUES(?,'revoked','revoked')",
        (route["enrollmentId"],),
    )
    c.commit()
    c.close()
    write_state()
    run("verify", next_stage)
    others[0]["connectionStatus"] = "reconnecting"
    others[2]["connectionStatus"] = "connected"
    write_state()
    run("verify", next_stage, why="have not all recovered")
    others[0]["connectionStatus"] = "connected"
    write_state()
    run("verify", next_stage)
    others[2]["connectionStatus"] = "reconnecting"
    state["worker"]["lifecycle"] = "stopped"
    write_state()  # late drain must not erase verified peer
    phase = "stopped"
    (data / "worker.lock").unlink()

    def retire(stage):
        (stage / "candidate").rename(stage / "retired-pilot-root")
        (stage / "candidate").mkdir()
        shutil.copy(stage / "retired-pilot-root/cli.mjs", stage / "candidate/cli.mjs")

    retire(previous_stage)
    (data / "worker.lock").write_text(str(worker_pid))
    run("seal-rollback", previous_stage, why="Legacy writer lock still present")
    (data / "worker.lock").unlink()
    run("seal-rollback", previous_stage)
    run(
        "seal",
        next_stage,
        "--stable-administrator-inputs",
        "--no-independent-config-server",
    )
    if "--unstarted" not in sys.argv:
        # Simulate candidate writer registration; verify reading its real stopped backup.
        phase = "running"
        state["worker"]["lifecycle"] = "running"
        write_state()
        current_package = next_stage / "candidate"
        (data / "worker.lock").write_text(str(worker_pid))
        save(next_stage / "candidate-attempt.json", dict(pid=worker_pid, hostPid=host))
        run("record-candidate", next_stage, why="have not all recovered")
        others[2]["connectionStatus"] = "connected"
        write_state()
        run("record-candidate", next_stage)
        others[2]["connectionStatus"] = "reconnecting"
        write_state()
        run("record-candidate", next_stage, why="have not all recovered")
        phase = "stopped"
        (data / "worker.lock").unlink()
    retire(next_stage)
    run("seal-rollback", next_stage)
    state["worker"]["lifecycle"] = "running"
    write_state()
    run("reconcile", next_stage, why="have not all recovered")
    others[2]["connectionStatus"] = "connected"
    write_state()
    recovered = json.loads(run("reconcile", next_stage))
    assert recovered["sameFile"] and recovered["sourceIdsPreserved"]
    assert ident(sql) == sqlid and not (data / "worker.lock").exists()
    print(
        "4/9 recovered and ledger identity retained; temporary data removed on exit",
        flush=True,
    )
