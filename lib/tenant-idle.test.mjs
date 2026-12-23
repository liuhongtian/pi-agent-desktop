import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("./tenant-idle.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });

function canSleep({ terminals = 0, sessions = 0, starting = 0, subagents = [], queued = [], running = 0, tasks = [] } = {}) {
  const exports = {};
  const globals = {
    __piStartLocks: { size: starting }, __piSessions: { size: sessions },
    __piComposerQueues: new Map([["session", { items: queued }]]),
  };
  const mocks = {
    "./scheduled-tasks": { getScheduler: () => ({ activeRunCount: () => running }) },
    "./scheduled-tasks/store": { listTasks: () => tasks },
    "./subagent-runtime": { getSessionIdsWithUnsettledSubagentRuns: () => subagents },
    "./terminal-manager": { getTerminalStats: () => ({ count: terminals }) },
  };
  runInNewContext(outputText, { exports, globalThis: globals, require: id => mocks[id] });
  return exports.tenantCanSleep();
}

test("never release a worker that owns interactive, queued, scheduled or background work", () => {
  assert.ok(canSleep());
  for (const state of [{ terminals: 1 }, { sessions: 1 }, { starting: 1 }, { subagents: ["child"] },
    { queued: ["pending"] }, { running: 1 }]) assert.equal(canSleep(state), false);
  for (const kind of ["once", "cron"]) {
    assert.equal(canSleep({ tasks: [{ enabled: true, schedule: { kind } }] }), false);
    assert.equal(canSleep({ tasks: [{ enabled: false, schedule: { kind } }] }), true);
  }
  assert.ok(canSleep({ tasks: [{ enabled: true, schedule: { kind: "manual" } }] }));
});
