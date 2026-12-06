import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// @ts-ignore Node's native TypeScript runner requires the explicit .ts extension.
import { OrxBackend, computeHelloProof, mapOrxRunToSnapshot, parseSseChunk, resolveServerDescriptorPath, verifyHelloResponse } from "../orx-backend.ts";
// @ts-ignore Node's native TypeScript runner requires the explicit .ts extension.
import type { ServerDescriptor } from "../orx-backend.ts";
// @ts-ignore Node's native TypeScript runner requires the explicit .ts extension.
import type { ExperimentsSettings } from "../../shared/settings.ts";
// @ts-ignore Node's native TypeScript runner requires the explicit .ts extension.
import { captureImmutableSnapshot, resolveGitProjectRoot, safeSnapshotSlug, syncOrxExperimentBranch } from "../snapshot.ts";

interface RecordedRequest {
  method: string;
  url: URL;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface MockServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

async function mockServer(
  handler: (request: RecordedRequest, response: http.ServerResponse) => void | Promise<void>,
): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: new URL(req.url ?? "/", "http://127.0.0.1"),
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(recorded);
    try {
      await handler(recorded, res);
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function json(response: http.ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(value));
}

function sampleRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "run-1",
    experimentId: "exp-1",
    projectId: "proj-1",
    status: "running",
    command: "python train.py",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    startedAt: 1_700_000_001_000,
    contact: { type: "live" },
    backendJson: JSON.stringify({ kind: "local" }),
    ...overrides,
  };
}

test("computeHelloProof matches OpenResearch's HMAC construction", () => {
  const proof = computeHelloProof("token", "instance", "nonce");
  assert.match(proof, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(Buffer.from(proof, "base64").length, 32);
  assert.notEqual(proof, computeHelloProof("other", "instance", "nonce"));
  assert.notEqual(proof, computeHelloProof("token", "other", "nonce"));
  assert.notEqual(proof, computeHelloProof("token", "instance", "other"));
});

test("verifyHelloResponse accepts the matching proof and rejects mismatches", () => {
  const descriptor: Pick<ServerDescriptor, "token" | "instance"> = {
    token: "secret-token",
    instance: "instance-1",
  };
  const nonce = "nonce-1";
  const hello = {
    instance: "instance-1",
    proto: 2,
    version: "0.2.30",
    proof: computeHelloProof(descriptor.token, descriptor.instance, nonce),
  };
  assert.equal(verifyHelloResponse(descriptor, nonce, hello), true);
  assert.equal(verifyHelloResponse(descriptor, "other", hello), false);
  assert.equal(verifyHelloResponse({ ...descriptor, instance: "other" }, nonce, hello), false);
  assert.equal(verifyHelloResponse({ ...descriptor, token: "other" }, nonce, hello), false);
  assert.equal(verifyHelloResponse(descriptor, nonce, { ...hello, proto: 1 }), false);
  assert.equal(verifyHelloResponse(descriptor, nonce, { ...hello, proof: "short" }), false);
  assert.equal(verifyHelloResponse(descriptor, nonce, null), false);
});

test("parseSseChunk handles CRLF, multi-line data, comments and split chunks", () => {
  const first = parseSseChunk(
    'event: run\r\ndata: {"a":1}\r\n\r\nevent: log\ndata: line1\n: keep-alive\ndata: line2\n\npartial',
  );
  assert.equal(first.frames.length, 2);
  assert.deepEqual(first.frames[0], { event: "run", data: '{"a":1}' });
  assert.deepEqual(first.frames[1], { event: "log", data: "line1\nline2" });
  assert.equal(first.rest, "partial");

  const partial = parseSseChunk("data: par");
  assert.equal(partial.rest, "data: par");
  const second = parseSseChunk(`${partial.rest}tial\n\n`);
  assert.equal(second.frames.length, 1);
  assert.deepEqual(second.frames[0], { event: "message", data: "partial" });
  assert.equal(second.rest, "");

  const comments = parseSseChunk(": keep-alive\n\n");
  assert.equal(comments.frames.length, 0);
});

test("mapOrxRunToSnapshot keeps phase and contact orthogonal", () => {
  const unreachable = mapOrxRunToSnapshot(
    sampleRun({
      status: "running",
      contact: { type: "unreachable", since: 42, cause: "ssh reset" },
    }),
  );
  assert.equal(unreachable.phase, "running");
  assert.deepEqual(unreachable.contact, {
    type: "unreachable",
    since: 42,
    cause: "ssh reset",
  });

  const doneNeedsAuth = mapOrxRunToSnapshot(
    sampleRun({
      status: "done",
      exitCode: 0,
      contact: { type: "needs_auth", since: 7, cause: "key expired" },
    }),
  );
  assert.equal(doneNeedsAuth.phase, "done");
  assert.equal(doneNeedsAuth.exitCode, 0);
  assert.equal(doneNeedsAuth.contact.type, "needs_auth");

  const lost = mapOrxRunToSnapshot(
    sampleRun({
      status: "lost",
      contact: { type: "unreconciled", since: 9, detail: "no supervisor" },
      lostReason: "host vanished",
    }),
  );
  assert.equal(lost.phase, "lost");
  assert.equal(lost.contact.type, "unreconciled");
  assert.equal(lost.lostReason, "host vanished");

  const stopping = mapOrxRunToSnapshot(
    sampleRun({
      status: "running",
      cancelling: true,
      contact: { type: "stopping", since: 11, count: 2 },
    }),
  );
  assert.equal(stopping.phase, "running");
  assert.equal(stopping.cancelling, true);
  assert.deepEqual(stopping.contact, { type: "stopping", since: 11, count: 2 });

  const cancelled = mapOrxRunToSnapshot(
    sampleRun({ status: "cancelled", cancelling: true, cancelReason: "user" }),
  );
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(cancelled.cancelling, true);
  assert.equal(cancelled.cancelReason, "user");
});

test("mapOrxRunToSnapshot maps backend, metrics and flags", () => {
  const snapshot = mapOrxRunToSnapshot(
    sampleRun({
      status: "running",
      host: "gpu-node-1",
      backendJson: JSON.stringify({ kind: "slurm_job", namespace: "cluster" }),
      monitor: {
        latest: { loss: 0.42, accuracy: 0.91, ignored: "nope" },
        flags: [
          {
            id: "flag-1",
            severity: "warning",
            title: "Loss rose",
            text: "Loss rose at step 18",
            state: "kept",
            choice: { c: "keep", reason: "known" },
            at: 123,
          },
          {
            id: "flag-2",
            template: "**Accuracy** dropped",
            state: "asking",
          },
        ],
      },
      resultMarkdown: "## Result",
    }),
  );

  assert.equal(snapshot.backendKind, "slurm_job");
  assert.equal(snapshot.backendLabel, "Slurm (gpu-node-1)");
  assert.equal(snapshot.host, "gpu-node-1");
  assert.deepEqual(
    snapshot.metrics.map((point) => point.key).sort(),
    ["accuracy", "loss"],
  );
  assert.equal(snapshot.metrics.find((point) => point.key === "loss")?.value, 0.42);
  assert.equal(snapshot.flags.length, 2);
  assert.equal(snapshot.flags[0].settled, true);
  assert.equal(snapshot.flags[0].choice, "keep");
  assert.equal(snapshot.flags[1].settled, false);
  assert.equal(snapshot.flags[1].title, "Accuracy dropped");
  assert.equal(snapshot.resultMarkdown, "## Result");
});

test("mapOrxRunToSnapshot extracts metrics, scale/units, step, and singular flag from orx monitor summary", () => {
  const snapshot = mapOrxRunToSnapshot({
    id: "run-monitor-1",
    experimentId: "exp-1",
    projectId: "proj-1",
    status: "done",
    command: "bash train.sh",
    monitor: {
      stage: { name: "train", done: 30, of: 30, unit: "steps" },
      headline: { name: "eval_accuracy", label: "Eval Acc", value: 0.75 },
      bindings: {
        loss: 0.0417,
        eval_accuracy: 0.75,
        step_time: 13.6,
        "loss.vs": null,
        "count:oom": 0,
      },
      signals: {
        eval_accuracy: { label: "Eval Acc", unit: "%", scale: 100 },
        loss: { label: "Train Loss" },
        step_time: { label: "Step Time", unit: "s" },
      },
      flag: {
        id: "flag-summary-1",
        state: "open",
        text: "Loss spiked at step 25.",
      },
    },
  });

  assert.deepEqual(snapshot.metrics, [
    { key: "eval_accuracy", value: 75, step: 30, unit: "%" },
    { key: "loss", value: 0.0417, step: 30, unit: null },
    { key: "step_time", value: 13.6, step: 30, unit: "s" },
  ]);
  assert.equal(snapshot.flags.length, 1);
  assert.equal(snapshot.flags[0]?.id, "flag-summary-1");
  assert.equal(snapshot.flags[0]?.settled, false);
});

test("OrxBackend talks to the v2 API with bearer auth and snake_case run args", async () => {
  const server = await mockServer((request, response) => {
    switch (`${request.method} ${request.url.pathname}`) {
      case "GET /api/v2/runs/run-1":
        return json(response, sampleRun());
      case "GET /api/v2/runs":
        return json(response, { runs: [sampleRun()], titles: {} });
      case "POST /api/v2/runs":
        return json(response, sampleRun({ id: "run-2", status: "submitting" }));
      case "POST /api/v2/runs/run-1/cancel":
        return json(response, sampleRun({ status: "cancelled", cancelling: false }));
      case "GET /api/v2/runs/run-1/log": {
        const start = Number(request.url.searchParams.get("start"));
        const end = Number(request.url.searchParams.get("end"));
        if (start === 0 && end === 1) {
          return json(response, {
            kind: "data",
            len: 10,
            ident: "1-2",
            start: 0,
            data: Buffer.from("h").toString("base64"),
            eof: false,
          });
        }
        return json(response, {
          kind: "data",
          len: 10,
          ident: "1-2",
          start,
          data: Buffer.from("end").toString("base64"),
          eof: true,
        });
      }
      case "POST /api/v2/runs/run-1/flag":
        return json(response, {
          flag: { id: "flag-1" },
          run: sampleRun({ status: "running" }),
        });
      case "GET /api/compute/hosts":
        return json(response, [
          {
            alias: "cluster-a",
            root: "/home/me/repo",
            status: "live",
            class: "key",
            sinceMs: 1,
            nextRetryMs: null,
            cause: null,
          },
        ]);
      case "POST /api/compute/hosts/cluster-a/retry":
        return json(response, {
          alias: "cluster-a",
          root: "/home/me/repo",
          status: "connecting",
          class: "key",
          sinceMs: 2,
          nextRetryMs: 3,
          cause: null,
        });
      default:
        json(response, { error: `unexpected ${request.method} ${request.url.pathname}` }, 500);
    }
  });

  try {
    const backend = new OrxBackend({}, { baseUrl: server.url, token: "test-token" });

    const run = await backend.getRun("run-1");
    assert.equal(run?.orxRunId, "run-1");
    assert.equal(run?.phase, "running");

    const missingServer = await mockServer((_request, response) =>
      json(response, { error: "not found" }, 404),
    );
    try {
      const missing = new OrxBackend({}, { baseUrl: missingServer.url, token: "t" });
      assert.equal(await missing.getRun("nope"), null);
    } finally {
      await missingServer.close();
    }

    const runs = await backend.listRuns({ orxProjectId: "proj-1", orxExperimentId: "exp-1" });
    assert.equal(runs.length, 1);
    const listRequest = server.requests.find(
      (request) => request.method === "GET" && request.url.pathname === "/api/v2/runs",
    );
    assert.equal(listRequest?.url.searchParams.get("project"), "proj-1");
    assert.equal(listRequest?.url.searchParams.get("experiment"), "exp-1");

    const submitted = await backend.submitRun({
      orxProjectId: "proj-1",
      orxExperimentId: "exp-1",
      projectRoot: "/tmp/project",
      backend: "local",
      host: "gpu-node-1",
      flavor: "a100",
      cpus: 8,
      mem: "32G",
      timeout: "1h",
    });
    assert.equal(submitted.orxRunId, "run-2");
    const submitRequest = server.requests.find(
      (request) => request.method === "POST" && request.url.pathname === "/api/v2/runs",
    );
    assert.deepEqual(JSON.parse(submitRequest?.body ?? "{}"), {
      exp_id: "exp-1",
      backend: "local",
      no_container: false,
      force: false,
      forwarded: true,
      telemetry_suppressed: false,
      host: "gpu-node-1",
      flavor: "a100",
      cpus: 8,
      mem: "32G",
      timeout: "1h",
    });

    // Omitting `backend` leaves the field out of POST /api/v2/runs so OpenResearch
    // applies its own project -> machine -> local default and fails closed.
    await backend.submitRun({
      orxProjectId: "proj-1",
      orxExperimentId: "exp-1",
      projectRoot: "/tmp/project",
    });
    const defaultSubmitRequest = server.requests
      .filter((request) => request.method === "POST" && request.url.pathname === "/api/v2/runs")
      .at(-1);
    const defaultBody = JSON.parse(defaultSubmitRequest?.body ?? "{}") as Record<string, unknown>;
    assert.equal("backend" in defaultBody, false);
    assert.equal(defaultBody.exp_id, "exp-1");

    const cancelled = await backend.cancelRun("run-1", "because");
    assert.equal(cancelled.phase, "cancelled");
    const cancelRequest = server.requests.find(
      (request) =>
        request.method === "POST" && request.url.pathname === "/api/v2/runs/run-1/cancel",
    );
    assert.deepEqual(JSON.parse(cancelRequest?.body ?? "{}"), { reason: "because" });

    const logs = await backend.readLogs("run-1", { tailBytes: 3 });
    assert.equal(logs.text, "end");
    assert.equal(logs.start, 7);
    assert.equal(logs.end, 10);
    assert.equal(logs.totalBytes, 10);
    assert.equal(logs.truncated, true);
    assert.equal(logs.ident, "1-2");

    const chosen = await backend.chooseFlag("run-1", "flag-1", "keep", "fine");
    assert.equal(chosen.orxRunId, "run-1");
    const flagRequest = server.requests.find(
      (request) =>
        request.method === "POST" && request.url.pathname === "/api/v2/runs/run-1/flag",
    );
    assert.deepEqual(JSON.parse(flagRequest?.body ?? "{}"), {
      flagId: "flag-1",
      choice: "keep",
      reason: "fine",
    });

    const hosts = await backend.listComputeHosts();
    assert.equal(hosts[0].alias, "cluster-a");
    assert.equal(hosts[0].status, "live");
    assert.equal(hosts[0].authClass, "key");

    const retried = await backend.retryComputeHost("cluster-a");
    assert.equal(retried.status, "connecting");
    assert.equal(retried.nextRetryMs, 3);

    for (const request of server.requests) {
      assert.equal(request.headers.authorization, "Bearer test-token");
    }
  } finally {
    await server.close();
  }
});

test("OrxBackend.subscribeEvents forwards run, log and flag events", async () => {
  const server = await mockServer((request, response) => {
    if (request.url.pathname !== "/api/v2/events") {
      return json(response, { error: "unexpected" }, 500);
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const write = (event: string, data: unknown) => {
      response.write(`event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`);
    };
    write("run", sampleRun({ event: "changed" }));
    response.write(
      `event: run\ndata: ${JSON.stringify(sampleRun({ file: { name: "stdout" }, len: 128 }))}\n\n`,
    );
    write("flag_changed", sampleRun());
  });

  const controller = new AbortController();
  const events: string[] = [];
  const backend = new OrxBackend({}, { baseUrl: server.url, token: "test-token" });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE test timed out")), 5_000);
      backend
        .subscribeEvents(
          (event) => {
            events.push(event.type);
            if (events.length >= 3) controller.abort();
          },
          controller.signal,
          { orxRunId: "run-1", follow: true },
        )
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((error) => {
          clearTimeout(timer);
          reject(error);
        });
    });

    assert.deepEqual(events, ["run_changed", "log_grew", "flag_changed"]);
    const eventRequest = server.requests[0];
    assert.equal(eventRequest.url.searchParams.get("run"), "run-1");
    assert.equal(eventRequest.url.searchParams.get("follow"), "true");
  } finally {
    await server.close();
  }
});

test("resolveGitProjectRoot maps worktrees to the shared main repository", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-snapshot-"));
  try {
    const repo = path.join(temporary, "repo");
    await fs.mkdir(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
    await fs.writeFile(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

    const worktree = path.join(temporary, "worktree");
    execFileSync("git", ["worktree", "add", "-b", "feature/worktree", worktree, "HEAD"], {
      cwd: repo,
    });
    await fs.writeFile(path.join(worktree, "uncommitted.txt"), "keep me\n");

    assert.equal(
      await resolveGitProjectRoot(worktree),
      await fs.realpath(repo),
    );
    assert.equal(await resolveGitProjectRoot(repo), await fs.realpath(repo));

    const outside = path.join(temporary, "plain");
    await fs.mkdir(outside);
    assert.equal(await resolveGitProjectRoot(outside), path.resolve(outside));
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("captureImmutableSnapshot pins a ref and writes a sha-named tar without touching the worktree", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-snapshot-"));
  try {
    const repo = path.join(temporary, "repo");
    await fs.mkdir(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
    await fs.writeFile(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

    const worktree = path.join(temporary, "worktree");
    execFileSync("git", ["worktree", "add", "-b", "feature/snapshot", worktree, "HEAD"], {
      cwd: repo,
    });
    // Advance main so the worktree's HEAD is provably not the main checkout's HEAD.
    await fs.writeFile(path.join(repo, "main-only.txt"), "main\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "advance main"], { cwd: repo });
    const mainHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    await fs.writeFile(path.join(worktree, "uncommitted.txt"), "keep me\n");

    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    }).trim();
    const branchBefore = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    }).trim();

    const snapshotDir = path.join(temporary, "snapshots");
    const snapshot = await captureImmutableSnapshot(worktree, "Experiment/One", snapshotDir);

    assert.equal(snapshot.projectRoot, await fs.realpath(repo));
    assert.equal(snapshot.commitSha, headBefore);
    assert.notEqual(snapshot.commitSha, mainHead);
    assert.equal(snapshot.branchName, "feature/snapshot");
    assert.equal(snapshot.gitRef, "refs/exp/Experiment-One");
    assert.ok(snapshot.snapshotPath);
    assert.ok(snapshot.snapshotSha256);
    assert.equal(existsSync(snapshot.snapshotPath as string), true);
    assert.equal(
      path.basename(snapshot.snapshotPath as string),
      `${snapshot.snapshotSha256}.tar`,
    );

    const archive = await fs.readFile(snapshot.snapshotPath as string);
    assert.equal(createHash("sha256").update(archive).digest("hex"), snapshot.snapshotSha256);
    assert.equal(archive.includes(Buffer.from("main-only.txt")), false);

    const ref = execFileSync("git", ["show-ref", "--verify", "refs/exp/Experiment-One"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    assert.equal(ref.split(/\s+/)[0], headBefore);

    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim(),
      headBefore,
    );
    assert.equal(
      execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: worktree,
        encoding: "utf8",
      }).trim(),
      branchBefore,
    );
    assert.equal(existsSync(path.join(worktree, "uncommitted.txt")), true);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("captureImmutableSnapshot degrades outside git and in empty repositories", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-snapshot-"));
  try {
    const plain = path.join(temporary, "plain");
    await fs.mkdir(plain);
    const outside = await captureImmutableSnapshot(
      plain,
      "plain",
      path.join(temporary, "snapshots"),
    );
    assert.deepEqual(outside, {
      projectRoot: path.resolve(plain),
      commitSha: null,
      branchName: null,
      gitRef: null,
      snapshotPath: null,
      snapshotSha256: null,
    });

    const empty = path.join(temporary, "empty");
    await fs.mkdir(empty);
    execFileSync("git", ["init", "-b", "main"], { cwd: empty });
    const emptySnapshot = await captureImmutableSnapshot(
      empty,
      "empty",
      path.join(temporary, "snapshots"),
    );
    assert.equal(emptySnapshot.projectRoot, path.resolve(empty));
    assert.equal(emptySnapshot.commitSha, null);
    assert.equal(emptySnapshot.snapshotPath, null);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("safeSnapshotSlug produces a valid ref component", () => {
  assert.equal(safeSnapshotSlug("Experiment/One"), "Experiment-One");
  assert.equal(safeSnapshotSlug("..bad~slug^"), "bad-slug");
  assert.equal(safeSnapshotSlug("   "), "snapshot");
});

test("resolveServerDescriptorPath follows OpenResearch's data-dir hash", () => {
  const descriptorPath = resolveServerDescriptorPath("/tmp/example-openresearch");
  assert.match(descriptorPath, /\/orx-\d+\/[0-9a-f]{32}\.server\.json$/);
});

test("syncOrxExperimentBranch updates unchecked-out orx/* branches and protects user/checked-out branches", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-sync-branch-"));
  try {
    const repo = path.join(temporary, "repo");
    await fs.mkdir(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    await fs.writeFile(path.join(repo, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "v1"], { cwd: repo });
    const firstSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    // Simulate orx creating a child branch from parent (at firstSha) while workspace moves ahead.
    execFileSync("git", ["branch", "orx/child-exp", firstSha], { cwd: repo });
    await fs.writeFile(path.join(repo, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: repo });
    const secondSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    assert.equal(await syncOrxExperimentBranch(repo, "orx/child-exp", secondSha), true);
    assert.equal(
      execFileSync("git", ["rev-parse", "refs/heads/orx/child-exp"], { cwd: repo, encoding: "utf8" }).trim(),
      secondSha,
    );

    // Must refuse non-orx branches.
    assert.equal(await syncOrxExperimentBranch(repo, "main", firstSha), false);
    assert.equal(
      execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim(),
      secondSha,
    );

    // Must refuse an orx/* branch currently checked out in a worktree.
    const checkedOutWorktree = path.join(temporary, "wt-orx");
    execFileSync("git", ["worktree", "add", checkedOutWorktree, "orx/child-exp"], { cwd: repo });
    assert.equal(await syncOrxExperimentBranch(repo, "orx/child-exp", firstSha), false);
    assert.equal(
      execFileSync("git", ["rev-parse", "refs/heads/orx/child-exp"], { cwd: repo, encoding: "utf8" }).trim(),
      secondSha,
    );
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("OrxBackend re-reads getSettings and invalidates binary/data caches", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-orx-settings-"));
  try {
    const binA = path.join(temporary, "orx-a");
    const binB = path.join(temporary, "orx-b");
    await fs.writeFile(binA, "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(binB, "#!/bin/sh\n", { mode: 0o755 });
    const dataA = path.join(temporary, "data-a");
    const dataB = path.join(temporary, "data-b");
    await fs.mkdir(dataA);
    await fs.mkdir(dataB);

    let current: Partial<ExperimentsSettings> = {
      orxBinaryPath: binA,
      orxDataDir: dataA,
    };
    const backend = new OrxBackend(() => current, {
      baseUrl: "http://127.0.0.1:1",
      token: "test-token",
    });

    assert.equal(await backend.findOrxBinary(), await fs.realpath(binA));
    assert.equal(await backend.findDataDir(), path.resolve(dataA));

    // Changing only the binary must invalidate the binary/version caches but keep dataDir.
    current = { orxBinaryPath: binB, orxDataDir: dataA };
    assert.equal(await backend.findOrxBinary(), await fs.realpath(binB));
    assert.equal(await backend.findDataDir(), path.resolve(dataA));

    // Changing only dataDir must invalidate the dataDir cache and re-resolve it.
    current = { orxBinaryPath: binB, orxDataDir: dataB };
    assert.equal(await backend.findDataDir(), path.resolve(dataB));
    assert.equal(await backend.findOrxBinary(), await fs.realpath(binB));
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("OrxBackend.ensureReady starts the new data dir instead of trusting a stale endpoint", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-orx-rediscover-"));
  const serverA = await mockServer((request, response) => {
    const nonce = request.url.searchParams.get("nonce") ?? "";
    json(response, {
      instance: "instance-a",
      proto: 2,
      version: "test",
      proof: computeHelloProof("token-a", "instance-a", nonce),
    });
  });
  const dataA = path.join(temporary, "data-a");
  const dataB = path.join(temporary, "data-b");
  await fs.mkdir(dataA);
  await fs.mkdir(dataB);

  const descriptorA = resolveServerDescriptorPath(dataA);
  await fs.mkdir(path.dirname(descriptorA), { recursive: true });
  await fs.writeFile(
    descriptorA,
    JSON.stringify({
      instance: "instance-a",
      pid: process.pid,
      starttime: 0,
      port: Number(new URL(serverA.url).port),
      version: "test",
      proto: 2,
      token: "token-a",
    }),
  );

  const marker = path.join(temporary, "started.txt");
  const fakeBinary = path.join(temporary, "orx");
  await fs.writeFile(
    fakeBinary,
    `#!/bin/sh\nif [ "$1" = "up" ]; then\n  touch '${marker}'\nfi\n`,
    { mode: 0o755 },
  );

  let current: Partial<ExperimentsSettings> = {
    orxBinaryPath: fakeBinary,
    orxDataDir: dataA,
  };
  const backend = new OrxBackend(() => current, {
    discoveryTimeoutMs: 1_000,
    discoveryPollMs: 10,
  });

  try {
    // Discover the live server registered under dataDir A.
    const first = await backend.ensureReady();
    assert.equal(first.serverRunning, true);
    assert.equal(existsSync(marker), false, "no detached start for the live data dir");

    // Switching dataDir must drop the cached endpoint before the early return in
    // ensureReady, so the empty data dir B triggers a fresh detached start.
    current = { orxBinaryPath: fakeBinary, orxDataDir: dataB };
    await assert.rejects(backend.ensureReady(), /Timed out waiting/);
    assert.equal(existsSync(marker), true, "new data dir attempted a detached start");
  } finally {
    await serverA.close();
    await fs.rm(descriptorA, { force: true });
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("OrxBackend recovers automatically when a managed orx up server exits and restarts on a new port", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-orx-revive-"));
  const dataDir = path.join(temporary, "data");
  await fs.mkdir(dataDir);
  const descriptorPath = resolveServerDescriptorPath(dataDir);
  await fs.mkdir(path.dirname(descriptorPath), { recursive: true });

  const makeHelloAndRunServer = (instance: string, token: string) =>
    mockServer((request, response) => {
      if (request.url.pathname === "/api/v2/hello") {
        const nonce = request.url.searchParams.get("nonce") ?? "";
        return json(response, {
          instance,
          proto: 2,
          version: "test",
          proof: computeHelloProof(token, instance, nonce),
        });
      }
      if (request.url.pathname === "/api/v2/runs/run-1") {
        return json(response, sampleRun({ id: "run-1", status: "done" }));
      }
      json(response, { error: "not found" }, 404);
    });

  const serverA = await makeHelloAndRunServer("instance-a", "token-a");
  let serverB: Awaited<ReturnType<typeof makeHelloAndRunServer>> | null = null;
  const writeDescriptor = (port: number, instance: string, token: string) =>
    fs.writeFile(
      descriptorPath,
      JSON.stringify({
        instance,
        pid: process.pid,
        starttime: 0,
        port,
        version: "test",
        proto: 2,
        token,
      }),
    );

  try {
    await writeDescriptor(Number(new URL(serverA.url).port), "instance-a", "token-a");
    const backend = new OrxBackend(
      { orxDataDir: dataDir },
      { discoveryTimeoutMs: 1_000, discoveryPollMs: 10 },
    );

    const first = await backend.getRun("run-1");
    assert.equal(first?.orxRunId, "run-1");

    // Simulate `orx up` exiting after idle timeout and a replacement server
    // starting on a new port.
    await serverA.close();
    serverB = await makeHelloAndRunServer("instance-b", "token-b");
    await writeDescriptor(Number(new URL(serverB.url).port), "instance-b", "token-b");

    const recovered = await backend.getRun("run-1");
    assert.equal(recovered?.orxRunId, "run-1");
    assert.equal(recovered?.phase, "done");
  } finally {
    await serverA.close().catch(() => undefined);
    await serverB?.close().catch(() => undefined);
    await fs.rm(descriptorPath, { force: true });
    await fs.rm(temporary, { recursive: true, force: true });
  }
});

test("OrxBackend compute settings API manages overview, default, SSH hosts, Slurm, and preflight", async () => {
  const sshHosts: Array<Record<string, unknown>> = [
    { host: "hpc3", hostname: "hpc3login", user: "alice", saved: false },
  ];
  let defaultBackend = "local";
  let slurmHost = "hpc3";
  let slurmPartition = "debug";

  const server = await mockServer((request, response) => {
    const { pathname } = request.url;
    const body = request.body;
    if (request.method === "GET" && pathname === "/api/settings/compute") {
      return json(response, {
        defaultBackend,
        defaultFlavor: null,
        configuredDefaultBackend: defaultBackend,
        configuredDefaultFlavor: null,
        targets: [
          { id: "local", configured: true, summary: "This host", enabled: true },
          { id: "ssh", configured: sshHosts.length > 0, summary: `${sshHosts.length} hosts`, enabled: true },
          { id: "slurm", configured: Boolean(slurmHost), summary: `Login node ${slurmHost}`, enabled: true },
          { id: "ray", configured: false, summary: "Default localhost:8265", enabled: true },
        ],
      });
    }
    if (request.method === "GET" && pathname === "/api/settings/local") {
      return json(response, {
        hostname: "devbox",
        os: "macos",
        arch: "aarch64",
        chip: "Apple M4",
        cpuCount: 10,
        memBytes: 17179869184,
        gpus: [],
      });
    }
    if (request.method === "POST" && pathname === "/api/settings/compute/default") {
      const parsed = JSON.parse(body) as { backend: string | null };
      defaultBackend = parsed.backend ?? "local";
      return json(response, {
        defaultBackend,
        defaultFlavor: null,
        configuredDefaultBackend: defaultBackend,
        configuredDefaultFlavor: null,
        targets: [
          { id: "local", configured: true, summary: "This host", enabled: true },
          { id: "slurm", configured: true, summary: `Login node ${slurmHost}`, enabled: true },
        ],
      });
    }
    if (request.method === "GET" && pathname === "/api/settings/ssh") {
      return json(response, { hosts: sshHosts, defaultHost: "hpc3" });
    }
    if (request.method === "POST" && pathname === "/api/settings/ssh/hosts") {
      const parsed = JSON.parse(body) as { command: string };
      assert.match(parsed.command, /10\.0\.0\.5/);
      sshHosts.push({ host: "gpu-node", hostname: "10.0.0.5", user: "root", saved: true });
      return json(response, { host: "gpu-node" });
    }
    if (request.method === "DELETE" && pathname === "/api/settings/ssh/hosts/gpu-node") {
      const idx = sshHosts.findIndex((item) => item.host === "gpu-node");
      if (idx >= 0) sshHosts.splice(idx, 1);
      return json(response, { ok: true });
    }
    if (request.method === "POST" && pathname === "/api/settings/slurm") {
      const parsed = JSON.parse(body) as { host?: string; partition?: string };
      if (parsed.host !== undefined) slurmHost = parsed.host;
      if (parsed.partition !== undefined) slurmPartition = parsed.partition;
      return json(response, { host: slurmHost, partition: slurmPartition, hosts: sshHosts });
    }
    if (request.method === "POST" && pathname === "/api/settings/slurm/preflight") {
      return json(response, {
        reachable: true,
        slurmFound: true,
        toolsFound: true,
        partitions: ["acd_u", "debug"],
        error: null,
      });
    }
    if (request.method === "POST" && pathname === "/api/settings/ray/preflight") {
      return json(response, {
        reachable: false,
        address: "http://127.0.0.1:8265",
        rayVersion: null,
        error: "connection refused",
      });
    }
    return json(response, { error: `unexpected ${request.method} ${pathname}` }, 404);
  });

  try {
    const backend = new OrxBackend({}, { baseUrl: server.url, token: "test-token" });

    const overview = await backend.getComputeOverview();
    assert.equal(overview.defaultBackend, "local");
    assert.equal(overview.targets.length, 4);
    assert.equal(overview.localHardware?.chip, "Apple M4");

    const updatedDefault = await backend.setComputeDefault("slurm");
    assert.equal(updatedDefault.defaultBackend, "slurm");

    const added = await backend.addSshHost("ssh root@10.0.0.5");
    assert.equal(added.host, "gpu-node");
    assert.equal((added.detail.hosts as unknown[]).length, 2);

    const removed = await backend.removeSshHost("gpu-node");
    assert.equal(removed.host, "gpu-node");
    assert.equal((removed.detail.hosts as unknown[]).length, 1);

    const slurmSaved = await backend.configureComputeBackend("slurm", {
      host: "hpc3",
      partition: "acd_u",
    });
    assert.equal(slurmSaved.partition, "acd_u");

    const slurmTest = await backend.testComputeBackend("slurm", { host: "hpc3" });
    assert.equal(slurmTest.ready, true);
    assert.deepEqual(slurmTest.partitions, ["acd_u", "debug"]);

    const rayTest = await backend.testComputeBackend("ray", { address: "http://127.0.0.1:8265" });
    assert.equal(rayTest.ready, false);
    assert.match(rayTest.summary, /connection refused/);
  } finally {
    await server.close();
  }
});

test("OrxBackend.subscribeEvents does not synthesize snapshots for partial log_grew frames and emits reconnected after initial failure", async () => {
  let attempts = 0;
  const server = await mockServer((request, response) => {
    if (request.url.pathname !== "/api/v2/events") {
      return json(response, { error: "unexpected" }, 500);
    }
    attempts += 1;
    if (attempts === 1) {
      return json(response, { error: "starting up" }, 503);
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.write(`event: log_grew\ndata: ${JSON.stringify({ id: "run-1", len: 256 })}\n\n`);
  });

  const controller = new AbortController();
  const seen: Array<{ type: string; hasSnapshot: boolean }> = [];
  const backend = new OrxBackend({}, { baseUrl: server.url, token: "test-token" });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE test timed out")), 5_000);
      backend
        .subscribeEvents(
          (event) => {
            seen.push({ type: event.type, hasSnapshot: event.snapshot !== undefined });
            if (event.type === "log_grew") controller.abort();
          },
          controller.signal,
        )
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((error) => {
          clearTimeout(timer);
          reject(error);
        });
    });

    assert.deepEqual(seen, [
      { type: "disconnected", hasSnapshot: false },
      { type: "reconnected", hasSnapshot: false },
      { type: "log_grew", hasSnapshot: false },
    ]);
  } finally {
    await server.close();
  }
});
