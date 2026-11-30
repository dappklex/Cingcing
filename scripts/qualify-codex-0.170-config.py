"""Local 0.170 startup/config probe. It never sends account, auth or turn RPCs."""

import hashlib
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import tempfile
import time


NATIVE = Path(
    "/opt/homebrew/lib/node_modules/@openai/codex/node_modules/"
    "@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"
)
SHA256 = "9248cfeebec9b4cc3034d5114caab10fbf426cbfa79dba410c5fa1b72762abd6"
SOURCE = b"29eb79e9866b3262a777fdf8195c1b9e63684c91"
CONFIG = {
    "cli_auth_credentials_store": "ephemeral",
    "forced_login_method": "chatgpt",
    "model_provider": "openai",
}


def verify_binary():
    if NATIVE.resolve(strict=True) != NATIVE:
        raise RuntimeError("native executable path differs from its pin")
    with NATIVE.open("rb") as binary:
        if hashlib.file_digest(binary, "sha256").hexdigest() != SHA256:
            raise RuntimeError("native executable digest differs from its pin")
        binary.seek(0)
        overlap = b""
        matches = 0
        while chunk := binary.read(1 << 20):
            data = overlap + chunk
            matches += data.count(SOURCE)
            overlap = data[-(len(SOURCE) - 1):]
        if matches != 1:
            raise RuntimeError("native executable source pin differs")


def probe(process, scratch_home, scratch_cwd):
    started = time.monotonic()
    pending = b""
    total_bytes = 0
    evidence = {}
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ, "stdout")
        selector.register(process.stderr, selectors.EVENT_READ, "stderr")

        def send(method, request_id=None, params=None):
            frame = {"method": method}
            if request_id is not None:
                frame["id"] = request_id
            if params is not None:
                frame["params"] = params
            process.stdin.write(json.dumps(frame).encode() + b"\n")
            process.stdin.flush()

        def reply(request_id):
            nonlocal pending, total_bytes
            deadline = min(started + 15, time.monotonic() + 4)
            while time.monotonic() < deadline:
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    frame = json.loads(line)
                    if "id" not in frame:
                        continue
                    if frame["id"] != request_id or "error" in frame:
                        raise RuntimeError(f"local configuration RPC {request_id} failed")
                    return frame["result"]
                for key, _ in selector.select(max(0, deadline - time.monotonic())):
                    chunk = os.read(key.fd, 65536)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        if key.data == "stdout":
                            raise RuntimeError("stdio closed before local configuration reply")
                        continue
                    total_bytes += len(chunk)
                    if total_bytes > 524288:
                        raise RuntimeError("local configuration probe output limit")
                    if key.data == "stdout":
                        pending += chunk
            raise TimeoutError("local configuration reply timed out")

        send("initialize", 1, {
            "clientInfo": {"name": "cingcing-offline-config", "version": "0"},
            "capabilities": {"experimentalApi": False, "requestAttestation": False},
        })
        initialized = reply(1)
        if initialized.get("codexHome") != str(scratch_home):
            raise RuntimeError("app-server did not confirm its private home")
        evidence["privateHomeConfirmed"] = True
        send("initialized")
        send("config/read", 2, {"cwd": str(scratch_cwd), "includeLayers": False})
        observed = reply(2)["config"]
        evidence["config"] = {name: observed.get(name) for name in CONFIG}
        if evidence["config"] != CONFIG:
            raise RuntimeError("effective startup config differs from the selected mode")
        send("configRequirements/read", 3)
        requirements = reply(3)["requirements"]
        evidence["requirements"] = {
            name: requirements[name] for name in (
                "cliAuthCredentialsStore", "allowedLoginMethods",
                "allowedSandboxModes", "allowedApprovalPolicies",
            )
        }
        if (
            requirements["cliAuthCredentialsStore"] not in (None, "ephemeral")
            or requirements["allowedLoginMethods"] != ["chatgpt"]
            or (
                requirements["allowedSandboxModes"] is not None
                and "read-only" not in requirements["allowedSandboxModes"]
            )
            or (
                requirements["allowedApprovalPolicies"] is not None
                and "never" not in requirements["allowedApprovalPolicies"]
            )
        ):
            raise RuntimeError("configuration requirements differ from the selected mode")
    return evidence


def stop(process):
    process.stdin.close()
    try:
        return process.wait(timeout=6)
    except subprocess.TimeoutExpired:
        process.terminate()
        try:
            return process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            return process.wait(timeout=2)
    finally:
        process.stdout.close()
        process.stderr.close()


def main():
    verify_binary()
    root = Path(tempfile.mkdtemp(prefix="cingcing-0170-config-proof-")).resolve()
    process = None
    try:
        scratch_home, scratch_cwd, scratch_tmp = (root / name for name in ("home", "cwd", "tmp"))
        for directory in (scratch_home, scratch_cwd, scratch_tmp):
            directory.mkdir(mode=0o700)
        flags = [f'{name}="{value}"' for name, value in CONFIG.items()]
        config = scratch_home / "config.toml"
        config.write_text("\n".join(flags) + "\n")
        config.chmod(0o600)
        sandbox = (
            "(version 1)(allow default)(deny network*)(deny file-write*)"
            f"(allow file-write* (subpath {json.dumps(str(root), ensure_ascii=False)}))"
            f"(deny file-read* (subpath {json.dumps(str(Path.home()), ensure_ascii=False)}))"
        )
        native = ["/usr/bin/sandbox-exec", "-p", sandbox, str(NATIVE)]
        env = {
            "HOME": str(scratch_home),
            "CODEX_HOME": str(scratch_home),
            "TMPDIR": str(scratch_tmp),
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
        }
        version = subprocess.run(
            [*native, "--version"], cwd=scratch_cwd, env=env,
            capture_output=True, timeout=6, check=True,
        )
        if version.stdout.strip() != b"codex-cli 0.170.0":
            raise RuntimeError("native executable version differs from its pin")
        args = [arg for flag in flags for arg in ("-c", flag)]
        process = subprocess.Popen(
            [*native, *args, "app-server", "--listen", "stdio://", "--strict-config"],
            cwd=scratch_cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            evidence = probe(process, scratch_home, scratch_cwd)
        finally:
            status = stop(process)
        if status != 0:
            raise RuntimeError("configuration probe exit unconfirmed")
        evidence["exit"] = status
        evidence["observedAuthPaths"] = {
            name: os.path.lexists(scratch_home / name)
            for name in ("auth.json", "auth.lock", "auth.json.lock")
        }
        if any(evidence["observedAuthPaths"].values()):
            raise RuntimeError("configuration probe produced an unexpected auth path")
        print(json.dumps(evidence, sort_keys=True))
    finally:
        if process is None or process.poll() is not None:
            shutil.rmtree(root)


if __name__ == "__main__":
    main()
