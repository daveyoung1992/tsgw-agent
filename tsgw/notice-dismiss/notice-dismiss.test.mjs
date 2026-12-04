import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("../../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { react: shimPath } });
const { renderHook } = await import(shimPath);
const { useNoticeDismiss } = await jiti.import("./useNoticeDismiss.ts");

const { noticeReducer } = await jiti.import("../../lib/notice-queue.ts");
const notice = (id, exiting = false) => ({ id, message: id, type: "info", exiting });
function setup(visible, pending = [], paused = null) {
  const state = { value: { visible, pending }, paused };
  const dispatchNotice = (action) => { state.value = noticeReducer(state.value, action); };
  const setPausedNoticeId = (update) => { state.paused = update(state.paused); };
  const hook = renderHook(() => useNoticeDismiss(dispatchNotice, setPausedNoticeId));
  return { state, dismiss: hook.result };
}
const ids = (items) => Array.from(items, (item) => item.id);

test("dismissing a newer card preserves older cards and their pause", () => {
  const { state, dismiss } = setup([notice("first"), notice("second")], [], "first");
  dismiss("second");
  assert.deepEqual(ids(state.value.visible), ["first"]);
  assert.equal(state.paused, "first");
  dismiss("second");
  assert.deepEqual(ids(state.value.visible), ["first"], "repeated dismissal is safe");
});

test("dismissing the focused card clears its pause and fills the pending slot", () => {
  const visible = [notice("first", true), ...["second", "third", "fourth", "fifth"].map((id) => notice(id))];
  const { state, dismiss } = setup(visible, [notice("sixth")], "third");
  dismiss("third");
  assert.deepEqual(ids(state.value.visible), ["first", "second", "fourth", "fifth", "sixth"]);
  assert.equal(state.value.visible[0].exiting, true, "existing expiry animation remains intact");
  assert.equal(state.value.pending.length, 0);
  assert.equal(state.paused, null);
});

test("dismissing the last card empties the shelf without changing its contents", () => {
  const original = notice("only");
  const { state, dismiss } = setup([original], [], "only");
  dismiss("only");
  assert.equal(state.value.visible.length, 0);
  assert.equal(state.paused, null);
  assert.deepEqual(original, notice("only"));
});
