"""Prepare a disposable visible desktop. Starting it is a separate step."""

import shutil
import subprocess
import sys
from pathlib import Path

fixture = Path(__file__).resolve().parent
root = Path(
    subprocess.check_output(
        [sys.executable, str(fixture.parents[1] / "prepare-owner-pilot-profile.py")],
        text=True,
    ).strip()
)
(root / "bin").mkdir()
for name in ("lab-cli", "stop-fixture.py"):
    shutil.copy2(fixture / name, root / name)
shutil.copy2(fixture / "codex", root / "bin/codex")
runner = root / "private-host"
runner.write_text(
    runner.read_text()
    .replace("PATH=/opt/homebrew/bin:", f"PATH={root}/bin:/opt/homebrew/bin:")
    .replace("ORCA_E2E_HEADLESS=1", "ORCA_E2E_HEADFUL=1")
    .replace("ORCA_BACKGROUND_LAUNCH=1", "ORCA_BACKGROUND_LAUNCH=0")
)
with (root / "boundary.sb").open("a") as policy:
    policy.write(
        '(deny file-read* process-exec (subpath "/opt/homebrew/lib/node_modules/@openai") '
        '(literal "/opt/homebrew/bin/codex"))\n'
    )
workspace = root / "lab-workspace"
workspace.mkdir()
subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
subprocess.run(
    [
        "git",
        "-c",
        "user.name=Lab",
        "-c",
        "user.email=lab@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "init",
    ],
    cwd=workspace,
    check=True,
)
print(root)
