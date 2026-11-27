"""Exercise publisher commands with copies of the specified R7, R8, R9 or R10 package and original ledger.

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
    ["--unsampled"],
    ["--review-pair"],
):
    raise SystemExit(
        "Usage: python3 scripts/fixtures/verify-r7-partial-handoff.py /path/to/owner-pilot-v5-{r7,r8,r9,r10} [--unstarted|--unsampled|--review-pair]"
    )
real = Path(sys.argv[1]).resolve(strict=True)
if real.name not in {"owner-pilot-v5-r7", "owner-pilot-v5-r8", "owner-pilot-v5-r9", "owner-pilot-v5-r10", "owner-pilot-v5-r11-selection"}:
    raise ValueError("Expected original R7, R8, R9 or R10 package")
release = real.name.removeprefix("owner-pilot-v5-")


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
    # On R8 use only the retired, immutable archive. The independent ordinary
    # writer is serving the original ledger while this fixture runs.
    archive = real / "postpilot-backup"
    sealed = release == "r8" or (release == "r9" and archive.is_dir())
    original = archive if sealed else Path(old["stateDir"])
    if release in {"r10","r11-selection"}:
        # Never open the production ledger or credential journal for this rehearsal.
        original = root / "synthetic-r10"
        original.mkdir(mode=0o700)
        subprocess.run(["node","--test","--test-timeout=65000","--test-name-pattern",
                        "one independent login renewal","test/prompt-integration.test.mjs"],
                       env={**os.environ,"CINGCING_TEST_R10_HANDOFF_DIR":str(original)},check=True,timeout=90)
        assert load(original/"state.json")["ownerIndependentTrial"]["sourceKey"]=="independent-one"
        sealed=True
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
            assert (sealed or ident(origin) == old["sqliteId"]) and not any(
                Path(str(origin) + e).exists() for e in ["-wal", "-shm", "-journal"]
            )
        b = origin.read_bytes()
        (data / f).write_bytes(b)
        if f.endswith(".sqlite"):
            assert not any(
                Path(str(origin) + e).exists() for e in ["-wal", "-shm", "-journal"]
            )
            assert origin.read_bytes() == b and (
                sealed or ident(origin) == old["sqliteId"]
            )
    sqlid = ident(sql)
    sqlite3.connect(str(sql) + ".owner.sqlite").close()
    state = load(data / "state.json")
    state["ownerPilotLedger"]["ledgerFileId"] = sha(sqlid.encode())
    if release in {"r10","r11-selection"}:
        old["projectId"] = state["ownerIndependentTrial"]["projectId"]
        p = next(p for p in state["projects"] if p["id"]==old["projectId"])
        assert len(state["projects"])==1
        # Core defaults an absent synthetic binding revision to zero. The
        # production publisher expects the stored explicit form.
        p.setdefault("bindingRevision",0)
        old["scopeDigest"] = sha(json.dumps([p["id"],p["appId"],p["ownerId"],
            state["ownerPilotLedger"]["chatId"],p["bindingRevision"]],separators=(",",":")).encode())
        for i in range(8):
            state["projects"].append({**p, "id":f"synthetic-peer-{i}", "appId":f"peer-app-{i}"})
        state["worker"].update(lifecycle="running",startup="complete")
        state["contextService"]={"projectIds":[old["projectId"]]}
    target = old["projectId"]
    active = [a for a in state["projects"] if a["status"] == "active"]
    others = [a for a in active if a["id"] != target]
    assert len(active) == 9
    if release == "r11-selection":
        old["activeProjects"] = [p["id"] for p in active]
        old["connectedAtPrepare"] = old["activeProjects"]
        old["independentR10Operation"] = state["ownerIndependentTrial"]["operationId"]
    other_count = 3 if release == "r11-selection" else 2
    recovering_peer = others[other_count]
    # Use the actual project records, model the reported three online deterministically.
    for a in active:
        a["connectionStatus"] = (
            "connected" if a["id"] == target or a in others[:other_count] else "reconnecting"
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
    if release == "r11-selection":
        old_writer = load(previous_stage/"candidate-writer.json")
        save(previous_stage/"candidate-writer.json", {**old_writer,"startup":"recovering",
            "connections":{"active":9,"connected":0,"unavailable":9,"status":"degraded"}})
    mock = root / "host.mjs"
    mock.write_text(
        r"""
import cp from "node:child_process";
import fs from "node:fs";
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
    const core=JSON.parse(fs.readFileSync(environment.MOCK_CORE,"utf8"));
    const snapshot = {
      ownerPilotStartAvailable:true, ownerIndependentRenewalProjectId:core.ownerPilotLedger.projectId,
      worker:{startup:core.worker.startup,lifecycle:"running",connections:{active:core.projects.length,
        connected:core.projects.filter(p=>p.connectionStatus==="connected").length}},
      projects:core.projects.map(p=>({id:p.id,status:p.status,connectionStatus:p.connectionStatus,
         componentHealth:{transport:{state:p.id===environment.MOCK_UNKNOWN?"unknown":p.connectionStatus,
           capability:p.id===environment.MOCK_UNKNOWN?"unavailable":"available",legacyReady:p.id===environment.MOCK_UNKNOWN,
           generation:p.componentHealth?.transport?.generation??0}}})),
    };
    const result =
      args[0] === "status"
        ? {
            app: { pid: +environment.MOCK_PID },
            runtime: {
              runtimeId: environment.MOCK_RUNTIME,
              appVersion: environment.MOCK_VERSION,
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

    def mock_env():
        env = dict(
            os.environ,
            HOME=str(home),
            MOCK_REPO=str(repo),
            MOCK_CORE=str(data/"state.json"),
            MOCK_PID=str(host),
            MOCK_PACKAGE=str(current_package),
            MOCK_VERSION="1.4.278" if release in {"r8","r9","r10","r11-selection"} else "1.4.267",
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
        return env

    def run(action, stage, *flags, why=None, unknown=None):
        env = mock_env()
        if unknown:
            env["MOCK_UNKNOWN"] = unknown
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
            if why.startswith(("handoff_connections_unrecovered:", "rollback_connections_unrecovered:")):
                assert "Error: " + why in errors.splitlines(), (why, errors)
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
        subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                """import {readFileSync} from 'node:fs';
             import {join} from 'node:path';
             import assert from 'node:assert/strict';
             import {readRecoveredR8, checkRecoveredBaseline} from './scripts/release/recovered-r8.mjs';
             import {assertAtomicPilotStopped} from './scripts/release/owner-pilot-predecessor.mjs';
             const [parent,copy]=process.argv.slice(1);
             const proof=readRecoveredR8(parent), {baseline,restart,operationId}=proof;
             const site={...restart,stage:join(parent,'review-only'),oldRoot:baseline.root,oldWorker:baseline.writerPid,
               oldContext:baseline.contextPid,recoveredR8:{operationId,port:baseline.port},atomicPredecessor:undefined};
             const core=JSON.parse(readFileSync(join(copy,'state.json')));
             const receipt=JSON.parse(readFileSync(join(parent,'r8-restart-278','send-receipt.json')));
             if (!core.messages.some(m=>m.id===receipt.id)) core.messages.push(receipt);
             checkRecoveredBaseline(site,core,proof);
             assertAtomicPilotStopped({...site,stateDir:copy},core);
             assert.throws(()=>assertAtomicPilotStopped({...site,stateDir:copy,recoveredR8:{operationId:'wrong'}},core));
             console.log('Recovered baseline, stale R8 route and original exit receipts verified from archive');""",
                real.parent,
                data,
            ],
            check=True,
            timeout=12,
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
            "atomicPredecessor": None,
            "recoveredR8": {
                "operationId": state["ownerPilotRenewal"]["operationId"],
                "port": 60386,
            },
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
    if release == "r8":
        recovery = real.parent / "r8-restart-278"
        current_package = archives / "r8-restart-278" / "ordinary"
        shutil.copytree(
            recovery / "ordinary",
            current_package,
            ignore=shutil.ignore_patterns(".orca"),
        )
        state["messages"].append(load(recovery / "send-receipt.json"))
        for project in active:
            project["connectionStatus"] = "connected"
        state["worker"]["lifecycle"] = "running"
        state["worker"]["startup"] = "complete"
        write_state()
        # The package and receipt inventory reader is exercised without mocks
        # by --review-pair. Here only remap its path/PID/inode observations
        # to the private host. The writer, receipt, ledger and package checks
        # run in the publisher itself.
        proof = {
            "baseline": {
                **load(recovery / "verified-baseline.json"),
                "root": str(current_package),
                "sqliteId": sqlid,
                "writerPid": worker_pid,
                "contextPid": context_pid,
                "hostPid": host,
                "runtimeId": old["runtimeId"],
                "writerLockInode": (data / "worker.lock").stat().st_ino,
                "ownerSqliteInode": (data / "conversations.sqlite.owner.sqlite")
                .stat()
                .st_ino,
            },
            "restart": {**old, "loaderHash":load(recovery / "restart-site.json")["loaderHash"]},
            "prior": {"pid": 999995, "contextPid": 999996},
            "operationId": state["ownerPilotRenewal"]["operationId"],
        }
        proof_file = root / "fixture-proof.json"
        save(proof_file, proof)
        adapter = root / "receipt-reader.mjs"
        actual = (
            Path.cwd() / "scripts/release/recovered-r8.mjs"
        ).as_uri() + "?original"
        adapter.write_text(
            f"""export * from {json.dumps(actual)};
            import {{readFileSync}} from 'node:fs';
            export function readRecoveredR8() {{return JSON.parse(readFileSync({json.dumps(str(proof_file))}));}}"""
        )
        with mock.open("a") as shim:
            shim.write(
                f"""
import {{registerHooks}} from 'node:module';
               registerHooks({{resolve(specifier,context,next) {{
                 if(specifier === './release/recovered-r8.mjs') return {{url:{json.dumps(adapter.as_uri())},shortCircuit:true}};
                 return next(specifier,context);
               }}}});"""
            )
        run("prepare-after-r8-recovery", next_stage)
    else:
        if release == "r11-selection":
            target_project=next(p for p in active if p["id"]==target)
            target_project["connectionStatus"]="reconnecting"
            write_state()
            run("prepare-after-"+release,next_stage,why="pilot_feishu_unavailable")
            assert not next_stage.exists()
            target_project["connectionStatus"]="connected"
            write_state()
        run("prepare-after-" + release, next_stage)
    site = load_site(next_stage)
    assert len(site["connectedAtPrepare"]) == (9 if release == "r8" else other_count+1)
    run("verify-packages", next_stage)
    # Set up the pre-closure predecessor lifecycle in the copy even if the owner has since ended it.
    route = state["managedRuntimeRoutes"]["activations"][{"r7":1, "r8":2, "r9":3, "r10":4, "r11-selection":4}[release]]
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
    if release == "r7":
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
    recovering_peer["connectionStatus"] = "connected"
    write_state()
    run("verify", next_stage, why="have not all recovered")
    others[0]["connectionStatus"] = "connected"
    write_state()
    run("verify", next_stage)
    recovering_peer["connectionStatus"] = "reconnecting"
    state["worker"]["lifecycle"] = "stopped"
    write_state()  # late drain must not erase verified peer
    phase = "stopped"
    (data / "worker.lock").unlink()

    def retire(stage):
        (stage / "candidate").rename(stage / "retired-pilot-root")
        (stage / "candidate").mkdir()
        shutil.copy(stage / "retired-pilot-root/cli.mjs", stage / "candidate/cli.mjs")

    if release == "r8":
        archive = Path(site["retiredRoot"])
        current_package.rename(archive)
        current_package.mkdir()
        shutil.copy(archive / "cli.mjs", current_package / "cli.mjs")
    else:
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
        if release == "r11-selection":
            state["worker"]["startup"]="recovering"
            write_state()
            run("record-candidate",next_stage,why="Wait for complete recovery")
            first_writer=(next_stage/"candidate-writer.json").read_bytes()
            assert not (next_stage/"candidate-complete.json").exists()
            state["worker"]["startup"]="complete"
            write_state()
        if "--unsampled" not in sys.argv:
            run("record-candidate", next_stage, why="have not all recovered")
            recovering_peer["connectionStatus"] = "connected"
            if release == "r11-selection":
                complete_only = others[4]
                complete_only["connectionStatus"] = "connected"
                write_state()
                required_peer = recovering_peer["id"]
                run("record-candidate", next_stage, unknown=required_peer,
                    why="handoff_connections_unrecovered: required connections have not all recovered: " + required_peer)
            write_state()
            assert not (next_stage/"candidate-complete.json").exists()
            run("record-candidate", next_stage)
            complete=load(next_stage/"candidate-complete.json")
            assert set(complete["connected"]) == {p["id"] for p in active if p["connectionStatus"]=="connected"}
            recovering_peer["connectionStatus"] = "reconnecting"
            if release == "r11-selection":
                complete_only["connectionStatus"]="reconnecting"
            write_state()
            run("record-candidate", next_stage, why="have not all recovered")
            assert load(next_stage/"candidate-complete.json") == complete
            if release == "r11-selection":
                assert (next_stage/"candidate-writer.json").read_bytes()==first_writer
                subprocess.run(["node","--import",mock,"scripts/fixtures/check-r11-daily-guard.mjs",
                                next_stage,previous_stage,root],env=mock_env(),check=True,timeout=20)
                target_project["connectionStatus"]="reconnecting"
                for peer in others[-3:]:
                    peer["connectionStatus"]="connected"
                write_state()
                run("observe-before-rollback",next_stage)
                sample=json.loads((next_stage/"rollback-connections.jsonl").read_text().splitlines()[-1])
                assert set(sample["connected"]) == {p["id"] for p in others[:3]+others[-3:]}
                assert not sample["unknown"]
                for peer in others[-3:]:
                    peer["connectionStatus"]="reconnecting"
                write_state()
        phase = "stopped"
        (data / "worker.lock").unlink()
    retire(next_stage)
    run("seal-rollback", next_stage)
    state["worker"]["lifecycle"] = "running"
    write_state()
    if release == "r11-selection":
        target_project["connectionStatus"]="connected"
        write_state()
        protected = set(site["connectedAtPrepare"]+[recovering_peer["id"]])
        attempted = "--unstarted" not in sys.argv
        sampled = attempted and "--unsampled" not in sys.argv
        if attempted:
            protected.update(p["id"] for p in others[4:])
        def missing_error(ids):
            return "rollback_connections_unrecovered: required connections have not all recovered: " + ", ".join(sorted(ids))
        missing = protected - {p["id"] for p in active if p["connectionStatus"]=="connected"}
        run("reconcile",next_stage,why=missing_error(missing))
        for peer in active:
            if peer["id"] in protected:
                peer["connectionStatus"]="connected"
        write_state()
        run("reconcile",next_stage,unknown=recovering_peer["id"],why=missing_error([recovering_peer["id"]]))
        recovered=json.loads(run("reconcile",next_stage))
        assert recovered["connectionRecovery"] == {"attempted":attempted,"completed":sampled,"sampled":sampled,"protectedIds":sorted(protected)}
    else:
        run("reconcile", next_stage, why="have not all recovered")
        recovering_peer["connectionStatus"] = "connected"
        write_state()
        recovered = json.loads(run("reconcile", next_stage))
    assert recovered["sameFile"] and recovered["sourceIdsPreserved"]
    assert ident(sql) == sqlid and not (data / "worker.lock").exists()
    print(
        "Protected connections recovered and ledger identity retained; temporary data removed on exit",
        flush=True,
    )
