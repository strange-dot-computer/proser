import os from "node:os";
import path from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { getGlobalProserDirs, getWritableGlobalProserDir } from "../workspace/config.js";
import { readTextIfExists, writeFileAtomic } from "../workspace/fs.js";

type AuthFileShape = Record<string, Credential>;

export function getProserAuthPath(): string {
  return path.join(getWritableGlobalProserDir(), "auth.json");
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

export class FileCredentialStore implements CredentialStore {
  private pendingWrite: Promise<unknown> = Promise.resolve();

  constructor(private readonly options?: { primaryPath?: string; fallbackPath?: string }) {}

  private proserPaths(): string[] {
    const primary = this.options?.primaryPath;
    return primary ? [primary] : getGlobalProserDirs().reverse().map((dir) => path.join(dir, "auth.json"));
  }

  private readPaths(): string[] {
    return [...new Set([...this.proserPaths(), this.options?.fallbackPath ?? getPiFallbackAuthPath()])];
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pendingWrite.then(fn, fn);
    this.pendingWrite = next.catch(() => {});
    return next;
  }

  async read(
    providerId: string,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    for (const file of this.readPaths()) {
      const credentials = await readAuthFile(file);
      if (Object.hasOwn(credentials, providerId)) return credentials[providerId];
    }
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const layers = await Promise.all(this.readPaths().reverse().map(readAuthFile));
    const merged: AuthFileShape = Object.assign(Object.create(null), ...layers);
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
    return this.enqueue(async () => {
      const current = await this.read(providerId);
      const updated = await fn(current);
      if (updated === undefined) {
        return current;
      }
      const primaryPath = this.options?.primaryPath ?? getProserAuthPath();
      const primary = { ...await readAuthFile(primaryPath), [providerId]: updated };
      await writeFileAtomic(primaryPath, `${JSON.stringify(primary, null, 2)}\n`, 0o600);
      return updated;
    });
  }

  async delete(
    providerId: string,
    _options?: AuthOperationOptions,
  ): Promise<void> {
    await this.enqueue(async () => {
      for (const file of this.proserPaths().reverse()) {
        const credentials = await readAuthFile(file);
        if (!Object.hasOwn(credentials, providerId)) continue;
        delete credentials[providerId];
        await writeFileAtomic(file, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
      }
    });
  }
}
