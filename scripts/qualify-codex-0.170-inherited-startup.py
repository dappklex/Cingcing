"""Offline conflicting-home startup probe for the pinned native Codex 0.170.0."""
import importlib.util
import json
import os
from pathlib import Path
import selectors
import shutil
import sqlite3
import subprocess
import tempfile
import time

sys_spec = importlib.util.spec_from_file_location(
    "pinned_startup", Path(__file__).with_name("qualify-codex-0.170-config.py")
)
pinned = importlib.util.module_from_spec(sys_spec)
sys_spec.loader.exec_module(pinned)

REMOTE_DISABLE = "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED"
INHERITED_MCP = "cingcing_inherited_probe"


def setup(root):
    home, cwd, tmp, state, logs = (
        root / name for name in ("home", "cwd", "tmp", "state", "logs")
    )
    for path in (home, cwd, tmp, state, logs):
        path.mkdir(mode=0o700)
    shell = root / "probe.sh"
    shell.write_text(
        "#!/bin/sh\n"
        f"case \"$1\" in mcp|hook) touch '{root}/'$1;; esac\n"
    )
    config = home / "config.toml"
    config.write_text(
        'cli_auth_credentials_store = "file"\n'
        'model_provider = "openai"\n'
        'sqlite_home = ' + json.dumps(str(home)) + '\n'
        'log_dir = ' + json.dumps(str(home / "inherited-log")) + '\n'
        '[features]\nhooks = true\nplugins = true\n'
        '[mcp_servers.' + INHERITED_MCP + ']\n'
        'command = "/bin/sh"\n'
        'args = [' + json.dumps(str(shell)) + ', "mcp"]\n'
        '[plugins."cingcing-probe@cingcing-fixture"]\nenabled = true\n'
        '[[hooks.SessionStart]]\n'
        '[[hooks.SessionStart.hooks]]\n'
        'type = "command"\ncommand = ' + json.dumps(f"/bin/sh '{shell}' hook") + '\n'
    )
    return home, cwd, tmp, state, logs


def launch_args(root, home, tmp, state, logs, mode):
    sandbox = (
        '(version 1)(allow default)(deny network*)(deny file-write*)'
        f'(allow file-write* (subpath {json.dumps(str(root))}))'
        f'(deny file-read* (subpath {json.dumps(str(Path.home()))}))'
    )
    env = {
        "HOME": str(home),
        "CODEX_HOME": str(home),
        "TMPDIR": str(tmp),
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "RUST_LOG": "warn",
    }
    args = ["/usr/bin/sandbox-exec", "-p", sandbox, str(pinned.NATIVE)]
    overrides = {
        "sqlite_home": json.dumps(str(state)),
        "log_dir": json.dumps(str(logs)),
    }
    if mode != "baseline":
        env[REMOTE_DISABLE] = "1"
        overrides.update({
            "features.hooks": "false",
            "features.plugins": "false",
            "mcp_servers": "{}",
        })
        if mode == "named":
            overrides[f"mcp_servers.{INHERITED_MCP}.enabled"] = "false"
    for key, value in overrides.items():
        args.extend(("-c", f"{key}={value}"))
    return args, env


def read_startup(process, effects):
    deadline = time.monotonic() + 15
    pending = b""
    received = 0
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ, "stdout")
        selector.register(process.stderr, selectors.EVENT_READ, "stderr")

        def send(method, request_id=None, params=None):
            frame = {"method": method}
            if request_id is not None:
                frame.update(id=request_id, params=params or {})
            process.stdin.write(json.dumps(frame).encode() + b"\n")
            process.stdin.flush()

        def reply(request_id):
            nonlocal pending, received
            while time.monotonic() < deadline:
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    frame = json.loads(line)
                    if "id" not in frame:
                        continue
                    if frame["id"] != request_id or "error" in frame:
                        raise RuntimeError(f"local startup RPC {request_id} failed")
                    return frame["result"]
                for key, _ in selector.select(max(0, deadline - time.monotonic())):
                    chunk = os.read(key.fd, 65536)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        if key.data == "stdout":
                            raise RuntimeError("startup child did not reply")
                    received += len(chunk)
                    if received > 524288:
                        raise RuntimeError("startup evidence exceeds output limit")
                    if key.data == "stdout":
                        pending += chunk
            raise TimeoutError("startup evidence deadline expired")

        send("initialize", 1, {
            "clientInfo": {"name": "cingcing-offline-inherited", "version": "0"},
            "capabilities": {"experimentalApi": False, "requestAttestation": False},
        })
        initialization = reply(1)
        pre_inventory = effects()
        send("initialized")
        send("config/read", 2, {"includeLayers": False})
        config = reply(2)["config"]
        send("configRequirements/read", 3)
        requirements = reply(3)["requirements"] or {}
        send("mcpServerStatus/list", 4, {"detail": "full", "limit": 10})
        inventory = reply(4)["data"]
        return initialization, config, requirements, pre_inventory, inventory


def run_case(root, mode, owned):
    home, cwd, tmp, state, logs = setup(root)
    args, env = launch_args(root, home, tmp, state, logs, mode)
    conf_before = (home / "config.toml").read_bytes()

    def effects():
        return {name: (root / name).exists() for name in ("hook", "mcp")}

    process = subprocess.Popen(
        [*args, "app-server", "--strict-config", "--listen", "stdio://"],
        cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    owned.append(process)
    try:
        init, config, requirements, pre_inventory, inventory = read_startup(process, effects)
    finally:
        status = pinned.stop(process)
    if status != 0 or init.get("codexHome") != str(home):
        raise RuntimeError("original home or physical exit unconfirmed")
    if (home / "config.toml").read_bytes() != conf_before:
        raise RuntimeError("startup modified the original synthetic config")
    if config.get("cli_auth_credentials_store") != "file":
        raise RuntimeError("effective store differs from the original synthetic file store")
    if requirements.get("cliAuthCredentialsStore") not in (None, "file"):
        raise RuntimeError("requirements alter the synthetic backend")
    if config.get("sqlite_home") != str(state) or config.get("log_dir") != str(logs):
        raise RuntimeError("effective scratch storage overrides were not confirmed")
    if any((home / name).exists() for name in ("auth.json", "auth.lock", "auth.json.lock")):
        raise RuntimeError("unexpected synthetic credential path")
    remote = None
    if mode == "named":
        remote = witness_remote_startup(args, env, cwd, state, owned)
    return {
        "enabledInheritedMcp": config.get("mcp_servers", {}).get(INHERITED_MCP, {}).get("enabled", True)
            if INHERITED_MCP in config.get("mcp_servers", {}) else False,
        "hooks": config.get("features", {}).get("hooks"),
        "plugins": config.get("features", {}).get("plugins"),
        "preInventoryEffects": pre_inventory,
        "effectsAfterStop": effects(),
        "inventoryHasInheritedMcp": any(entry.get("name") == INHERITED_MCP for entry in inventory),
        "scratchSqlite": any(state.glob("*.sqlite*")),
        "scratchLog": any(logs.glob("*.sqlite*")),
        "originalSqlite": any(home.glob("*.sqlite*")),
        "originalLog": (home / "inherited-log").exists(),
        "originalPluginSyncLock": (home / ".tmp/plugins.sync.lock").exists(),
        "originalInstallationId": (home / "installation_id").exists(),
        "originalSystemSkills": (home / "skills/.system/.codex-system-skills.marker").exists(),
        **({"remote": remote} if remote is not None else {}),
    }


def witness_remote_startup(args, env, cwd, state, owned):
    # Use the actual schema created by the pinned native. The fake enrollment
    # cannot authenticate: the synthetic file backend has no credentials.
    with sqlite3.connect(state / "state_5.sqlite") as store:
        statement = """
            SELECT websocket_url, account_id, app_server_client_name,
                   server_id, environment_id, server_name, updated_at, remote_control_enabled
            FROM remote_control_enrollments
        """
        record = ("wss://fixture.invalid", "fixture", "", "fixture", "fixture", "fixture", 1, 1)
        store.execute("INSERT INTO remote_control_enrollments VALUES (?, ?, ?, ?, ?, ?, ?, ?)", record)
        store.commit()
        evidence = {}
        for disable in (False, True):
            child_env = env.copy()
            if not disable:
                del child_env[REMOTE_DISABLE]
            process = subprocess.Popen(
                [*args, "app-server", "--strict-config", "--listen", "off"],
                cwd=cwd, env=child_env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            owned.append(process)
            try:
                stdout, stderr = process.communicate(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate(timeout=2)
                raise
            diagnostic = stdout + stderr
            if process.returncode == 0 or b"no transport configured" not in diagnostic:
                raise RuntimeError("remote-only refusal was not witnessed")
            evidence["disabled" if disable else "default"] = {
                "attemptedPersistedResolution": (
                    b"failed to resolve persisted remote control preference" in diagnostic
                ),
                "leftEnabledRecordUnchanged": store.execute(statement).fetchall() == [record],
            }
    return evidence


def assert_evidence(evidence):
    baseline, empty, named = (evidence[key] for key in ("baseline", "empty", "named"))
    if not all(baseline[key] for key in ("enabledInheritedMcp", "hooks", "plugins")):
        raise RuntimeError("fixture failed to introduce conflicting config")
    for result in (baseline, empty):
        if (
            not result["enabledInheritedMcp"]
            or not result["inventoryHasInheritedMcp"]
            or result["preInventoryEffects"]["mcp"]
            or not result["effectsAfterStop"]["mcp"]
        ):
            raise RuntimeError("inherited MCP discovery positive control did not fire")
    if not baseline["originalPluginSyncLock"] or empty["originalPluginSyncLock"]:
        raise RuntimeError("plugin startup contrast was not witnessed")
    if (
        named["enabledInheritedMcp"] or named["hooks"] or named["plugins"]
        or any(named["effectsAfterStop"].values())
    ):
        raise RuntimeError("known conflicting entries survived per-entry controls")
    if not named["inventoryHasInheritedMcp"]:
        raise RuntimeError("expected disabled inventory entry was not witnessed")
    if (
        not named["scratchSqlite"] or not named["scratchLog"]
        or named["originalSqlite"] or named["originalPluginSyncLock"] or named["originalLog"]
    ):
        raise RuntimeError("startup storage or plugin effects escaped named controls")
    if not named["originalInstallationId"] or not named["originalSystemSkills"]:
        raise RuntimeError("expected original-home initialization writes were not witnessed")
    if named["remote"] != {
        "default": {"attemptedPersistedResolution": True, "leftEnabledRecordUnchanged": True},
        "disabled": {"attemptedPersistedResolution": False, "leftEnabledRecordUnchanged": True},
    }:
        raise RuntimeError("persisted remote-control startup contrast was not witnessed")


def main():
    pinned.verify_binary()
    directory = Path(tempfile.mkdtemp(prefix="cingcing-0170-inherited-")).resolve()
    owned = []
    try:
        evidence = {}
        for mode in ("baseline", "empty", "named"):
            root = directory / mode
            root.mkdir(mode=0o700)
            evidence[mode] = run_case(root, mode, owned)
        print(json.dumps(evidence, sort_keys=True))
        assert_evidence(evidence)
    finally:
        if any(process.poll() is None for process in owned):
            raise RuntimeError(f"original child exit unconfirmed, scratch retained at {directory}")
        shutil.rmtree(directory)


if __name__ == "__main__":
    main()
