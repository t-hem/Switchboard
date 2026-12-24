// The title rules a PTY follows when its binding reports a conversation.
import assert from "node:assert/strict";
import test from "node:test";

const { conversationTitle } = await import("../src/sessions.ts");

test("the first report adopts a title given before the binding reported", () => {
  assert.deepEqual(conversationTitle({ first: true, current: "mine", saved: undefined, source: "start" }), { title: "mine", adopt: "mine" });
});

test("a saved title wins over the PTY's title, and is not overwritten", () => {
  assert.deepEqual(conversationTitle({ first: true, current: "mine", saved: "theirs", source: "resume" }), { title: "theirs" });
});

test("clear, new and fork never adopt: the named conversation is not the one reported", () => {
  for (const source of ["clear", "new", "fork"])
    assert.deepEqual(conversationTitle({ first: true, current: "mine", saved: undefined, source }), { title: undefined });
});

test("a later change shows the new conversation's saved title, or none", () => {
  assert.deepEqual(conversationTitle({ first: false, current: "old", saved: "next", source: "resume" }), { title: "next" });
  assert.deepEqual(conversationTitle({ first: false, current: "old", saved: undefined, source: "resume" }), { title: undefined });
});

test("with no title anywhere nothing is adopted", () => {
  assert.deepEqual(conversationTitle({ first: true, current: undefined, saved: undefined, source: "start" }), { title: undefined });
});
