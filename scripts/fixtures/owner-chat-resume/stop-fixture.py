import sys, os, signal, select, json, subprocess, pathlib, time

r = pathlib.Path(__file__).resolve().parent
pid = int(sys.argv[1])
log = [json.loads(l) for l in (r / "logs/provider.jsonl").read_text().splitlines()]
row = next(
    x for x in reversed(log) if x["pid"] == pid and x.get("event") == "completed"
)
ppid = row["ppid"]


def ps(pid, key):
    return subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", key + "="], text=True
    ).strip()


assert ps(pid, "ppid") == str(ppid) and str(r / "bin/codex") in ps(pid, "command")
assert "orca-provider-exec" in ps(ppid, "comm")
q = select.kqueue()
for i in (pid, ppid):
    q.control(
        [
            select.kevent(
                i,
                filter=select.KQ_FILTER_PROC,
                flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                fflags=select.KQ_NOTE_EXIT,
            )
        ],
        0,
        0,
    )
os.kill(pid, signal.SIGTERM)
events = set()
for _ in range(2):
    events.update(
        e.ident for e in q.control([], 2, 5) if e.fflags & select.KQ_NOTE_EXIT
    )
    if events == {pid, ppid}:
        break
assert events == {pid, ppid}
print(json.dumps({"exit": sorted(events), "thread": row["thread"], "at": time.time()}))
