import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { CredentialStorageMode } from '../types.js';
import type { VibeRepository } from '../db/repository.js';

export interface ICredentialBackend {
  readonly name: 'windows-dpapi' | 'macos-keychain' | 'linux-secret-service';
  readonly securityNote: string;
  isAvailable(): boolean;
  store(ref: string, plaintext: string): void;
  retrieve(ref: string): string | undefined;
  remove(ref: string): void;
}

class WindowsDpapiBackend implements ICredentialBackend {
  public readonly name = 'windows-dpapi' as const;
  public readonly securityNote =
    'Windows DPAPI (CurrentUser) protects credentials at rest under your Windows user context; it does not defend against malicious code already executing as that user.';

  constructor(private readonly vaultDir: string) {}

  public isAvailable(): boolean {
    if (process.platform !== 'win32') return false;
    try {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Add-Type -AssemblyName System.Security; [void][System.Security.Cryptography.ProtectedData]',
        ],
        { stdio: 'ignore', timeout: 4000, windowsHide: true }
      );
      return true;
    } catch {
      return false;
    }
  }

  public store(ref: string, plaintext: string): void {
    const b64 = Buffer.from(plaintext, 'utf8').toString('base64');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($env:VIBECI_SECRET_IN); $p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($p)',
      ],
      {
        env: { ...process.env, VIBECI_SECRET_IN: b64 },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }
    );
    fs.writeFileSync(path.join(this.vaultDir, `${ref}.dpapi`), `dpapi:${out.trim()}`, { mode: 0o600 });
  }

  public retrieve(ref: string): string | undefined {
    const p = path.join(this.vaultDir, `${ref}.dpapi`);
    const legacyP = path.join(this.vaultDir, `${ref}.sec`);
    const target = fs.existsSync(p) ? p : fs.existsSync(legacyP) ? legacyP : null;
    if (!target) return undefined;
    const raw = fs.readFileSync(target, 'utf8').trim();
    if (!raw.startsWith('dpapi:')) return undefined;
    const b64 = raw.replace(/^dpapi:/, '');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($env:VIBECI_SECRET_IN); $u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($u)',
      ],
      {
        env: { ...process.env, VIBECI_SECRET_IN: b64 },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }
    );
    return Buffer.from(out.trim(), 'base64').toString('utf8');
  }

  public remove(ref: string): void {
    for (const ext of ['.dpapi', '.sec']) {
      const p = path.join(this.vaultDir, `${ref}${ext}`);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
}

class MacOsKeychainBackend implements ICredentialBackend {
  public readonly name = 'macos-keychain' as const;
  public readonly securityNote = 'macOS Keychain protects credentials under the user login keychain.';

  public isAvailable(): boolean {
    if (process.platform !== 'darwin') return false;
    try {
      execFileSync('security', ['help'], { stdio: 'ignore', timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  public store(ref: string, plaintext: string): void {
    execFileSync('security', ['add-generic-password', '-U', '-s', 'vibeci', '-a', ref, '-w', plaintext], {
      stdio: 'ignore',
      timeout: 4000,
    });
  }

  public retrieve(ref: string): string | undefined {
    try {
      return execFileSync('security', ['find-generic-password', '-s', 'vibeci', '-a', ref, '-w'], {
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
    } catch {
      return undefined;
    }
  }

  public remove(ref: string): void {
    try {
      execFileSync('security', ['delete-generic-password', '-s', 'vibeci', '-a', ref], { stdio: 'ignore', timeout: 3000 });
    } catch {
      // ignore if absent
    }
  }
}

class LinuxSecretServiceBackend implements ICredentialBackend {
  public readonly name = 'linux-secret-service' as const;
  public readonly securityNote = 'Linux Secret Service (libsecret / secret-tool) protects credentials in the user keyring.';

  public isAvailable(): boolean {
    if (process.platform !== 'linux') return false;
    try {
      execFileSync('secret-tool', ['--version'], { stdio: 'ignore', timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  public store(ref: string, plaintext: string): void {
    execFileSync('secret-tool', ['store', '--label', `VibeCI ${ref}`, 'service', 'vibeci', 'account', ref], {
      input: plaintext,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 4000,
    });
  }

  public retrieve(ref: string): string | undefined {
    try {
      return execFileSync('secret-tool', ['lookup', 'service', 'vibeci', 'account', ref], {
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
    } catch {
      return undefined;
    }
  }

  public remove(ref: string): void {
    try {
      execFileSync('secret-tool', ['clear', 'service', 'vibeci', 'account', ref], { stdio: 'ignore', timeout: 3000 });
    } catch {
      // ignore
    }
  }
}

/**
 * Cross-platform OS-backed credential store.
 * Never stores plaintext keys in SQLite and NEVER silently falls back to plaintext or
 * an unprotected local encryption key file when an OS credential store is unavailable.
 * Offers an explicit `session_only` in-memory option when OS storage is absent or declined.
 */
export class CredentialStore {
  private readonly vaultDir: string;
  private readonly osBackend: ICredentialBackend | null;
  private readonly sessionMemory = new Map<string, string>();
  private readonly runtimeSecrets = new Set<string>();
  public readonly backendType: 'windows-dpapi' | 'macos-keychain' | 'linux-secret-service' | 'session-only-unavailable';
  public readonly securityNote: string;

  constructor(dataDir: string) {
    this.vaultDir = path.join(dataDir, 'vault');
    fs.mkdirSync(this.vaultDir, { recursive: true });

    const candidates: ICredentialBackend[] = [
      new WindowsDpapiBackend(this.vaultDir),
      new MacOsKeychainBackend(),
      new LinuxSecretServiceBackend(),
    ];
    this.osBackend = candidates.find((b) => b.isAvailable()) ?? null;
    this.backendType = this.osBackend ? this.osBackend.name : 'session-only-unavailable';
    this.securityNote = this.osBackend
      ? this.osBackend.securityNote
      : 'No OS credential store detected. Persistent credential storage is disabled; only explicit session-only (in-memory) credentials are permitted.';
  }

  public isOsVaultAvailable(): boolean {
    return this.osBackend !== null;
  }

  public storeSecret(
    plaintext: string,
    options?: { existingRef?: string | null; storageMode?: CredentialStorageMode }
  ): { ref: string; storageMode: CredentialStorageMode } {
    if (!plaintext) throw new Error('Cannot store empty secret');
    this.runtimeSecrets.add(plaintext);
    const requestedMode = options?.storageMode ?? 'os_vault';
    const ref =
      options?.existingRef && /^cred_[a-f0-9-]+$/i.test(options.existingRef)
        ? options.existingRef
        : `cred_${crypto.randomUUID()}`;

    if (requestedMode === 'session_only') {
      this.sessionMemory.set(ref, plaintext);
      return { ref, storageMode: 'session_only' };
    }

    if (!this.osBackend) {
      throw new Error(
        'Operating-system credential store is unavailable. VibeCI will not silently write plaintext or local key files. Choose explicit session-only mode instead.'
      );
    }

    this.osBackend.store(ref, plaintext);
    const verified = this.osBackend.retrieve(ref);
    if (verified !== plaintext) {
      throw new Error(`OS credential store (${this.osBackend.name}) verification readback failed.`);
    }
    return { ref, storageMode: 'os_vault' };
  }

  public retrieveSecret(ref: string | null | undefined, storageMode?: CredentialStorageMode): string | undefined {
    if (!ref || !/^cred_[a-f0-9-]+$/i.test(ref)) return undefined;
    if (this.sessionMemory.has(ref)) {
      const s = this.sessionMemory.get(ref)!;
      if (s.length >= 6) this.runtimeSecrets.add(s);
      return s;
    }
    if (storageMode === 'session_only') return undefined;
    const plain = this.osBackend?.retrieve(ref);
    if (plain && plain.length >= 6) this.runtimeSecrets.add(plain);
    return plain;
  }

  /**
   * Migrates any legacy V1 `ai_configs.encrypted_api_key` into the OS credential store,
   * verifies retrieval, stores only `credential_ref` in `ai_provider_configs`, and wipes the legacy value.
   */
  public async migrateLegacySqliteCredentials(repo: VibeRepository): Promise<number> {
    if (!this.osBackend) return 0;
    const legacyKeyPath = path.join(this.vaultDir, 'master.key');
    const legacyRows = await repo.all("SELECT * FROM ai_configs WHERE encrypted_api_key IS NOT NULL AND encrypted_api_key != ''");
    if (legacyRows.length === 0) return 0;

    let legacyKey: Buffer | null = null;
    if (fs.existsSync(legacyKeyPath)) {
      const raw = Buffer.from(fs.readFileSync(legacyKeyPath, 'utf8').trim(), 'hex');
      if (raw.length === 32) {
        legacyKey = crypto.scryptSync(raw, `vibeci:${os.hostname()}:${os.userInfo().username}`, 32);
      }
    }

    let migrated = 0;
    for (const row of legacyRows) {
      const enc = String(row.encrypted_api_key);
      if (!legacyKey) continue;
      try {
        const [ivB64, tagB64, encB64] = enc.split(':');
        if (!ivB64 || !tagB64 || !encB64) continue;
        const decipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        const plain = Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');

        const { ref } = this.storeSecret(plain, { storageMode: 'os_vault' });
        await repo.transaction([
          {
            sql: `INSERT OR REPLACE INTO ai_provider_configs (id, provider, model, endpoint, credential_ref, storage_mode,
                  masked_api_key, allow_code_snippets, allow_logs, is_active, updated_at)
                  VALUES (?, ?, ?, ?, ?, 'os_vault', ?, ?, ?, ?, ?)`,
            params: [
              String(row.id),
              String(row.provider),
              String(row.model),
              String(row.endpoint),
              ref,
              CredentialStore.maskKeyPreview(plain),
              Number(row.allow_code_snippets ?? 0),
              Number(row.allow_logs ?? 1),
              Number(row.is_active ?? 0),
              new Date().toISOString(),
            ],
          },
          {
            sql: 'UPDATE ai_configs SET encrypted_api_key = NULL WHERE id = ?',
            params: [String(row.id)],
          },
        ]);
        migrated++;
      } catch {
        // leave unmigrated row untouched if decryption key doesn't match
      }
    }

    if (migrated > 0) {
      await repo.insertAudit(
        'system',
        'credentials.migrate_to_os_vault',
        null,
        'succeeded',
        `Migrated ${migrated} legacy encrypted credential(s) into ${this.osBackend.name} and cleared legacy SQLite column`
      );
    }
    return migrated;
  }

  public registerSecretForMasking(secret: string): void {
    if (secret && secret.length >= 6) this.runtimeSecrets.add(secret);
  }

  public getKnownSecrets(): string[] {
    return Array.from(this.runtimeSecrets);
  }

  public static maskKeyPreview(secret: string): string {
    if (!secret) return '';
    if (secret.length <= 8) return '****';
    return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
  }
}
