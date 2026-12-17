import test from "node:test";
import assert from "node:assert/strict";
import { selectionPosition } from "./position.ts";

const view = { top: 0, left: 0, width: 400, height: 600 };
const bar = { height: 44, width: 200 };
const anchor = { top: 160, bottom: 200, left: 140, width: 120 };

test("prefer above by default or below when requested, centered with a gap", () => {
  assert.deepEqual(selectionPosition(anchor, bar, view, true), { top: 108, left: 100, up: true });
  assert.deepEqual(selectionPosition(anchor, bar, view, false), { top: 208, left: 100, up: false });
});

test("flip near either edge and respect the visual viewport when zoomed", () => {
  const zoom = { ...view, top: 140, left: 90 };
  assert.deepEqual(selectionPosition({ ...anchor, left: 0 }, bar, zoom, true), { top: 208, left: 98, up: false });
  assert.deepEqual(selectionPosition({ ...anchor, top: 550, bottom: 580, left: 340 }, bar, view, false), { top: 498, left: 192, up: true });
});

test("choose the larger gap for a long range and clamp the resized dialog", () => {
  const dialog = { width: 384, height: 250 };
  assert.deepEqual(selectionPosition({ ...anchor, top: 20, bottom: 450 }, dialog, view, true), { top: 342, left: 8, up: false });
  assert.deepEqual(selectionPosition({ ...anchor, top: 120, bottom: 580 }, dialog, view, false), { top: 8, left: 8, up: true });
});
