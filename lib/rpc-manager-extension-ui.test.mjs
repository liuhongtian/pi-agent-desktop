import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, handler = async () => {}) {
  let ui;
  const errors = [];
  const inner = {
    sessionId: "extension-ui-test",
    isStreaming: false, isCompacting: false, isBashRunning: false, isIdle: true,
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {}, abort() {} },
    abortRetry() {}, abortCompaction() {}, abortBranchSummary() {}, dispose() {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    // Use the SDK's actual command dispatch and idle-agent abort paths.
    prompt: AgentSession.prototype.prompt,
    _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    abort: AgentSession.prototype.abort,
    waitForIdle: AgentSession.prototype.waitForIdle,
    _extensionRunner: {
      getCommand: () => ({ handler: () => handler(ui) }),
      createCommandContext: () => ({}),
      emitError: (error) => errors.push(error),
    },
    extensionRunner: {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  ui = wrapper.createExtensionUiContext();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  return { wrapper, ui, events, errors };
}

for (const method of ["select", "confirm", "input", "editor", "custom"]) {
  test(`Stop unwinds a command waiting on ${method} and closes its UI`, async (t) => {
    let continued = false;
    let disposed = 0;
    const { wrapper, events, errors } = setup(t, async (ui) => {
      if (method === "custom") {
        await ui.custom(() => ({ render: () => ["Choose"], dispose: () => { disposed += 1; } }));
      } else {
        await ui[method]("Choose", method === "select" ? ["A", "B"] : "Details");
      }
      continued = true;
    });
    const sending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const request = events.find((event) => event.method === method);
    assert.ok(request);
    assert.equal(wrapper.isRunning(), true);

    await wrapper.send({ type: "abort" });
    await sending;
    await nextTurn();
    assert.equal(continued, false);
    assert.equal(wrapper.isRunning(), false);
    assert.equal(wrapper.pendingUiRequests.size, 0);
    assert.equal(wrapper.pendingUiResponses.size, 0);
    assert.equal(wrapper.activeCustomUis.size, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /cancelled by Stop/);
    assert.ok(events.some((event) => event.id === request.id && (event.type === "extension_ui_closed" || event.closed)));
    assert.ok(events.some((event) => event.type === "prompt_done"));
    assert.equal(disposed, method === "custom" ? 1 : 0);
    const replay = [];
    wrapper.onEvent((event) => replay.push(event))();
    assert.equal(replay.some((event) => event.id === request.id), false);

    // A later explicit command can ask again; answering still resumes it.
    const nextSending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const nextRequest = events.findLast((event) => event.method === method && !event.closed);
    assert.notEqual(nextRequest.id, request.id);
    if (method === "custom") wrapper.closeCustomUi(nextRequest.id, "A");
    else await wrapper.send({ type: "extension_ui_response", id: nextRequest.id, value: "A", confirmed: true });
    await nextSending;
    assert.equal(continued, true);
  });
}

test("normal cancel and caller abort keep UI defaults and notify all subscribers", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const pending = ui.select("Choose", ["A"]);
  const request = events.at(-1);
  await wrapper.send({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.equal(await pending, undefined);
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: request.id });

  const controller = new AbortController();
  const confirm = ui.confirm("Confirm", "Continue?", { signal: controller.signal });
  controller.abort();
  assert.equal(await confirm, false);
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("Stop cancels a custom UI factory that has not mounted yet", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finishFactory;
  let disposed = false;
  const pending = ui.custom(() => new Promise((resolve) => { finishFactory = resolve; }));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await nextTurn();
  await wrapper.send({ type: "abort" });
  await rejected;
  finishFactory({ render: () => ["Late panel"], dispose: () => { disposed = true; } });
  await nextTurn();
  assert.equal(disposed, true);
  assert.equal(events.some((event) => event.method === "custom"), false);
  assert.equal(wrapper.activeCustomUis.size, 0);
  await assert.rejects(ui.select("Reopen after Stop", ["A"]), { name: "AbortError" });
});

test("Stop before custom UI initialization does not invoke the factory", async (t) => {
  const { wrapper, ui } = setup(t);
  let invoked = false;
  const pending = ui.custom(() => { invoked = true; return { render: () => [] }; });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await wrapper.send({ type: "abort" });
  await rejected;
  assert.equal(invoked, false);
});

test("a click on a custom panel reaches the component as pi's TUI sends it", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const seen = [];
  const child = { render: () => [], handleMouse: (event) => { seen.push(["child", event.type, event.x, event.y]); return { handled: true }; } };
  let takesPress = false;
  const pending = ui.custom((_tui, _theme, _keys, done) => ({
    render: () => ["╭──────╮", "│ \x1b[1m日期\x1b[0m ok │"],
    handleMouse: (event) => {
      seen.push([event.type, event.x, event.y, event.button, event.clickCount]);
      if (event.type === "press") {
        return takesPress
          ? { handled: true, target: { component: child, originX: 2, originY: 1, width: 4, height: 1 } }
          : undefined;
      }
      if (event.ctrl) done("clicked");
      return { handled: true };
    },
  }), { overlay: true, overlayOptions: { width: 40 } });
  await nextTurn();
  const { id } = events.findLast((event) => event.method === "custom");
  const click = (extra) => wrapper.send({ type: "extension_ui_mouse", id, row: 1, char: 5, clickCount: 2, ...extra });

  // "│ 日期 " is five characters and seven columns. A press nobody takes gets no release.
  let rendered = events.length;
  await click();
  assert.deepEqual(seen.splice(0), [["press", 7, 1, "left", undefined], ["click", 7, 1, "left", 2]]);
  assert.equal(events.length, rendered + 1, "One render for the whole click");

  // The child a container passed the press to gets the rest, in its own coordinates.
  takesPress = true;
  await click();
  assert.deepEqual(seen.splice(0), [["press", 7, 1, "left", undefined], ["child", "release", 5, 0], ["child", "click", 5, 0]]);

  // Not a place in the panel, or no longer a panel: nothing happens.
  rendered = events.length;
  await click({ row: 9 });
  await click({ char: -1 });
  await click({ id: "gone" });
  assert.deepEqual(seen, []);
  assert.equal(events.length, rendered);

  takesPress = false;
  await click({ ctrl: true });
  assert.equal(await pending, "clicked");
  assert.equal(events.at(-1).closed, true);
});

test("a custom panel without mouse support ignores clicks, and a failing one closes", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const plain = ui.custom(() => ({ render: () => ["Choose"] }));
  await nextTurn();
  const plainId = events.at(-1).id;
  const count = events.length;
  await wrapper.send({ type: "extension_ui_mouse", id: plainId, row: 0, char: 0 });
  assert.equal(events.length, count);
  wrapper.closeCustomUi(plainId, "done");
  assert.equal(await plain, "done");

  const failing = ui.custom(() => ({ render: () => ["Choose"], handleMouse: () => { throw new Error("no"); } }));
  await nextTurn();
  await wrapper.send({ type: "extension_ui_mouse", id: events.at(-1).id, row: 0, char: 0 });
  assert.equal(await failing, undefined);
  assert.equal(events.at(-1).type, "extension_error");
  assert.equal(events.at(-1).error, "no");
});
