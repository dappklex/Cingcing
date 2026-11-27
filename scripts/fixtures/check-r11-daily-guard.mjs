// Invoked only by the disposable publisher rehearsal, with its synthetic writer processes.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertRecordedCandidate } from "../release/owner-pilot-site.mjs";
const [stage, previous, temp] = process.argv.slice(2);
const read = p => JSON.parse(readFileSync(p,"utf8"));
const site = read(join(stage,"site.json"));
const writer = read(join(stage,"candidate-writer.json"));
const state = read(join(site.stateDir,"state.json"));
const legacy = join(previous,"retired-pilot-root/main.mjs");
const source = readFileSync(legacy,"utf8");
assert.ok(source.includes('assertReleaseConnections(JSON.parse(readFileSync2(join7(site.stateDir, "state.json"))), site, seal.connectedBeforeStop)'));
const inspection = join(temp,"inspect-r11.mjs");
writeFileSync(inspection,source+"\nexport {assertReleaseConnections};\n",{flag:"wx"});
const oldGate = (await import(pathToFileURL(inspection))).assertReleaseConnections;
assert.equal(state.projects.filter(p=>p.connectionStatus==="connected").length,4);
assert.throws(()=>oldGate(state,read(join(previous,"site.json")),site.activeProjects),/required connections have not all recovered/);
const check = () => assertRecordedCandidate(site,writer.pid,state);
assert.equal(writer.startup,"recovering");
check();
const target = state.projects.find(p=>p.id===site.projectId);
target.connectionStatus="reconnecting";
assert.throws(check,{code:"pilot_feishu_unavailable"});
target.connectionStatus="connected";
state.projects.at(-1).id="substituted";
assert.throws(check,{code:"pilot_site_roster_changed"});
state.projects.at(-1).id=site.activeProjects.at(-1);
const complete = join(stage,"candidate-complete.json");
const original = readFileSync(complete);
renameSync(complete,complete+".held");
try { assert.throws(check,{code:"pilot_handoff_unconfirmed"}); } finally { renameSync(complete+".held",complete); }
const receipt = JSON.parse(original);
for (const key of ["pid","contextPid","sqliteId","runtimeId","hostPid","writerHash","attemptHash","sealHash","main","context"]) {
  writeFileSync(complete,JSON.stringify({...receipt,generation:{...receipt.generation,[key]:"wrong"}}));
  try { assert.throws(check,{code:"pilot_site_identity_changed"}); } finally {writeFileSync(complete,original);}
}
const sqlite = join(site.stateDir,"conversations.sqlite");
renameSync(sqlite,sqlite+".held");writeFileSync(sqlite,"replacement",{flag:"wx"});
try {assert.throws(check,{code:"pilot_site_identity_changed"});} finally {unlinkSync(sqlite);renameSync(sqlite+".held",sqlite);}
check();
console.log("Archived R11 refused 4/9; completed maintenance candidate accepted 4/9 and refused target, roster, writer, host, process, seal and ledger substitutions");
