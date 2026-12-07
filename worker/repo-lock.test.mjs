import test from "node:test";
import assert from "node:assert/strict";
import { lockRepo } from "./run-task.mjs";

test("tasks for one repo take turns; different repos do not wait", async () => {
  const order = [];
  const task = async (name, slug, ms) => {
    const release = await lockRepo(slug);
    order.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name}:end`);
    release();
  };
  await Promise.all([task("a1", "r1", 30), task("a2", "r1", 5), task("b1", "r2", 5)]);
  assert.ok(order.indexOf("a1:end") < order.indexOf("a2:start"), order.join(","));
  assert.ok(order.indexOf("b1:start") < order.indexOf("a1:end"), order.join(","));
});
