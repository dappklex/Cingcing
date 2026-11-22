"""Read-only audit of an isolated desktop rehearsal. Produces no authority or host calls."""
import json
import sys
from pathlib import Path


def verify(logs):
    def load(name):
        return json.loads((logs / name).read_text())

    launch = load("launch.json")["result"]
    chat = launch["outcome"]["sessionId"]
    old = load("observer-ready")
    before = load("before.json")
    thread = before["provider"]["id"]
    assert before["provider"]["key"] == "session_id"
    assert before["working"] is False and old["thread"] == thread
    assert [tab["sessionId"] for tab in before["tabs"]] == [chat]
    assert load("close.json") == {"ok": True}
    exits = load("exit.json")
    assert len(exits) == 2
    assert {e["pid"] for e in exits if e["exit_observed"]} == {old["pid"], old["supervisor"]}

    terminal = load("terminal.json")["result"]["terminal"]
    assert terminal["worktreeId"] == launch["worktreeId"]
    send = load("terminal-input.json")["result"]["send"]
    assert send["handle"] == terminal["handle"] and send["accepted"] is True
    assert send["prompt"]["processIncarnation"] == terminal["incarnationId"]
    assert send["prompt"]["requestId"] and "input_accepted" in send["prompt"]["stages"]

    mail = load("wake-mail.json")
    assert mail["ok"] is False and mail["error"]["code"] == "session_caller_not_live"
    attempt = load("closed-input.json")
    assert attempt["ok"] and attempt["fence"] == before["fence"] + 1
    assert attempt["value"]["submission"]["dispatchState"] == "pending"

    log = [json.loads(line) for line in (logs / "provider.jsonl").read_text().splitlines()]
    unique = lambda predicate: [row for row in log if predicate(row)]
    [initial] = unique(lambda r: r["event"] == "input" and r["pid"] == old["pid"] and r["thread"] == thread)
    successor = terminal["processId"]
    [tty] = unique(lambda r: r["event"] == "terminal_input" and r["pid"] == successor and r["matched"] and r["thread"] == thread)
    [resumed] = unique(lambda r: r["event"] == "rpc" and r["method"] == "thread/resume")
    [restart] = unique(lambda r: r["event"] == "input" and r["pid"] == resumed["pid"] and r["thread"] == thread)
    assert len({old["pid"], successor, resumed["pid"]}) == 3
    assert initial["at"] < min(e["at"] * 1000 for e in exits)
    assert max(e["at"] * 1000 for e in exits) < tty["at"] < resumed["at"] <= restart["at"]
    overlap = load("overlap.json")
    assert overlap["pids"] == [successor, restart["pid"], restart["ppid"]]
    assert overlap["thread"] == thread
    tty_process, chat_process, supervisor = overlap["processes"]
    assert int(tty_process.split()[0]) == successor and ("bin/codex resume " + thread) in tty_process
    assert list(map(int, chat_process.split()[:2])) == [restart["pid"], restart["ppid"]]
    assert "bin/codex app-server" in chat_process
    assert int(supervisor.split()[0]) == restart["ppid"] and "orca-provider-exec" in supervisor
    after = load("after-closed-input.json")
    assert after["provider"] == before["provider"]
    assert [tab["terminal"] for tab in after["tabs"]] == [terminal["handle"]]
    assert after["fence"] > attempt["fence"]
    cleanup = load("cleanup.json")
    assert not cleanup["remaining"] and not cleanup["remainingHelpers"]
    print("Original provider and supervisor exit observed. Successor received input.")
    print("Closed-chat mail refused; a replacement provider resumed the same thread during successor lifetime.")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with Python assertions enabled")
    verify(Path(sys.argv[1]) / "logs")
