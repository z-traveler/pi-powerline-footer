import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { GitCounts, GitStatus } from "./types.ts";

const UNKNOWN_COUNTS = { staged: null, unstaged: null, untracked: null } as const;

interface CachedGitStatus {
  counts: GitCounts | null;
  timestamp: number;
}

interface CachedBranch {
  branch: string | null;
  timestamp: number;
}

export type GitPollingMode = "full" | "branch" | "off";

/** Known git hosting providers we render a dedicated icon for. */
export type GitHost = "github" | "gitlab" | "bitbucket" | "other";

interface CachedRemoteHost {
  host: GitHost | null;
  timestamp: number;
}

const CACHE_TTL_MS = 1000; // 1 second for file status
const BRANCH_TTL_MS = 500; // Shorter TTL so branch updates quickly after invalidation
const REMOTE_TTL_MS = 60_000; // Origin remote almost never changes within a session
let cachedStatus: CachedGitStatus | null = null;
let cachedBranch: CachedBranch | null = null;
let cachedRemoteHost: CachedRemoteHost | null = null;
let pendingRemoteFetch: Promise<void> | null = null;
let pendingFetch: Promise<void> | null = null;
let pendingBranchFetch: Promise<void> | null = null;
let invalidationCounter = 0; // Track invalidations to prevent stale updates
let branchInvalidationCounter = 0;
let currentCwd: string | null = null;
let lastProviderBranch: string | null = null;
const updateListeners = new Set<() => void>();

// Serve-stale is only valid within one cwd. Detach old requests as well as
// clearing their data, so they cannot publish into or block the new cwd.
function useCwd(cwd: string): string {
  cwd = resolve(cwd);
  if (cwd === currentCwd) return cwd;

  currentCwd = cwd;
  invalidateGitStatus();
  invalidateGitBranch();
  cachedStatus = null;
  cachedBranch = null;
  lastProviderBranch = null;
  return cwd;
}

/** Wait for the background reads already requested by synchronous getters. */
export async function waitForGitUpdates(): Promise<void> {
  await Promise.all([pendingFetch, pendingBranchFetch, pendingRemoteFetch]);
}

// Refreshes always renew cache timestamps, but only visible changes may publish:
// subscribers schedule a full TUI render, which can otherwise start another refresh.
function notifyGitUpdate(): void {
  for (const listener of updateListeners) listener();
}

export function subscribeGitUpdates(listener: () => void): () => void {
  updateListeners.add(listener);
  return () => updateListeners.delete(listener);
}

function parseGitStatusOutput(output: string): GitCounts | null {
  const records = output.split("\0");
  if (records.pop() !== "") return null;
  const counts = { staged: 0, unstaged: 0, untracked: 0 };
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4 || !/^[ MADRCUT?!]{2} /.test(record)) return null;
    const x = record[0];
    const y = record[1];
    // Porcelain v1 -z puts the source of a rename/copy in the next field.
    if ((x === "R" || x === "C" || y === "R" || y === "C") && !records[++i]) return null;
    if (x === "?" && y === "?") counts.untracked++;
    else if (x !== "!") {
      if (x !== " ") counts.staged++;
      if (y !== " ") counts.unstaged++;
    }
  }
  return counts;
}

/**
 * Environment for this module's read-only git commands.
 *
 * Polling `git status` otherwise refreshes the index as a side effect, taking
 * `.git/index.lock`: that races interactive git in the same repo, and orphans
 * the lock if we are killed mid-write. `GIT_OPTIONAL_LOCKS=0` skips the
 * refresh; the reported counts are unchanged. Preferred over
 * `--no-optional-locks` because it also reaches the child git processes
 * `status` spawns for submodules.
 */
export function readOnlyGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_OPTIONAL_LOCKS: "0" };
}

function runGit(args: string[], cwd: string, timeoutMs = 200): Promise<string | null> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn("git", args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: readOnlyGitEnv(),
        windowsHide: true,
        cwd,
      });
    } catch {
      resolve(null);
      return;
    }

    let stdout = "";
    let resolved = false;

    const finish = (result: string | null) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeoutId);
      resolve(result);
    };

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.on("close", (code) => {
      finish(code === 0 ? stdout.trimEnd() : null);
    });

    proc.on("error", () => {
      finish(null);
    });

    const timeoutId = setTimeout(() => {
      proc.kill();
      finish(null);
    }, timeoutMs);
  });
}

/**
 * Fetch current git branch asynchronously.
 * For detached HEAD, returns the short commit SHA (matches provider's "detached" behavior).
 */
async function fetchGitBranch(cwd: string): Promise<string | null> {
  const branch = await runGit(["symbolic-ref", "--short", "HEAD"], cwd);
  if (branch) return branch;

  const sha = await runGit(["rev-parse", "--short", "HEAD"], cwd);
  return sha ? `${sha} (detached)` : null;
}

/**
 * Classify an origin remote URL into a known hosting provider. Handles both
 * SSH (`git@host:owner/repo`, `ssh://git@host/…`) and HTTP(S) forms, and
 * treats sub-domains (e.g. `www.github.com`) and any non-empty remote we
 * don't recognize as a generic git host.
 */
export function detectGitHost(remoteUrl: string | null): GitHost | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let host: string;
  const scpLike = /^[^/@]+@([^:/]+):/.exec(trimmed);
  if (scpLike) {
    host = scpLike[1]!;
  } else {
    try {
      host = new URL(trimmed).hostname;
    } catch {
      return "other";
    }
  }

  host = host.toLowerCase().replace(/^www\./, "");
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return "gitlab";
  if (host === "bitbucket.org" || host.endsWith(".bitbucket.org")) return "bitbucket";
  return "other";
}

/**
 * Get the origin remote's hosting provider with a long TTL cache. Returns the
 * cached value immediately (or null before the first fetch completes) and
 * refreshes in the background, matching the branch/status caching pattern.
 */
export function getGitRemoteHost(cwd = process.cwd()): GitHost | null {
  cwd = useCwd(cwd);
  const now = Date.now();
  if (cachedRemoteHost && now - cachedRemoteHost.timestamp < REMOTE_TTL_MS) {
    return cachedRemoteHost.host;
  }

  if (!pendingRemoteFetch) {
    const fetchId = branchInvalidationCounter;
    pendingRemoteFetch = runGit(["remote", "get-url", "origin"], cwd).then(detectGitHost)
      .then((host) => {
        if (fetchId !== branchInvalidationCounter) return;
        const changed = (cachedRemoteHost?.host ?? null) !== host;
        cachedRemoteHost = { host, timestamp: Date.now() };
        if (changed) notifyGitUpdate();
      })
      .catch(() => {
        if (fetchId !== branchInvalidationCounter) return;
        const changed = (cachedRemoteHost?.host ?? null) !== null;
        cachedRemoteHost = { host: null, timestamp: Date.now() };
        if (changed) notifyGitUpdate();
      })
      .finally(() => {
        if (fetchId === branchInvalidationCounter) pendingRemoteFetch = null;
      });
  }

  return cachedRemoteHost ? cachedRemoteHost.host : null;
}

/**
 * Fetch git status asynchronously
 */
async function fetchGitStatus(cwd: string): Promise<GitCounts | null> {
  const output = await runGit(["status", "--porcelain=v1", "-z"], cwd, 500);
  if (output === null) return null;
  return parseGitStatusOutput(output);
}

/**
 * Get the current git branch with caching.
 * Reuse Pi's attached branch; poll only when unavailable or detached.
 * The provider value must belong to the supplied cwd.
 */
export function getCurrentBranch(providerBranch: string | null, cwd = process.cwd()): string | null {
  cwd = useCwd(cwd);
  if (providerBranch !== lastProviderBranch) {
    invalidateGitBranch();
    invalidateGitStatus();
    cachedBranch = null;
    lastProviderBranch = providerBranch;
  }
  if (providerBranch && providerBranch !== "detached") return providerBranch;
  const now = Date.now();

  // Return cached if fresh
  if (cachedBranch && now - cachedBranch.timestamp < BRANCH_TTL_MS) {
    return cachedBranch.branch;
  }

  // Trigger background fetch if not already pending
  if (!pendingBranchFetch) {
    const fetchId = branchInvalidationCounter;
    pendingBranchFetch = fetchGitBranch(cwd).then((result) => {
      // Cache result if no invalidation happened (including null for non-git dirs)
      if (fetchId === branchInvalidationCounter) {
        const changed = (cachedBranch ? cachedBranch.branch : providerBranch) !== result;
        cachedBranch = {
          branch: result,
          timestamp: Date.now(),
        };
        if (changed) notifyGitUpdate();
      }
      if (fetchId === branchInvalidationCounter) pendingBranchFetch = null;
    });
  }

  // Return stale cache while refreshing; only use provider before first fetch
  return cachedBranch ? cachedBranch.branch : providerBranch;
}

/**
 * Get git status with caching.
 * Returns cached value if within TTL, otherwise triggers async fetch.
 * This is designed for synchronous render() calls - returns last known value
 * while refreshing in background.
 */
export function getGitStatus(providerBranch: string | null, pollingMode: GitPollingMode = "full", cwd = process.cwd(), statusTtlMs = CACHE_TTL_MS): GitStatus {
  cwd = useCwd(cwd);
  const now = Date.now();
  const branch = pollingMode === "off" ? providerBranch : getCurrentBranch(providerBranch, cwd);

  if (pollingMode !== "full") return { branch, ...UNKNOWN_COUNTS };

  // Refresh expired data in the background, serving the last known counts.
  if (!pendingFetch && (!cachedStatus || now - cachedStatus.timestamp >= statusTtlMs)) {
    const fetchId = invalidationCounter;
    pendingFetch = fetchGitStatus(cwd).then((counts) => {
      if (fetchId !== invalidationCounter) return;
      const previous = cachedStatus?.counts;
      const changed = previous?.staged !== counts?.staged
        || previous?.unstaged !== counts?.unstaged
        || previous?.untracked !== counts?.untracked;
      cachedStatus = { counts, timestamp: Date.now() };
      if (changed) notifyGitUpdate();
      if (fetchId === invalidationCounter) pendingFetch = null;
    });
  }

  return { branch, ...(cachedStatus?.counts ?? UNKNOWN_COUNTS) };
}

/**
 * Force refresh git status (call when you know files changed).
 * Serve-stale: keep the last known counts on screen while a background
 * refresh runs, instead of blanking the segment to zeros (footer flicker).
 */
export function invalidateGitStatus(): void {
  // Expire for any TTL, even one larger than Date.now(), but keep serving the stale value.
  if (cachedStatus) cachedStatus.timestamp = Number.NEGATIVE_INFINITY;
  invalidationCounter++; // Increment to invalidate any pending fetches
  pendingFetch = null;
}

/**
 * Force refresh git branch (call when you know branch might have changed).
 * Serve-stale: keep showing the last known branch until the refresh lands.
 */
export function invalidateGitBranch(): void {
  if (cachedBranch) cachedBranch.timestamp = 0; // expire, but keep serving the stale value
  branchInvalidationCounter++;
  pendingBranchFetch = null;
  // The origin remote is repo-scoped, so a branch/cwd change may mean a
  // different repo; drop the host cache so it re-detects.
  cachedRemoteHost = null;
  pendingRemoteFetch = null;
}
