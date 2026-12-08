import test from "node:test";
import assert from "node:assert/strict";
import { initialPrompt, promptHarness } from "../src/tasks/prompt.js";

test("startup prompt capability follows the target executable and argument shape", () => {
  for (const name of ["codex","claude","vibe","pi"]) {
    assert.equal(promptHarness("/opt/bin/"+name, []), name);
    for (const args of [["--print"], ["exec"], ["--resume"], ["--"], ["--model"], ["--model","--help"]]) {
      assert.equal(promptHarness(name,args), undefined);
    }
  }
  assert.equal(promptHarness("pi",["--provider","local","--model","cheap"]), "pi");
  assert.equal(promptHarness("vibe",["--agent","default"]), "vibe");
  assert.equal(promptHarness("bash",["-c"]), undefined);
});

test("only task instructions and JSON context become the initial user message", () => {
  const instructions = "@filename\n--help\r\n\u0000\u001b雪";
  assert.deepEqual(JSON.parse(initialPrompt({version:1,instructions,deduplication_key:"internal",execution:{profile:"routine"}})),
    {instructions, context:{}});
});
