import assert from "node:assert/strict";
import { OrbSimulation } from "../src/components/orb/orbPhysics.ts";
import { createOscCoalescer } from "../src/lib/oscCoalesce.ts";

// 1. OrbSimulation.snapshot() reuses a single pre-allocated object across frames.
{
  const sim = new OrbSimulation();
  sim.skipIntro();
  const s1 = sim.snapshot();
  sim.step(0.016, { thinking: false, dormant: false });
  const s2 = sim.snapshot();
  assert.equal(s1, s2, "snapshot() must reuse the same object reference");
  assert.ok(s2.time > 0, "snapshot() must reflect updated simulation time");
}

// 2. OSC coalescer deduplicates identical CWD updates and coalesces rapid bursts.
{
  const cwdCalls = [];
  const promptCalls = [];
  const timers = new Map();
  let nextTimerId = 1;

  const coalescer = createOscCoalescer(
    {
      onCwd: (u) => cwdCalls.push(u),
      onPrompt: (u) => promptCalls.push(u),
    },
    {
      delayMs: 32,
      setTimer: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id);
      },
    }
  );

  const flushAll = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const fn of pending) fn();
  };

  // Identical CWD updates collapse to one.
  coalescer.pushCwd({ path: "/repo", host: "mac" });
  coalescer.pushCwd({ path: "/repo", host: "mac" });
  assert.equal(timers.size, 1, "should schedule one trailing flush");
  flushAll();
  assert.equal(cwdCalls.length, 1);
  assert.deepEqual(cwdCalls[0], { path: "/repo", host: "mac" });

  // Duplicate identical CWD after flush is skipped completely.
  coalescer.pushCwd({ path: "/repo", host: "mac" });
  assert.equal(timers.size, 0, "duplicate CWD should not schedule a flush");

  // Rapid CWD changes keep only the latest.
  coalescer.pushCwd({ path: "/a" });
  coalescer.pushCwd({ path: "/b" });
  coalescer.pushCwd({ path: "/c" });
  flushAll();
  assert.equal(cwdCalls.length, 2);
  assert.deepEqual(cwdCalls[1], { path: "/c" });

  // Rapid OSC 133 updates coalesce while preserving promptSeq count and latest exit code.
  coalescer.pushPrompt({ kind: "A", promptState: "prompt", incrementPromptSeq: true });
  coalescer.pushPrompt({ kind: "B", promptState: "input" });
  coalescer.pushPrompt({ kind: "C", promptState: "running" });
  coalescer.pushPrompt({ kind: "D", promptState: "prompt", lastExitCode: 0 });
  coalescer.pushPrompt({ kind: "A", promptState: "prompt", incrementPromptSeq: true });
  coalescer.pushPrompt({ kind: "D", promptState: "prompt", lastExitCode: 42 });
  assert.equal(promptCalls.length, 0, "updates must be coalesced until flush");
  flushAll();
  assert.equal(promptCalls.length, 1);
  assert.equal(promptCalls[0].promptState, "prompt");
  assert.equal(promptCalls[0].incrementPromptSeq, 2);
  assert.equal(promptCalls[0].lastExitCode, 42);

  // Dispose cancels pending timers and drops unflushed updates.
  coalescer.pushCwd({ path: "/never" });
  coalescer.pushPrompt({ kind: "C", promptState: "running" });
  assert.equal(timers.size, 1);
  coalescer.dispose();
  assert.equal(timers.size, 0, "dispose() must cancel pending timers");
  flushAll();
  assert.equal(cwdCalls.length, 2);
  assert.equal(promptCalls.length, 1);
}

console.log("check-perf-guards: all assertions passed");
