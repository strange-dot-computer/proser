import { chmod, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { readTextIfExists, writeFileAtomic } from "../workspace/fs.js";

type AuthFileShape = Record<string, Credential>;

export function getProserAuthPath(): string {
  return path.join(os.homedir(), ".config", "proser", "auth.json");
}

export function getPiFallbackAuthPath(): string {
  return path.join(os.homedir(), ".pi", "agent", "auth.json");
}

async function readAuthFile(filePath: string): Promise<AuthFileShape> {
  const raw = await readTextIfExists(filePath);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as AuthFileShape;
    }
  } catch {
    // Ignore malformed auth file
  }
  return {};
}

/**
 * File-backed CredentialStore for Proser.
 * Primary store: ~/.config/proser/auth.json
 * Read-only fallback: ~/.pi/agent/auth.json (so existing pi OAuth sessions work seamlessly).
 */
export class FileCredentialStore implements CredentialStore {
  private readonly primaryPath: string;
  private readonly fallbackPath: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(options?: { primaryPath?: string; fallbackPath?: string }) {
    this.primaryPath = options?.primaryPath ?? getProserAuthPath();
    this.fallbackPath = options?.fallbackPath ?? getPiFallbackAuthPath();
  }

  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(
      key,
      next.finally(() => {
        if (this.chains.get(key) === next) {
          this.chains.delete(key);
        }
      }),
    );
    return next;
  }

  async read(
    providerId: string,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    const primary = await readAuthFile(this.primaryPath);
    if (primary[providerId]) {
      return primary[providerId];
    }
    const fallback = await readAuthFile(this.fallbackPath);
    return fallback[providerId];
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const fallback = await readAuthFile(this.fallbackPath);
    const primary = await readAuthFile(this.primaryPath);
    const merged: AuthFileShape = { ...fallback, ...primary };
    return Object.entries(merged).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      const primary = await readAuthFile(this.primaryPath);
      const fallback = await readAuthFile(this.fallbackPath);
      const current = primary[providerId] ?? fallback[providerId];
      const updated = await fn(current);
      if (updated === undefined) {
        return current;
      }
      primary[providerId] = updated;
      await mkdir(path.dirname(this.primaryPath), { recursive: true });
      await writeFileAtomic(this.primaryPath, `${JSON.stringify(primary, null, 2)}\n`);
      await chmod(this.primaryPath, 0o600).catch(() => {});
      return updated;
    });
  }

  async delete(
    providerId: string,
    _options?: AuthOperationOptions,
  ): Promise<void> {
    await this.enqueue(providerId, async () => {
      const primary = await readAuthFile(this.primaryPath);
      if (providerId in primary) {
        delete primary[providerId];
        await writeFileAtomic(this.primaryPath, `${JSON.stringify(primary, null, 2)}\n`);
      }
    });
  }
}
