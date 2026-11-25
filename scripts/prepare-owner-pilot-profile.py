"""Create a fresh temporary macOS profile and a runner with no inherited Orca credentials."""
import json
import os
from pathlib import Path
import shlex
import tempfile

root = Path(tempfile.mkdtemp(prefix="cingcing-pilot-cutover-", dir="/private/tmp"))
for name in ("home", "tmp", "user-data", "logs", "migration", "v5-package"):
    (root / name).mkdir(mode=0o700)
real_home = str(Path.home().resolve())
boundary = f"""(version 1)
(allow default)
(deny file-read* file-write* (subpath {json.dumps(real_home)}))
(deny file-write* (subpath "/Applications"))
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath {json.dumps(str(root))})))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))
"""
(root / "boundary.sb").write_text(boundary)
environment = {
    "HOME": root / "home", "CFFIXED_USER_HOME": root / "home", "TMPDIR": root / "tmp",
    "PATH": "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
    "ORCA_USER_DATA_PATH": root / "user-data", "ORCA_E2E_USER_DATA_DIR": root / "user-data",
    "ORCA_E2E_HOME_DIR": root / "home", "ORCA_E2E_HEADLESS": "1", "ORCA_BACKGROUND_LAUNCH": "1",
    "ORCA_E2E_DISABLE_RUNTIME_SHARED_CONTROL": "1", "ORCA_DISABLE_AGENT_BROWSER_SWEEP": "1",
    "ORCA_TELEMETRY_DISABLED": "1", "ORCA_DIAGNOSTICS_DISABLED": "1", "ORCA_PLUGIN_AUTO_UPDATE": "0",
}
runner = root / "private-host"
runner.write_text("#!/bin/sh\nexec /usr/bin/env -i " +
                  shlex.join([f"{k}={v}" for k, v in environment.items()]) +
                  " /usr/bin/sandbox-exec -f " + shlex.quote(str(root / "boundary.sb")) + ' "$@"\n')
runner.chmod(0o700)
print(root)
