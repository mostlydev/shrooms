import { expect, it, vi } from "vitest";
import { CodexKeeperTurn } from "../src/server/adapters/codex-keeper-turn.js";

function setup() {
  const turn = new CodexKeeperTurn("thread", "question");
  const bind = vi.fn(() => true);
  const item = (value: object, turnId = "turn", threadId = "thread") =>
    turn.observe("item/completed", { threadId, turnId, item: value });
  const echo = (clientId = "question") => item({ type: "userMessage", clientId });
  const answer = (id = "turn", thread = "thread") =>
    item({ type: "agentMessage", phase: "final_answer", text: "reply" }, id, thread);
  const finish = (status = "completed") => turn.observe("turn/completed", { threadId: "thread", turn: { id: "turn", status } });
  return { turn, bind, echo, answer, finish, item };
}

it.each([true, false])("accepts one reply only, submit response first = %s", async first => {
  const { turn, bind, echo, answer, finish, item } = setup();
  if (first) turn.accept("turn", bind);
  echo();
  item({ type: "agentMessage", phase: "commentary", text: "progress" });
  answer();
  finish();
  if (!first) turn.accept("turn", bind);
  turn.accept("turn", bind);
  finish();
  expect(await turn.result).toBe("reply");
  expect(bind).toHaveBeenCalledExactlyOnceWith("turn");
});

it.each(["client", "thread", "turn", "submit", "late", "ambiguous", "failed", "drift", "abort"])(
  "does not route a %s mismatch", async mode => {
    const { turn, bind, echo, answer, finish } = setup();
    echo(mode === "client" ? "stale" : "question");
    if (mode === "late") finish();
    answer(mode === "turn" ? "other" : "turn", mode === "thread" ? "other" : "thread");
    if (mode === "ambiguous") answer();
    if (mode === "abort") turn.abort();
    finish(mode === "failed" ? "failed" : "completed");
    if (mode === "drift") bind.mockReturnValue(false);
    turn.accept(mode === "submit" ? "other" : "turn", bind);
    expect(await turn.result).toBeNull();
  });
