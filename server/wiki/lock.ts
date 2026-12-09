import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * Atomically writes UTF-8 text or Buffer to targetPath by writing to a sibling temp file,
 * fsyncing it, and renaming it over targetPath.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`,
  );
  const handle = await open(tempPath, "wx", 0o644);
  try {
    if (typeof content === "string") {
      await handle.writeFile(content, "utf8");
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  let lastRenameError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      lastRenameError = error;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
        await sleep(20 * (attempt + 1));
        continue;
      }
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  }
  await rm(tempPath, { force: true }).catch(() => {});
  throw lastRenameError;
}

export async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  await atomicWriteFile(targetPath, `${JSON.stringify(value, null, 2)}\n`);
}

interface LockOwnerInfo {
  pid: number;
  host: string;
  token: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface FileLockOptions {
  timeoutMs?: number;
  retryIntervalMs?: number;
  staleMs?: number;
  heartbeatIntervalMs?: number;
}

const inProcessQueues = new Map<string, Promise<unknown>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another user.
    return code === "EPERM";
  }
}

async function isStaleLock(lockDir: string, staleMs: number): Promise<boolean> {
  const ownerFile = path.join(lockDir, "owner.json");
  try {
    const raw = await readFile(ownerFile, "utf8");
    const owner = JSON.parse(raw) as Partial<LockOwnerInfo>;
    const lastSeen = Date.parse(owner.heartbeatAt ?? owner.acquiredAt ?? "");
    if (owner.host === os.hostname() && typeof owner.pid === "number" && !isPidAlive(owner.pid)) {
      return true;
    }
    if (Number.isFinite(lastSeen) && Date.now() - lastSeen > staleMs) {
      return true;
    }
    return false;
  } catch {
    // owner.json may not have been written yet by a lock creator in the same millisecond.
    try {
      const info = await stat(lockDir);
      return Date.now() - info.mtimeMs > Math.min(staleMs, 5_000);
    } catch {
      return false;
    }
  }
}

/**
 * Executes `fn` under both an in-process FIFO queue and a cross-process POSIX-atomic
 * directory lock (`mkdir`), guaranteeing atomic multi-project operations across
 * Paseo daemon subprocesses, standalone MCP processes, and multiple projects.
 */
export async function withAtomicLock<T>(
  lockTargetDir: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const normalizedRoot = path.resolve(lockTargetDir);
  const previous = inProcessQueues.get(normalizedRoot) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const currentSlot = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const chained = previous.then(
    () => currentSlot,
    () => currentSlot,
  );
  inProcessQueues.set(normalizedRoot, chained);

  await previous.catch(() => {});
  try {
    return await acquireCrossProcessLockAndRun(normalizedRoot, fn, options);
  } finally {
    releaseQueue();
    if (inProcessQueues.get(normalizedRoot) === chained) {
      inProcessQueues.delete(normalizedRoot);
    }
  }
}

async function acquireCrossProcessLockAndRun<T>(
  rootDir: string,
  fn: () => Promise<T>,
  options: FileLockOptions,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const retryIntervalMs = options.retryIntervalMs ?? 25;
  const staleMs = options.staleMs ?? 30_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;

  await mkdir(rootDir, { recursive: true });
  const lockDir = path.join(rootDir, ".lock");
  const ownerFile = path.join(lockDir, "owner.json");
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      await mkdir(lockDir);
      const now = new Date().toISOString();
      const owner: LockOwnerInfo = {
        pid: process.pid,
        host: os.hostname(),
        token,
        acquiredAt: now,
        heartbeatAt: now,
      };
      await writeFile(ownerFile, JSON.stringify(owner), "utf8");
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw error;
      }
      if (await isStaleLock(lockDir, staleMs)) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for atomic lock at ${lockDir}`,
        );
      }
      // Small jitter reduces thundering-herd retries under heavy multi-process contention.
      const jitter = Math.floor(Math.random() * 15);
      await sleep(retryIntervalMs + jitter);
    }
  }

  const heartbeat = setInterval(() => {
    const now = new Date().toISOString();
    const owner: LockOwnerInfo = {
      pid: process.pid,
      host: os.hostname(),
      token,
      acquiredAt: now,
      heartbeatAt: now,
    };
    void writeFile(ownerFile, JSON.stringify(owner), "utf8").catch(() => {});
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      const raw = await readFile(ownerFile, "utf8");
      const current = JSON.parse(raw) as Partial<LockOwnerInfo>;
      if (current.token === token) {
        await rm(lockDir, { recursive: true, force: true });
      }
    } catch {
      await rm(lockDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
