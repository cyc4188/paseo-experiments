import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";

export interface ImmutableSnapshot {
  projectRoot: string;
  commitSha: string | null;
  branchName: string | null;
  gitRef: string | null;
  snapshotPath: string | null;
  snapshotSha256: string | null;
}

export const DEFAULT_SNAPSHOT_DIR = path.join(
  os.homedir(),
  ".paseo",
  "plugin-data",
  "paseo-experiments",
  "snapshots",
);

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string } | null> {
  try {
    return await execCommand("git", args, {
      cwd,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function realpathOrSelf(value: string): string {
  try {
    return realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

/**
 * The main repository root for `cwd`. Linked git worktrees resolve to the shared repository
 * (not the worktree checkout), so every Paseo worktree of one project maps to the same
 * `projectRoot`. Directories outside git resolve to their own absolute path.
 */
export async function resolveGitProjectRoot(cwd: string): Promise<string> {
  const fallback = path.resolve(cwd);
  const common = await git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common || !common.stdout.trim()) {
    return fallback;
  }

  const commonPath = realpathOrSelf(
    path.isAbsolute(common.stdout.trim())
      ? common.stdout.trim()
      : path.resolve(cwd, common.stdout.trim()),
  );

  if (path.basename(commonPath) === ".git") {
    return path.dirname(commonPath);
  }

  const superproject = await git(cwd, ["rev-parse", "--show-superproject-working-tree"]);
  if (superproject && superproject.stdout.trim()) {
    return realpathOrSelf(superproject.stdout.trim());
  }

  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top && top.stdout.trim()) {
    return realpathOrSelf(top.stdout.trim());
  }

  // A bare repository's common dir is the repository itself.
  return commonPath;
}

/** A ref-safe, human-readable slug: git refuses spaces, `..`, `~`, `^`, `:`, `?`, `*` and `[`. */
export function safeSnapshotSlug(slug: string): string {
  const cleaned = slug
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/[.]+$/, "")
    .replace(/\.lock$/i, "")
    .replace(/-+/g, "-")
    .slice(0, 120)
    .replace(/[.-]+$/, "");
  return cleaned || "snapshot";
}

async function writeHeadArchive(
  repoRoot: string,
  destination: string,
): Promise<{ sha256: string; bytes: number }> {
  const temporary = `${destination}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const hash = createHash("sha256");
  let bytes = 0;

  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(temporary, { mode: 0o600 });
    const child = spawn("git", ["archive", "--format=tar", "HEAD"], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8_192) stderr = stderr.slice(-8_192);
    });
    child.stdout.pipe(out);
    child.on("error", (error) => out.destroy(error));
    child.on("close", (code) => {
      if (code !== 0) out.destroy(new Error(`git archive exited ${code}: ${stderr.trim()}`));
    });
    out.on("error", reject);
    out.on("finish", resolve);
  }).catch(async (error) => {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  });

  if (bytes === 0) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw new Error(`git archive produced no bytes for ${repoRoot}`);
  }

  await fs.rename(temporary, destination);
  return { sha256: hash.digest("hex"), bytes };
}

/**
 * Capture an immutable snapshot of the current commit without ever creating a worktree or
 * checking out a branch. A lightweight `refs/exp/<slug>` ref pins the commit in the shared
 * repository, and `git archive HEAD` is written atomically as `<sha256>.tar`.
 *
 * Non-git directories and empty repositories degrade to a metadata-only result.
 */
export async function captureImmutableSnapshot(
  cwd: string,
  slug: string,
  snapshotDir: string = DEFAULT_SNAPSHOT_DIR,
): Promise<ImmutableSnapshot> {
  const fallback: ImmutableSnapshot = {
    projectRoot: path.resolve(cwd),
    commitSha: null,
    branchName: null,
    gitRef: null,
    snapshotPath: null,
    snapshotSha256: null,
  };

  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top || !top.stdout.trim()) {
    return fallback;
  }
  // Git commands must run in the worktree's checkout so the snapshot records *its* HEAD,
  // not whichever branch the main repository happens to have checked out.
  const worktreeRoot = realpathOrSelf(top.stdout.trim());

  const head = await git(worktreeRoot, ["rev-parse", "HEAD"]);
  if (!head || !head.stdout.trim()) {
    // Empty repository: no commit exists yet, so there is nothing to pin or archive.
    return fallback;
  }
  const commitSha = head.stdout.trim();

  const branch = await git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branchName =
    branch && branch.stdout.trim() && branch.stdout.trim() !== "HEAD"
      ? branch.stdout.trim()
      : null;

  const projectRoot = await resolveGitProjectRoot(cwd);
  const gitRef = `refs/exp/${safeSnapshotSlug(slug)}`;
  // Refs are shared by all worktrees, so this pins the worktree's commit without touching any
  // checkout.
  const updated = await git(worktreeRoot, ["update-ref", gitRef, commitSha]);
  if (!updated) {
    throw new Error(`Could not write snapshot ref ${gitRef} in ${worktreeRoot}`);
  }

  await fs.mkdir(snapshotDir, { recursive: true });
  // The digest determines the final filename, so archive once into a temp file, hash it,
  // then rename atomically to `<sha256>.tar`.
  const staging = path.join(
    snapshotDir,
    `.snapshot.${process.pid}.${Date.now()}.${randomUUID()}.tar`,
  );
  const { sha256 } = await writeHeadArchive(worktreeRoot, staging);
  const snapshotPath = path.join(snapshotDir, `${sha256}.tar`);
  await fs.rename(staging, snapshotPath);

  return {
    projectRoot,
    commitSha,
    branchName,
    gitRef,
    snapshotPath,
    snapshotSha256: sha256,
  };
}

export function snapshotExists(snapshotPath: string | null): boolean {
  return Boolean(snapshotPath && existsSync(snapshotPath));
}

/**
 * Point an OpenResearch-owned `orx/<slug>` branch ref at `commitSha` so `orx` archives
 * and executes the exact Paseo workspace snapshot rather than a stale parent branch tip.
 *
 * Safety invariants:
 * - Only operates on `orx/*` branch refs (never touches user branches like `main`).
 * - Refuses to move a branch that is currently checked out in any git worktree.
 * - Never checks out files or mutates any working tree.
 */
export async function syncOrxExperimentBranch(
  cwd: string,
  branchName: string | null | undefined,
  commitSha: string | null | undefined,
): Promise<boolean> {
  if (!branchName || !commitSha) return false;
  if (!branchName.startsWith("orx/")) return false;
  const fullRef = `refs/heads/${branchName}`;
  const valid = await git(cwd, ["check-ref-format", fullRef]);
  if (!valid) return false;

  const worktrees = await git(cwd, ["worktree", "list", "--porcelain"]);
  if (worktrees) {
    const checkedOut = worktrees.stdout
      .split(/\r?\n/)
      .some((line) => line.trim() === `branch ${fullRef}`);
    if (checkedOut) return false;
  }

  const updated = await git(cwd, ["update-ref", fullRef, commitSha]);
  return updated !== null;
}
