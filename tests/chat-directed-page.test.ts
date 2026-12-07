import { expect, test, vi } from "vitest";
import { readDirectedChatPage } from "../src/cli/chat-directed-page.js";

test("a quiet off-room scan advances over nonmatches and doesn't query the unchanged head again", () => {
  const read = vi.fn(() => []);
  expect(readDirectedChatPage(10, 90, read)).toEqual({ events: [], scannedThrough: 90 });
  expect(read).toHaveBeenCalledWith(10, 50);
  expect(readDirectedChatPage(90, 90, read)).toEqual({ events: [], scannedThrough: 90 });
  expect(read).toHaveBeenCalledTimes(1);
});

test("a full page advances only to its last match so later matches are not skipped", () => {
  const fullPage = Array.from({ length: 50 }, (_, i) => ({ event_seq: 11 + i }));
  const read = vi.fn().mockReturnValueOnce(fullPage).mockReturnValueOnce([{ event_seq: 93 }]);
  const first = readDirectedChatPage(10, 120, read);
  expect(first.scannedThrough).toBe(60);
  expect(readDirectedChatPage(first.scannedThrough, 120, read)).toEqual({
    events: [{ event_seq: 93 }], scannedThrough: 120
  });
  expect(read).toHaveBeenLastCalledWith(60, 50);
});

test("an event arriving after the head sample is displayed once", () => {
  const read = vi.fn().mockReturnValueOnce([{ event_seq: 91 }]);
  expect(readDirectedChatPage(10, 90, read)).toEqual({ events: [{ event_seq: 91 }], scannedThrough: 91 });
  expect(readDirectedChatPage(91, 91, read).events).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});
