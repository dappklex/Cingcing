"""Run the packaged owner/Context harness and the reviewed isolated v5 WS lab on a Mac.
Usage: /usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py
The private temp directory retains only synthetic experiment evidence.
"""
import argparse
import atexit
import hashlib
import json
import os
import select
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

flags = argparse.ArgumentParser()
flags.add_argument("--fault", choices=["eof", "unknown", "unknown-before-ack", "malformed-before-ack", "malformed", "rollback"])
flags.add_argument("--r9-control", action="store_true")
flags.add_argument("--ws-disconnect", action="store_true", help="exercise native WS resets and HTTP fallback without a controller replay")
args = flags.parse_args()
if args.ws_disconnect and (args.r9_control or args.fault):
    flags.error("use --ws-disconnect alone")
ROOT = Path(__file__).resolve().parents[2]
RELEASE = Path("/Users/shuli/orca/projects/Cingcing/.cingcing/releases/restricted-v5")
SHA = "2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f"
BINARY = RELEASE / "artifacts" / SHA / "mount/codex-app-server"
PINS = {
    "models.json": "d50b6749506d97e5f334dbabcb666eb1689f423cf3e88cfabdcf3c536b873068",
    "tools.json": "5ceaf8727945c21db0a4db3d670b6d502f11bccc9f6239ccb2e712e8155d164a",
    "launch-contract.json": "377bffa17296d804fd72c4437479141c6ab8783a776f754d42d89d73e809f10d",
    "binary_ws_fixture.py": "045ce936c0560b29b305b7a8368d2f0e7a63c021d15753de2405fe55b9a0485a",
    "socket.cjs": "e0d340c761f444527e6d041a85eb6202e542502bb99f3a377a4c39654d25492e",
    "verify_frames.py": "9506441bd2b121b5c4994c018ff4db37ed738b10c8f52a304a96303e06e0606c",
}
WORK = Path(tempfile.mkdtemp(prefix="cingcing-owner-wire-", dir="/private/tmp"))
CASE = WORK / "lab"
CASE.mkdir(mode=0o700)
host_home = WORK / "host-home"
host_home.mkdir(mode=0o700)
HOST_ENV = {"PATH": os.environ["PATH"], "LANG": "C.UTF-8", "HOME": str(host_home)}
JOBS = []
print(WORK, flush=True)


def close():
    while JOBS:
        job = JOBS.pop()
        if job.poll() is None:
            os.killpg(job.pid, signal.SIGTERM)
            try:
                job.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(job.pid, signal.SIGKILL)
                job.wait(timeout=3)


atexit.register(close)
for sig in [signal.SIGTERM, signal.SIGINT]:
    signal.signal(sig, lambda *_: sys.exit(2))


def spawn(name, args, env=None, pipe=False):
    with (WORK / (name + ".log")).open("wb") as log:
        job = subprocess.Popen(args, cwd=ROOT, env=env if env is not None else HOST_ENV, start_new_session=True,
                               stdout=subprocess.PIPE if pipe else log, stderr=log)
    JOBS.append(job)
    return job


def replace(text, old, new):
    assert text.count(old) == 1, old
    return text.replace(old, new)


def source(name):
    data = (RELEASE / "validation" / name).read_bytes()
    assert hashlib.sha256(data).hexdigest() == PINS[name], name
    return data.decode()


with BINARY.open("rb") as f:
    assert hashlib.file_digest(f, "sha256").hexdigest() == SHA
for name in ["tools.json", "models.json", "launch-contract.json"]:
    (WORK / name).write_text(source(name))
(WORK / "candidate.sha256").write_text(SHA)
(WORK / "artifact-manifest.json").write_text(json.dumps({"realpath": str(BINARY), "sha256": SHA}))
rule = "Read only the current authorized conversation."
sock = replace(source("socket.cjs"), "/Users/shuli/orca/projects/Cingcing/node_modules/ws", str(ROOT / "node_modules/ws"))
sock = replace(sock, "role:'assistant',content:", "role:'assistant',phase:'final_answer',content:")
sock = replace(sock, "const server = http.createServer", "let deliveries=0;\nconst server = http.createServer")
sock = replace(sock, "  log({kind:'http',", """  if (req.method==='POST' && req.url==='/synthetic-feishu/messages') {
    let bytes=''; req.on('data', chunk=>{bytes+=chunk;assert.ok(bytes.length<65536)});
    req.on('end',()=>{const message=JSON.parse(bytes);
      const receipt='fixture-receipt-'+(++deliveries);
      log({kind:'feishu', target:message.data.receive_id, content:message.data.content, receipt});
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({code:0,data:{message_id:receipt}}));
    });return;
  }
  log({kind:'http',""")
sock = replace(sock, """'{"messageId":"fixture"}'""",
               """JSON.stringify({messageId:JSON.parse(JSON.parse(fs.readFileSync(path.join(dir,'turn-1.request'))).input[0].text).current.messageId})""")
# Pinned upstream core/tests/suite/client_websockets.rs sends this advisory
# during sampling. It has neither a thread ID nor a terminal receipt.
sock = replace(sock, "    for(const event of events)", """    if (n===1) {
      const frame={type:'codex.rate_limits',plan_type:'pro',rate_limits:{allowed:true,limit_reached:false,
        primary:{used_percent:42,window_minutes:60,reset_at:1700000000},secondary:null},
        credits:{has_credits:true,unlimited:false,balance:'123'},promo:null};
      log({kind:'rate-limit',connection,n,frame});ws.send(JSON.stringify(frame));
    }
    for(const event of events)""")
if args.r9_control and args.fault == "rollback":
    # Reach the terminal transaction in the old worker without first failing its quota parser.
    sock = replace(sock, "if (n===1) {", "if (false) {")
if args.ws_disconnect:
    sock = replace(sock, "assert.ok(n<=4,'unexpected additional sample');", """assert.ok(n<=12,'unbounded retry');
    log({kind:'dropped-sample',connection,n});
    ws.send(JSON.stringify({type:'response.created',response:{id:'loss-'+n}}),()=>ws.terminate());
    return;""")
(WORK / "socket.cjs").write_text(sock)
lab = source("binary_ws_fixture.py")
lab = replace(lab, "start_new_session=True", "start_new_session=False")  # outer process group owns teardown
assert lab.count("os.killpg(child.pid,") == 2
lab = lab.replace("os.killpg(child.pid,", "os.kill(child.pid,")
lab = replace(lab, '(deny file-read* (subpath "/Users/shuli"))',
              '(deny file-read* (subpath "/Users/shuli"))\n(allow file-read* (literal "{exe}"))')
lab = replace(lab, "rule='OFFLINE_RULE_ONCE_78ce657a'", f"rule={rule!r}")
lab = replace(lab, """calls.append(name);result={'content':[{'type':'text','text':'local MCP receipt '+name}]}""",
              """calls.append(name);n=len(calls)
                tool={'name':name,'arguments':req['params'].get('arguments')}
                p=case/f'mcp-{n}.tmp';p.write_text(json.dumps(tool));p.rename(case/f'mcp-{n}.request')
                result=packet(f'mcp-{n}.reply')""")
lab = replace(lab, "messages=queue.Queue()", """messages=queue.Queue()
def packet(name):
    deadline=time.monotonic()+35
    path=case/name
    while not path.exists():
        if time.monotonic()>=deadline: raise TimeoutError(name)
        time.sleep(.01)
    return json.loads(path.read_text())
def publish(i):
    payload={'thread':thread,'rpcId':i+4,'frames':turn_frames}
    p=case/f'turn-{i}.tmp'
    p.write_text(json.dumps(payload));p.rename(case/f'turn-{i}.reply')
turn_frames=[]
capturing=False""")
# Record in the same consumer that correlates replies. No reader thread mutates
# the current round while it is being published or replaced.
lab = replace(lab, "        assert frame is not None,'unexpected child EOF'", """        assert frame is not None,'unexpected child EOF'
        if capturing: turn_frames.append(frame)""")
lab = replace(lab, "    thread=request(4,", """    (case/'lab-ready').touch()
    setup=packet('thread-request.json')
    assert setup['developerInstructions']==rule and setup['approvalPolicy']=='never' and setup['sandbox']=='read-only' and setup['ephemeral'] is True and setup['model']=='gpt-6.1-sol'
    capturing=True
    thread=request(4,""")
lab = replace(lab, "    for i in (1,2):", """    # Finish this native process's startup before opening its first turn.
    # receive() also checks frames retained before the thread/start reply.
    start_reply,=[f for f in turn_frames if f.get('id')==4]
    assert start_reply['result']['thread']['id']==thread
    startup=[start_reply]
    notice=receive(lambda f:f.get('method')=='thread/started',5)
    assert notice['params']['thread']['id']==thread
    startup.append(notice)
    for expected in ('starting','ready'):
        notice=receive(lambda f:f.get('method')=='mcpServer/startupStatus/updated',5)
        assert notice['params']=={'threadId':thread,'name':'cingcing_context','status':expected,'error':None,'failureReason':None}
        startup.append(notice)
    def startup_label(f):
        if f is start_reply: return 'thread/start reply'
        if f['method']=='thread/started': return f['method']
        return f['params']['status']
    observed=[startup_label(f) for f in turn_frames if any(f is ev for ev in startup)]
    assert len(observed)==4
    (case/'native-startup.json').write_text(json.dumps({'thread':thread,'order':observed}))
    turn_frames=[f for f in turn_frames if not any(f is ev for ev in startup)]
    for i in (1,2):
        selected=packet(f'turn-{i}.request')
        current=json.loads(selected['input'][0]['text'])['current']
        assert current['body']==('only the selected prompt' if i==1 else 'second selected prompt')
        assert len(selected['input'])==1 and len(selected)==2
        if i==1: original=selected['threadId']
        assert selected['threadId']==original and original!=thread""")
lab = replace(lab, "[{'type':'text','text':f'local synthetic turn {i}'}]", "selected['input']")
lab = replace(lab, "    assert len(set(turns))", """        if i==1: publish(i);turn_frames=[]
    assert len(set(turns))""")
lab = replace(lab, "    child.stdin.close();assert child.wait(timeout=15)==0", """    capturing=False
    reads={}
    for i,method in [(51,'thread/read'),(52,'thread/turns/list')]:
        query={'threadId':thread}
        if method=='thread/read': query['includeTurns']=True
        send({'id':i,'method':method,'params':query})
        answer=receive(lambda f:f.get('id')==i,5)
        assert 'result' not in answer and answer['error']['message']=='RPC unavailable in fixed Cingcing app-server'
        reads[method]=answer['error']['code']
    (case/'terminal-read.json').write_text(json.dumps(reads))
    child.stdin.close();assert child.wait(timeout=15)==0""")
lab = replace(lab, "finally:\n    if child.poll()", "    publish(2)\nfinally:\n    if child.poll()")
if args.ws_disconnect:
    lab = replace(lab, """        assert done['threadId']==thread and done['turn']['status']=='completed',done""",
                  """        assert done['threadId']==thread and done['turn']['id']==turn and done['turn']['status']=='failed'
        child.stdin.close()
        assert child.wait(timeout=8)==0
        (case/'native-failed.json').write_text(json.dumps({'accepted':True,'terminal':'failed','sameTurn':True,'exit':0}))
        raise SystemExit(0)""")
(WORK / "lab.py").write_text(lab)
verify = replace(source("verify_frames.py"), "rule='OFFLINE_RULE_ONCE_78ce657a'", f"rule={rule!r}")
verify = replace(verify, "b'local synthetic turn 2'", "b'second selected prompt'")
verify = replace(verify, "{'messageId':'fixture'}",
                 "{'messageId':json.loads(load(case/'turn-1.request')['input'][0]['text'])['current']['messageId']}")
verify = verify.replace('local MCP receipt message_get', 'only the selected prompt').replace('local MCP receipt conversation_read', 'second selected prompt')
verify += """
warnings=0
for n in (1,2):
    frames=load(case/f'turn-{n}.reply')['frames']
    warnings+=sum(f.get('method')=='warning' for f in frames)
    assert sum(f.get('method')=='thread/tokenUsage/updated' for f in frames)==2
    if n==1:
        assert any(f.get('method')=='account/rateLimits/updated' for f in frames)
    ack,=[f['result']['turn']['id'] for f in frames if 'id' in f]
    done,=[f['params']['turn'] for f in frames if f.get('method')=='turn/completed']
    assert done['status']=='completed' and done['id']==ack==status['turns'][n-1]
    selected=load(case/f'turn-{n}.request')['input']
    frame=[e['frame'] for e in wire if e['kind']=='request'][2*(n-1)]
    users=[i for i in frame['input'] if i.get('role')=='user']
    assert users[-1]['content']==[{'type':'input_text','text':selected[0]['text']}]
    assert load(case/f'mcp-{n}.reply')['structuredContent']
assert warnings==1
sent=[e for e in wire if e['kind']=='feishu'][-2:]
assert [json.loads(e['content'])['text'] for e in sent]==['local final 2','local final 4']
assert sent[0]['target']==sent[1]['target'] and sent[0]['receipt']!=sent[1]['receipt']
ledger=load(case/'owner-ledger.json')
assert [e['receipt'] for e in sent]==[r['external_message_id'] for r in ledger['chain']]
assert ledger['originalThread']!=ledger['labThread']==status['thread']
assert [r['provider_turn'] for r in ledger['chain']]==status['turns']
"""
(WORK / "verify.py").write_text(verify)

try:
    assert spawn("package", ["node", "test/helpers/package-owner-wire-lab.mjs", str(WORK)]).wait(timeout=40) == 0
    if args.r9_control:
        old = RELEASE.parents[2] / ".superpowers/releases/owner-pilot-v5-r9/candidate/context-worker.mjs"
        data = old.read_bytes()
        assert hashlib.sha256(data).hexdigest() == "a5723485a7290af9ffc8b77aa93a15f9e73d1ed2d3ca0f9ef0ead8681648fab2"
        (WORK / "context-worker.mjs").write_bytes(data)
    ws = spawn("socket", ["node", str(WORK / "socket.cjs"), str(CASE)], pipe=True)
    assert select.select([ws.stdout], [], [], 5)[0], "socket startup"
    port = int(ws.stdout.readline())
    native = spawn("native", [sys.executable, str(WORK / "lab.py"), "lab", str(port)])
    deadline = time.monotonic() + 20
    while not (CASE / "lab-ready").exists():
        assert native.poll() is None and time.monotonic() < deadline, "synthetic login"
        time.sleep(.05)
    if args.ws_disconnect:
        (CASE / "thread-request.json").write_text(json.dumps(dict(developerInstructions=rule,
           approvalPolicy="never", sandbox="read-only", ephemeral=True, model="gpt-6.1-sol")))
        # No managed submission or Feishu traffic in this independent transport control.
        (CASE / "turn-1.request").write_text(json.dumps(dict(threadId="fixture",
          input=[{"type":"text","text":json.dumps({"current":{"body":"only the selected prompt"}})}])))
        assert native.wait(timeout=50)==0
        frames=[json.loads(line) for line in (CASE/"socket.jsonl").read_text().splitlines()]
        facts=json.loads((CASE/"native-failed.json").read_text())
        facts.update(wsRequests=sum(f["kind"]=="dropped-sample" for f in frames),
                     httpFallbackRequests=sum(f["kind"]=="http" and f["method"]=="POST"
                       and f["path"].endswith("/responses") for f in frames))
        assert facts["wsRequests"] and facts["httpFallbackRequests"]
        print(json.dumps(facts),flush=True)
        sys.exit(0)
    env = {**HOST_ENV, "CINGCING_TEST_WIRE_LAB": str(CASE), "CINGCING_TEST_WIRE_PORT": str(port)}
    if args.fault:
        (CASE / "fault").write_text(args.fault)
    if args.r9_control:
        (CASE / "r9-control").touch()
    host = spawn("owner", ["node", "--test", "--test-name-pattern", "packaged owner receives both",
                          str(WORK / "owner-host.test.mjs")], env)
    assert host.wait(timeout=40) == 0, "see owner.log"
    # Both processes must have their own correlated startup. The controller
    # receives its own native notifications directly; only the lab turns cross.
    original = json.loads((CASE/"turn-1.request").read_text())["threadId"]
    source = json.loads((CASE/"native-startup.json").read_text())
    owned = [json.loads(line) for line in (CASE/"owner-startup.jsonl").read_text().splitlines()]
    assert source["thread"] != original and all(f["thread"] == original for f in owned)
    assert sorted(source["order"]) == sorted(f["event"] for f in owned) == sorted(
        ["thread/start reply","thread/started","starting","ready"])
    turn = json.loads((CASE/"turn-1.reply").read_text())
    assert turn["thread"] == source["thread"]
    assert not any(f.get("method") in ("thread/started","mcpServer/startupStatus/updated") for f in turn["frames"])
    def check_injection(position, method):
        evidence = json.loads((CASE / (position + ".json")).read_text())
        assert evidence == {"method": method, "durableAcceptance": position == "after-ack"}

    if args.fault in ("unknown", "unknown-before-ack", "malformed", "malformed-before-ack", "eof"):
        early = args.fault.endswith("-before-ack")
        method = "fixture/unknown" if args.fault.startswith("unknown") else (
            "EOF" if args.fault == "eof" else "account/rateLimits/updated")
        check_injection("before-ack" if early else "after-ack", method)
        assert not (CASE / ("after-ack.json" if early else "before-ack.json")).exists()
        if early:
            assert json.loads((CASE/"late-terminal.json").read_text())["ackAfterFence"] is True
    elif not args.fault and not args.r9_control:
        for position in ("before-ack", "after-ack"):
            check_injection(position, "account/rateLimits/updated")
    if args.fault or args.r9_control:
        facts = json.loads((CASE / "retained.json").read_text())
        assert facts["submissions"] == 1
        assert facts["accepted"] == (0 if args.fault in ("unknown-before-ack", "malformed-before-ack") else 1)
        assert facts["terminal"] == facts["outbox"] == facts["delivered"] == 0
        assert not (CASE / "turn-2.request").exists()
        print(json.dumps(facts), flush=True)
        sys.exit(0)
    assert native.wait(timeout=6) == 0, "see native.log"
    assert spawn("frames", [sys.executable, str(WORK / "verify.py"), "lab"]).wait(timeout=6) == 0
finally:
    close()
