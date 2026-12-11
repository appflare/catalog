import { describe, expect, it } from "vitest";
import {
  type CfRequest,
  type CfResponse,
  cleanupCiInstall,
  DEPLOY_RETRY_DELAYS_MS,
  deployWithRetries,
  transientDeployFailure,
  type WranglerRun,
} from "./ci-install.ts";

const ESC = String.fromCharCode(27);

/** wrangler's error box, coloured as in a CI log. */
function wranglerError(title: string, note: string): string {
  return [
    `${ESC}[31m✘ ${ESC}[41;31m[${ESC}[41;97mERROR${ESC}[41;31m]${ESC}[0m ${ESC}[1m${title}${ESC}[0m`,
    "",
    `  ${note}`,
    "  ",
    `  If you think this is a bug, please open an issue at: ${ESC}[4mhttps://github.com/cloudflare/workers-sdk/issues/new/choose${ESC}[0m`,
    "",
  ].join("\n");
}

/** A nightly deploy that failed right after its upload (ci-jina-mcp-nightly, 2026-12-10). */
const UPLOADED_THEN_10007 = [
  " ⛅️ wrangler 4.136.2",
  "────────────────────",
  "Total Upload: 2553.93 KiB / gzip: 430.25 KiB",
  "Worker Startup Time: 90 ms",
  "Uploaded ci-jina-mcp-nightly (1.47 sec)",
  "",
  wranglerError(
    "A request to the Cloudflare API failed.",
    "This Worker does not exist on your account. [code: 10007]",
  ),
].join("\n");

/** wrangler provisioning a queue the check had just created (ci-microfeed-nightly). */
const OWN_QUEUE_TAKEN = [
  "Provisioning WEBHOOK_QUEUE (Queue)...",
  "Resource name found in config: ci-microfeed-nightly-webhook-queue",
  '🌀 Creating new Queue "ci-microfeed-nightly-webhook-queue"...',
  "",
  wranglerError(
    "A request to the Cloudflare API (/accounts/***/queues) failed.",
    "Queue name 'ci-microfeed-nightly-webhook-queue' is already taken. Please use a different name and try again. [code: 11009]",
  ),
].join("\n");

/** D1 unavailable while wrangler created a database (ci-ternssh-b20f6071b). */
const D1_UNAVAILABLE = [
  "Provisioning DB (D1 Database)...",
  "Resource name found in config: ci-ternssh-b20f6071b-db",
  '🌀 Creating new D1 Database "ci-ternssh-b20f6071b-db"...',
  "",
  wranglerError(
    "A request to the Cloudflare API (/accounts/***/d1/database) failed.",
    "Upstream service unavailable [code: 7009]",
  ),
].join("\n");

describe("transientDeployFailure", () => {
  it("retries code 10007 after wrangler uploaded the Worker", () => {
    expect(transientDeployFailure(UPLOADED_THEN_10007, "ci-jina-mcp-nightly", [])).toBe(
      "Cloudflare did not find ci-jina-mcp-nightly right after uploading it (code 10007)",
    );
  });

  it("does not retry code 10007 before an upload of that Worker", () => {
    const before = wranglerError(
      "A request to the Cloudflare API failed.",
      "This Worker does not exist on your account. [code: 10007]",
    );
    expect(transientDeployFailure(before, "ci-jina-mcp-nightly", [])).toBeNull();
    // Another Worker's upload (one whose name starts the same) does not count.
    const other = UPLOADED_THEN_10007.replace(
      "Uploaded ci-jina-mcp-nightly (",
      "Uploaded ci-jina-mcp-nightly-jobs (",
    );
    expect(transientDeployFailure(other, "ci-jina-mcp-nightly", [])).toBeNull();
  });

  it("retries code 11009 only for a queue the check created", () => {
    expect(
      transientDeployFailure(OWN_QUEUE_TAKEN, "ci-microfeed-nightly", [
        "ci-microfeed-nightly-webhook-queue",
      ]),
    ).toBe(
      "wrangler did not see the queue ci-microfeed-nightly-webhook-queue this check had just created (code 11009)",
    );
    expect(
      transientDeployFailure(OWN_QUEUE_TAKEN, "ci-microfeed-nightly", ["ci-other-queue"]),
    ).toBeNull();
  });

  it("retries an unavailable API (code 7009)", () => {
    expect(transientDeployFailure(D1_UNAVAILABLE, "ci-ternssh-b20f6071b", [])).toBe(
      "the Cloudflare API was unavailable (code 7009)",
    );
  });

  it("never retries a configuration error", () => {
    for (const output of [
      `Uploaded ci-x-pr1 (1.00 sec)\n${wranglerError(
        "A request to the Cloudflare API (/accounts/***/workers/scripts/ci-x-pr1) failed.",
        "Your Worker exceeded the size limit of 3 MiB. [code: 10027]",
      )}`,
      wranglerError(
        "A request to the Cloudflare API (/accounts/***/workers/scripts/ci-x-pr1/schedules) failed.",
        "Exceeded the account's limit of cron triggers. [code: 10070]",
      ),
      '✘ [ERROR] Could not resolve "./missing.js"',
    ]) {
      expect(transientDeployFailure(output, "ci-x-pr1", ["ci-x-pr1-queue"])).toBeNull();
    }
  });
});

describe("deployWithRetries", () => {
  function runs(...results: WranglerRun[]) {
    const deploys: number[] = [];
    const sleeps: number[] = [];
    const logs: string[] = [];
    let i = 0;
    const options = {
      worker: "ci-jina-mcp-nightly",
      ownQueues: [] as string[],
      deploy: async () => {
        deploys.push(i);
        const result = results[Math.min(i, results.length - 1)] as WranglerRun;
        i++;
        return result;
      },
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      log: (message: string) => {
        logs.push(message);
      },
    };
    return { options, deploys, sleeps, logs };
  }
  const ok: WranglerRun = { status: 0, output: "Uploaded ci-jina-mcp-nightly (1.00 sec)\n" };
  const raced: WranglerRun = { status: 1, output: UPLOADED_THEN_10007 };

  it("deploys the same Worker again after a passing failure, and says why", async () => {
    const { options, deploys, sleeps, logs } = runs(raced, ok);
    await deployWithRetries(options);
    expect(deploys).toHaveLength(2);
    expect(sleeps).toEqual([10_000]);
    expect(logs).toEqual([
      "retrying the deploy of ci-jina-mcp-nightly in 10 s (retry 1 of 3): wrangler deploy --strict " +
        "failed (exit 1) because Cloudflare did not find ci-jina-mcp-nightly right after uploading it " +
        "(code 10007), a passing failure on Cloudflare's side",
    ]);
  });

  it("does not retry any other failure", async () => {
    const { options, deploys, sleeps } = runs({ status: 1, output: "✘ [ERROR] Build failed" });
    await expect(deployWithRetries(options)).rejects.toThrow(
      /^wrangler deploy --strict failed \(exit 1\)$/,
    );
    expect(deploys).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry a wrangler that could not start", async () => {
    const { options, deploys } = runs({ status: null, output: "", error: "spawn ENOENT" });
    await expect(deployWithRetries(options)).rejects.toThrow(
      "wrangler deploy --strict failed: spawn ENOENT",
    );
    expect(deploys).toHaveLength(1);
  });

  it("stops after a bounded number of retries, with growing waits", async () => {
    const { options, deploys, sleeps, logs } = runs(raced);
    await expect(deployWithRetries(options)).rejects.toThrow(
      "wrangler deploy --strict failed (exit 1) after 3 retries",
    );
    expect(deploys).toHaveLength(1 + DEPLOY_RETRY_DELAYS_MS.length);
    expect(sleeps).toEqual([10_000, 20_000, 40_000]);
    expect(logs.map((l) => l.match(/retry \d of \d/)?.[0])).toEqual([
      "retry 1 of 3",
      "retry 2 of 3",
      "retry 3 of 3",
    ]);
  });

  it("fails on a configuration error that follows a retry", async () => {
    const { options, deploys } = runs(raced, { status: 1, output: "✘ [ERROR] Build failed" });
    await expect(deployWithRetries(options)).rejects.toThrow(
      "wrangler deploy --strict failed (exit 1) after 1 retry",
    );
    expect(deploys).toHaveLength(2);
  });
});

/**
 * An account whose queue list and Worker settings keep showing what was
 * deleted for `lag` more reads, as Cloudflare's do for a while.
 */
function laggingAccount(lag: number) {
  const ok = (result: unknown): CfResponse => ({ status: 200, body: { success: true, result } });
  const notFound: CfResponse = {
    status: 404,
    body: { success: false, errors: [{ code: 11000, message: "not found" }] },
  };
  const state = { worker: true, queue: true, staleWorkerReads: 0, staleQueueReads: 0 };
  const calls: string[] = [];
  const request: CfRequest = async (method, p) => {
    calls.push(`${method} ${p}`);
    if (p === "/workers/scripts/ci-mf-nightly?force=true") {
      if (state.worker) {
        state.worker = false;
        state.staleWorkerReads = lag;
      }
      return ok(null);
    }
    if (p === "/workers/scripts/ci-mf-nightly/settings") {
      if (state.worker || state.staleWorkerReads-- > 0) return ok({});
      return notFound;
    }
    if (p === "/queues?page=1&name=ci-mf-nightly-webhook-queue") {
      const listed = state.queue || state.staleQueueReads-- > 0;
      return ok(listed ? [{ queue_id: "q1", queue_name: "ci-mf-nightly-webhook-queue" }] : []);
    }
    if (p === "/queues/q1/consumers") {
      return state.queue ? ok([]) : notFound;
    }
    if (p === "/queues/q1" && method === "DELETE") {
      if (!state.queue) return notFound;
      state.queue = false;
      state.staleQueueReads = lag;
      return ok(null);
    }
    throw new Error(`unexpected ${method} ${p}`);
  };
  return { request, state, calls };
}

describe("cleanup of what Cloudflare still lists after a delete", () => {
  const plan = {
    name: "ci-mf-nightly",
    resources: [
      { type: "queue" as const, name: "ci-mf-nightly-webhook-queue", binding: "WEBHOOK_QUEUE" },
    ],
  } as Parameters<typeof cleanupCiInstall>[1];

  it("checks again until the lists catch up", async () => {
    const account = laggingAccount(3);
    const sleeps: number[] = [];
    const settle = {
      rounds: 6,
      intervalMs: 5_000,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    };
    expect(await cleanupCiInstall(account.request, plan, settle)).toEqual([]);
    // Both stay listed for three more reads after their delete.
    expect(sleeps).toEqual([5_000, 5_000, 5_000]);
    // A queue still listed is deleted again; Cloudflare answers 404 for it.
    expect(account.calls.filter((c) => c === "DELETE /queues/q1")).toHaveLength(2);
  });

  it("does not report a failed delete of something that is gone by the last check", async () => {
    const account = laggingAccount(0);
    account.state.queue = false;
    const request: CfRequest = async (method, p, body) =>
      method === "DELETE" && p.startsWith("/workers/scripts/")
        ? { status: 500, body: { success: false, errors: [{ code: 10013, message: "unknown" }] } }
        : account.request(method, p, body);
    account.state.worker = false;
    const settle = { rounds: 3, intervalMs: 5_000, sleep: async () => {} };
    expect(await cleanupCiInstall(request, plan, settle)).toEqual([]);
  });

  it("takes a listed queue that is gone by id as having no consumers left", async () => {
    // The queue is already deleted; the list still shows its id.
    const account = laggingAccount(1);
    account.state.queue = false;
    account.state.staleQueueReads = 1;
    account.state.worker = false;
    const settle = { rounds: 3, intervalMs: 5_000, sleep: async () => {} };
    expect(await cleanupCiInstall(account.request, plan, settle)).toEqual([]);
    expect(account.calls).toContain("GET /queues/q1/consumers");
  });

  it("reports what is still listed after the last check", async () => {
    const account = laggingAccount(100);
    const settle = { rounds: 3, intervalMs: 5_000, sleep: async () => {} };
    expect(await cleanupCiInstall(account.request, plan, settle)).toEqual([
      "Worker ci-mf-nightly still exists (HTTP 200)",
      "queue ci-mf-nightly-webhook-queue still exists",
    ]);
  });
});
