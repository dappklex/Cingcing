"""Read-only audit of the historical R11 selection record-candidate command.
The publisher and plugin do not import this utility or consume its output.
"""
from datetime import datetime
import hashlib
import json
from pathlib import Path
import sqlite3

stage = Path("/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r11-selection")
profile = Path.home() / "Library/Application Support/orca"
session = "b0b9cd73-35aa-47ee-8b76-5f4269b8f063"
item = "orca:codex-item%3A01a1bf0c-ef92-7281-b395-fe3b3ceef02a%3Aexec-aff33082-1856-4c39-beca-0cef07911518"


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


with sqlite3.connect((profile / "agent-session-domain.db").as_uri() + "?mode=ro", uri=True) as db:
    db.execute("PRAGMA query_only=ON")
    row, = db.execute("SELECT payload_json FROM journal_items WHERE session_id=? AND item_id=? AND kind='tool-call'",
                      (session, item)).fetchall()
observation = json.loads(row[0])
call = observation["body"]
assert call["callId"] == "exec-aff33082-1856-4c39-beca-0cef07911518" and call["exitCode"] == 1
# The pinned shell uses set -eu and proceeds to a subsequent Python command.
# That command reports its own failure; neither command is executed here.
assert digest(call["input"]["command"]) == "cfc10d1a49054787fb3fb9a325f625fd7c4fe4b83c0358ffc234fbefaccea894"
output = call["output"]["head"]
assert digest(output) == "eb6c3c04002f0109aff088ac608ef25f165f8e37649aa7893bc2e8600b5e7d8b"
receipt, = [json.loads(line) for line in output.splitlines() if line.startswith("{")]
old = json.loads((stage / "candidate-writer.json").read_text())
spec = json.loads((stage / "site.json").read_text())
attempt = json.loads((stage / "candidate-attempt.json").read_text())
seal = json.loads((stage / "stopped-backup/handoff.json").read_text())
assert all(receipt[key] == old[key] for key in ("stage", "pid", "contextPid", "sqliteId"))
assert receipt["stage"] == str(stage) == spec["stage"] == seal["stage"]
assert spec["sqliteId"] == receipt["sqliteId"] and attempt["pid"] == receipt["pid"]
assert attempt["hostPid"] == spec["hostPid"] and seal["runtimeId"] == spec["runtimeId"]
assert set(spec["activeProjects"]) == set(seal["connectedBeforeStop"]) and len(spec["activeProjects"]) == 9
assert old["startup"] == "recovering" and receipt["startup"] == "complete"
assert receipt["connections"] == {"status":"connected","active":9,"connected":9,"unavailable":0}
print(json.dumps({"observedAt":datetime.fromtimestamp(observation["observedAt"]/1000).astimezone().isoformat(),
                  "firstWriterStartup":old["startup"], "verifiedRecordStartup":receipt["startup"],
                  "active":9, "connected":9, "sameGeneration":True, "followingCommandExit":1}))
