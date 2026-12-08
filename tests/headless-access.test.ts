import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { confirmCliHeadlessAccess } from "../src/cli/headless-access.js";
import { acknowledgeHeadlessAccess, confirmPortalHeadlessAccess, hasHeadlessAccessAcknowledgment } from "../src/headless-access.js";

test("the portal and CLI share acknowledgment only within the same profile", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-headless-access-"));
  const first = path.join(temp, "first");
  const second = path.join(temp, "second");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await confirmCliHeadlessAccess(first, true);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("full access"));
    expect(hasHeadlessAccessAcknowledgment(first)).toBe(false);
    expect(() => confirmPortalHeadlessAccess(first, false)).toThrow(expect.objectContaining({
      code: "headless_access_confirmation_required"
    }));
    expect(fs.existsSync(first)).toBe(false);

    confirmPortalHeadlessAccess(first, true);
    expect(hasHeadlessAccessAcknowledgment(first)).toBe(true);
    stderr.mockClear();
    await confirmCliHeadlessAccess(first, true);
    expect(stderr).not.toHaveBeenCalled();
    expect(() => confirmPortalHeadlessAccess(first, false)).not.toThrow();
    expect(hasHeadlessAccessAcknowledgment(second)).toBe(false);

    acknowledgeHeadlessAccess(second);
    expect(() => confirmPortalHeadlessAccess(second, false)).not.toThrow();
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(second, "headless-full-access-ack-v1")).mode & 0o777).toBe(0o600);
    }
  } finally {
    stderr.mockRestore();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
