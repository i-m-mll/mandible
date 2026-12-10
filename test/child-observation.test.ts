// @vitest-environment node
import { expect, it } from "vitest";
import { childOutput } from "../src/child-observation.js";

it("fails a child whose timeout fires after it exited 0 but before its output was read", async () => {
  // The shell exits 0 at once; its output arrives after the timeout, as a
  // starved event loop delays the read of an exited Git child (issue 543ec2d).
  const read = childOutput("sh", ["-c", "(sleep 0.3; echo refs/heads/main) & exit 0"], { encoding: "utf8", timeout: 50 });
  await expect(read).rejects.toMatchObject({ code: "ETIMEDOUT" });
});
