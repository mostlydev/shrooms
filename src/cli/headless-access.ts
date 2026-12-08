import { createInterface } from "node:readline/promises";
import { acknowledgeHeadlessAccess, hasHeadlessAccessAcknowledgment, HEADLESS_ACCESS_NOTICE } from "../headless-access.js";

export function writeHeadlessAccessNotice(): void {
  process.stderr.write(HEADLESS_ACCESS_NOTICE + " Use --restricted to opt out.\n");
}

/** Pass through scripts without consuming stdin or acknowledging on their behalf. */
export async function confirmCliHeadlessAccess(dataDir: string, json: boolean): Promise<void> {
  if (hasHeadlessAccessAcknowledgment(dataDir)) return;
  if (json || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    writeHeadlessAccessNotice();
    return;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const controller = new AbortController();
  prompt.once("close", () => controller.abort());
  try {
    const answer = await prompt.question(HEADLESS_ACCESS_NOTICE + " Continue? [y/N] ", { signal: controller.signal })
      .catch(error => {
        if (!controller.signal.aborted) throw error;
        return "";
      });
    if (!/^y(?:es)?$/i.test(answer.trim())) throw new Error("Launch cancelled. Run again with --restricted to keep permission checks.");
    acknowledgeHeadlessAccess(dataDir);
  } finally {
    prompt.close();
  }
}
