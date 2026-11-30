"""Private subprocess of the original Main's Codex metadata observer."""
import contextlib
import hashlib
import json
import os
import platform
import re
import select
import selectors
import shlex
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path


class Refusal(Exception):
    pass


def need(condition, code):
    if not condition:
        raise Refusal("OWNER_ACCOUNT_" + code)


def command(*args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True, timeout=5, check=True).stdout


def select_release(digest, releases):
    matches = [release for release in releases if release["sha256"] == digest]
    need(len(matches) == 1, "PUBLISHER_UNQUALIFIED")
    return matches[0]


def matches_user_agent(user_agent, version):
    return isinstance(user_agent, str) and user_agent.partition(" ")[0].endswith("/" + version)


def image_identity(metadata):
    return metadata.st_dev, metadata.st_ino, metadata.st_size, metadata.st_mtime_ns


def verify_binary(binary, releases):
    need(sys.platform == "darwin" and platform.machine() == "arm64", "PLATFORM_UNAVAILABLE")
    need(binary.resolve(strict=True) == binary and binary.is_file(), "PUBLISHER_UNQUALIFIED")
    digest = hashlib.sha256()
    with binary.open("rb") as executable:
        image = image_identity(os.fstat(executable.fileno()))
        for block in iter(lambda: executable.read(1024 * 1024), b""):
            digest.update(block)
    need(image_identity(binary.stat()) == image, "PUBLISHER_UNQUALIFIED")
    return select_release(digest.hexdigest(), releases), image


def process_witness(binary, workspace, thread_id, home, image):
    need(workspace.resolve(strict=True) == workspace, "PROCESS_UNAVAILABLE")
    need(image_identity(binary.stat()) == image, "PROCESS_CHANGED")
    pids = []
    for line in command("/bin/ps", "-axo", "pid=,comm=").splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2 and parts[1] == str(binary):
            pids.append(parts[0])
    need(0 < len(pids) <= 128, "PROCESS_UNAVAILABLE")
    output = command("/usr/sbin/lsof", "-a", "-p", ",".join(pids), "-Fpfni")
    processes = {}
    for line in output.splitlines():
        key, value = line[:1], line[1:]
        if key == "p":
            files = processes.setdefault(value, [])
        elif key == "f":
            handle, inode = value, None
        elif key == "i":
            inode = value
        elif key == "n":
            files.append((handle, inode, value))
    matches = []
    for pid, files in processes.items():
        if not any(handle == "cwd" and path == str(workspace) for handle, _, path in files):
            continue
        rollouts = [(inode, path) for _, inode, path in files
                    if path.endswith("-" + thread_id + ".jsonl")
                    and Path(path).is_relative_to(home / "sessions") and inode]
        if len(set(rollouts)) == 1:
            matches.append((pid, rollouts[0]))
    need(len(matches) == 1, "PROCESS_UNAVAILABLE")
    pid, rollout = matches[0]
    # A package replacement can leave a running process at the same path with
    # the previous executable mapped. The path alone cannot establish the pin.
    need(any(handle == "txt" and path == str(binary) and inode == str(image[1])
             for handle, inode, path in processes[pid]), "PROCESS_CHANGED")
    birth = command("/bin/ps", "-p", pid, "-o", "lstart=").strip()
    need(birth and command("/bin/ps", "-p", pid, "-o", "uid=").strip() == str(os.getuid()),
         "PROCESS_UNAVAILABLE")
    argv = shlex.split(command("/bin/ps", "-ww", "-p", pid, "-o", "command="))
    # This reader shares the verified stock, default persistent store. Refuse
    # unknown launcher overrides instead of guessing a store or a profile.
    i = 1
    while i < len(argv) and argv[i] == "-c":
        need(i + 1 < len(argv) and argv[i + 1].startswith("hooks.state="), "STORAGE_UNQUALIFIED")
        i += 2
    need(argv[i:] in (["app-server"], ["app-server", "--listen", "stdio://"]), "STORAGE_UNQUALIFIED")
    state_files = [Path(path) for _, _, path in processes[pid]
                   if re.fullmatch(r"(state|logs)_\d+\.sqlite(?:-shm|-wal)?", Path(path).name)]
    need(state_files and all(path.parent == home for path in state_files), "STORAGE_UNQUALIFIED")
    fields = [pid, birth, rollout, str(workspace), str(home), thread_id, image]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def require_stock_storage(home, workspace):
    # Configuration is inspected only for storage/route selectors.
    for config in (home / "config.toml", workspace / ".codex/config.toml",
                   Path("/etc/codex/config.toml"), Path("/etc/codex/requirements.toml")):
        if not config.is_file():
            continue
        with config.open(encoding="utf-8") as stream:
            for line in stream:
                if re.match(r'\s*(cli_auth_credentials_store|auth_keyring_backend|forced_login_method|forced_chatgpt_workspace_id|model_provider|chatgpt_base_url)\s*=', line):
                    need(bool(re.fullmatch(r'\s*cli_auth_credentials_store\s*=\s*"file"\s*(?:#.*)?',
                                           line.rstrip())), "STORAGE_UNQUALIFIED")


def installation_snapshot(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as file:
        st = os.fstat(file.fileno())
        data = file.read(129)
    need(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o644 and
         st.st_uid == os.getuid() and st.st_nlink == 1 and len(data) <= 128, "STORAGE_UNQUALIFIED")
    uuid.UUID(data.decode("ascii").strip())
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_size,
            st.st_mtime_ns, hashlib.sha256(data).digest())


@contextlib.contextmanager
def metadata_tunnel():
    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(8)
            try:
                lead = self.rfile.readline(1024).strip().split()
                remaining = 16_384
                while remaining > 0:
                    line = self.rfile.readline(8192)
                    remaining -= len(line)
                    if line in (b"\r\n", b"\n", b""):
                        break
                if remaining <= 0 or len(lead) != 3 or lead[:2] != [b"CONNECT", b"chatgpt.com:443"]:
                    self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    return
                with socket.create_connection(("chatgpt.com", 443), timeout=10) as remote:
                    self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    self.wfile.flush()
                    while True:
                        readable, _, _ = select.select([self.connection, remote], [], [], 30)
                        if not readable:
                            return
                        for source in readable:
                            data = source.recv(65536)
                            if not data:
                                return
                            (remote if source is self.connection else self.connection).sendall(data)
            except OSError:
                return

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as server:
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            thread.join()


class MetadataStdio:
    def __init__(self, command_line, workspace, env):
        self.child = subprocess.Popen(command_line, cwd=workspace, env=env,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL)
        self.reader = selectors.DefaultSelector()
        self.reader.register(self.child.stdout, selectors.EVENT_READ)
        self.buffer = bytearray()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.reader.close()
        self.child.stdin.close()
        try:
            self.child.wait(timeout=4)
        except subprocess.TimeoutExpired:
            self.child.terminate()
            try:
                self.child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()
        self.child.stdout.close()

    def call(self, method, params=None, request_id=None, timeout=10):
        failure = ("INITIALIZE_UNAVAILABLE" if request_id == 1 else
                   "ROUTE_UNAVAILABLE" if request_id == 3 else "CACHE_UNAVAILABLE")
        frame = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            frame["params"] = params
        if request_id is not None:
            frame["id"] = request_id
        try:
            self.child.stdin.write((json.dumps(frame) + "\n").encode())
            self.child.stdin.flush()
        except OSError:
            need(False, failure)
        if request_id is None:
            return None
        deadline = time.monotonic() + timeout
        remaining_bytes = 1024 * 1024
        while True:
            while (index := self.buffer.find(b"\n")) >= 0:
                raw = bytes(self.buffer[:index])
                del self.buffer[:index + 1]
                frame = json.loads(raw)
                if frame.get("id") == request_id:
                    need(isinstance(frame.get("result"), dict), failure)
                    return frame["result"]
            remaining_time = deadline - time.monotonic()
            need(remaining_time > 0 and self.reader.select(remaining_time), failure)
            chunk = os.read(self.child.stdout.fileno(), 65536)
            remaining_bytes -= len(chunk)
            need(chunk and remaining_bytes > 0, failure)
            self.buffer.extend(chunk)


def selection(response):
    active = response.get("activeSessionId")
    rows = [row for row in response.get("sessions", [])
            if row.get("isActive") is True]
    need(len(rows) == 1 and rows[0].get("sessionId") == active, "CACHE_UNAVAILABLE")
    fields = (active, rows[0].get("userId"), rows[0].get("email"),
              rows[0].get("selectedWorkspaceAccountId"))
    need(all(isinstance(value, str) and value for value in fields), "CACHE_UNAVAILABLE")
    return fields


def compare_account(before, account_read, after):
    need(before == after, "PROCESS_CHANGED")
    _, user, email, workspace = before
    account = account_read.get("account") or {}
    route = account_read.get("workspaceRouting") or {}
    need(account_read.get("requiresOpenaiAuth") is True and account.get("type") == "chatgpt" and
         account_read.get("userId") == user and account.get("email") == email and
         route.get("chatgptAccountId") == workspace and
         route.get("backendOrigin") == "https://chatgpt.com" and
         route.get("accountRoutingOverride") in ("NO_CONSTRAINT", "us", "us_cr"),
         "ROUTE_UNAVAILABLE")
    plan = account.get("planType")
    need(isinstance(plan, str) and plan and plan != "unknown", "ROUTE_UNAVAILABLE")
    return {"userIdSha256": hashlib.sha256(user.encode()).hexdigest(),
            "planType": plan, "workspaceId": workspace, "backendOrigin": route["backendOrigin"]}


def observe(binary, thread_id, workspace, home, identity, release, image, *, display=False):
    require_stock_storage(home, workspace)
    installation = home / "installation_id"
    saved = installation_snapshot(installation)
    try:
        with metadata_tunnel() as port, tempfile.TemporaryDirectory(prefix="cingcing-owner-account-") as directory:
            scratch = Path(directory).resolve()
            for name in ("sqlite", "log"):
                (scratch / name).mkdir()
            policy = scratch / "observer.sb"
            literal = lambda path: json.dumps(str(path))
            policy.write_text(f"""(version 1)
(allow default)
(deny network*)
(allow network-outbound (remote tcp "localhost:{port}"))
(deny file-read-data (literal {literal(home / ".env")}))
(deny file-write*)
(allow file-write* (subpath {literal(scratch)}) (literal "/dev/null"))
(allow file-write-data (literal {literal(installation)}))
(deny process-exec)
(allow process-exec (literal {literal(binary)}))
""")
            env = {"HOME": str(home.parent), "CODEX_HOME": str(home), "PATH": "/usr/bin:/bin",
                   "LANG": "en_US.UTF-8", "TMPDIR": str(scratch) + "/",
                   "CODEX_SQLITE_HOME": str(scratch / "sqlite"),
                   "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED": "1",
                   "HTTPS_PROXY": f"http://127.0.0.1:{port}", "HTTP_PROXY": f"http://127.0.0.1:{port}"}
            args = ["/usr/bin/sandbox-exec", "-f", str(policy), str(binary),
                    "-c", "features.plugins=false", "-c", "features.hooks=false",
                    "-c", "features.plugin_hooks=false", "-c", "mcp_servers={}",
                    "-c", "log_dir=" + literal(scratch / "log"),
                    "app-server", "--listen", "stdio://", "--strict-config"]
            with MetadataStdio(args, workspace, env) as rpc:
                result = rpc.call("initialize", {
                    "clientInfo": {"name": "cingcing-owner-observer", "title": "Cingcing owner observer", "version": "1"},
                    "capabilities": {"experimentalApi": True},
                }, 1, 50)
                need(matches_user_agent(result.get("userAgent"), release["version"]),
                     "PUBLISHER_UNQUALIFIED")
                rpc.call("initialized")
                cached = {"refreshWorkspaceMetadata": False}
                before = selection(rpc.call("accountSession/list", cached, 2))
                account = rpc.call("account/read", {"refreshToken": False}, 3, 25)
                after = selection(rpc.call("accountSession/list", cached, 4))
                result = {"witness": compare_account(before, account, after)}
                if display:
                    result["display"] = {"email": before[2], "workspaceName": account["account"].get("workspaceName")}
    finally:
        need(installation_snapshot(installation) == saved, "INSTALLATION_CHANGED")
    need(process_witness(binary, workspace, thread_id, home, image) == identity, "PROCESS_CHANGED")
    return result


def main():
    action, thread, cwd, executable, releases = sys.argv[1:]
    binary, workspace = Path(executable), Path(cwd)
    home = (Path.home() / ".codex").resolve(strict=True)
    release, image = verify_binary(binary, json.loads(releases))
    identity = process_witness(binary, workspace, thread, home, image)
    result = {"identity": identity}
    if action in ("observe", "select"):
        result.update(observe(binary, thread, workspace, home, identity, release, image, display=action == "select"))
    elif action != "inspect":
        raise Refusal("OWNER_ACCOUNT_PROCESS_UNAVAILABLE")
    return result


if __name__ == "__main__":
    def terminate(_signal, _frame):
        raise Refusal("OWNER_ACCOUNT_PROCESS_UNAVAILABLE")

    signal.signal(signal.SIGTERM, terminate)
    try:
        result = main()
    except Refusal as exc:
        result = {"error": str(exc)}
    except Exception:
        result = {"error": "OWNER_ACCOUNT_PROCESS_UNAVAILABLE"}
    print(json.dumps(result, separators=(",", ":")), flush=True)
