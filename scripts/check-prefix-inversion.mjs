import assert from "node:assert/strict";
import {
  clearPromptState,
  createPrefixInversionState,
  resetForPrompt,
  stepPrefixInversion,
} from "../src/lib/prefixInversion.ts";

const local = { isRemote: false, inAltScreen: false, running: false };

// 1. Column-0 `?? ` triggers suppression and \x7f\x7f erase.
{
  let s = resetForPrompt();
  let r = stepPrefixInversion(s, "?", local);
  assert.equal(r.triggered, false);
  assert.equal(r.suppressByte, false);
  assert.equal(r.next.prefix, "?");
  s = r.next;

  r = stepPrefixInversion(s, "?", local);
  assert.equal(r.triggered, false);
  assert.equal(r.suppressByte, false);
  assert.equal(r.next.prefix, "??");
  s = r.next;

  r = stepPrefixInversion(s, " ", local);
  assert.equal(r.triggered, true);
  assert.equal(r.suppressByte, true);
  assert.equal(r.eraseSequence, "\x7f\x7f");
  assert.equal(r.next.atEmptyPrompt, false);
  assert.equal(r.next.prefix, "");
}

// 2. Leading-space bailout: ` ?? ` never triggers.
{
  let s = resetForPrompt();
  for (const ch of [" ", "?", "?", " "]) {
    const r = stepPrefixInversion(s, ch, local);
    assert.equal(r.triggered, false);
    assert.equal(r.suppressByte, false);
    s = r.next;
  }
  assert.equal(s.atEmptyPrompt, false);
}

// 3. Mid-line typing and paste ignore.
{
  let s = resetForPrompt();
  s = stepPrefixInversion(s, "l", local).next;
  assert.equal(s.atEmptyPrompt, false);
  for (const ch of ["?", "?", " "]) {
    const r = stepPrefixInversion(s, ch, local);
    assert.equal(r.triggered, false);
    s = r.next;
  }

  const pasted = stepPrefixInversion(resetForPrompt(), "?? ", local);
  assert.equal(pasted.triggered, false);
  assert.equal(pasted.suppressByte, false);
  assert.equal(pasted.next.atEmptyPrompt, false);
}

// 4. Remote, alt-screen, and running states ignore trigger.
for (const ctx of [
  { isRemote: true, inAltScreen: false, running: false },
  { isRemote: false, inAltScreen: true, running: false },
  { isRemote: false, inAltScreen: false, running: true },
]) {
  let s = resetForPrompt();
  for (const ch of ["?", "?", " "]) {
    const r = stepPrefixInversion(s, ch, ctx);
    assert.equal(r.triggered, false);
    assert.equal(r.suppressByte, false);
    s = r.next;
  }
}

// 5. Backspace or Enter cancels partial prefix; next prompt resets cleanly.
{
  let s = resetForPrompt();
  s = stepPrefixInversion(s, "?", local).next;
  s = stepPrefixInversion(s, "\x7f", local).next;
  assert.equal(s.atEmptyPrompt, false);
  assert.equal(s.prefix, "");
  assert.equal(stepPrefixInversion(s, "?", local).next.prefix, "");

  s = clearPromptState();
  assert.equal(s.atEmptyPrompt, false);

  s = resetForPrompt();
  s = stepPrefixInversion(s, "?", local).next;
  s = stepPrefixInversion(s, "?", local).next;
  const triggered = stepPrefixInversion(s, " ", local);
  assert.equal(triggered.triggered, true);

  assert.equal(createPrefixInversionState().atEmptyPrompt, false);
}

console.log("check-prefix-inversion: all assertions passed");
