import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

/**
 * OS-backed local credential vault stored strictly OUTSIDE SQLite.
 * SQLite stores only opaque credential references (e.g., `cred_<uuid>`).
 *
 * On Windows, protects credentials with Windows DPAPI (CurrentUser scope) via
 * System.Security.Cryptography.ProtectedData when available; falls back to
 * machine-bound AES-256-GCM encryption in the restricted vault folder (never plaintext).
 */
export class CredentialStore {
  private readonly vaultDir: string;
  private readonly keyPath: string;
  private readonly fallbackKey: Buffer;
  private readonly runtimeSecrets = new Set<string>();
  public readonly backendType: 'windows-dpapi' | 'aes-256-gcm-vault';

  constructor(dataDir: string) {
    this.vaultDir = path.join(dataDir, 'vault');
    fs.mkdirSync(this.vaultDir, { recursive: true });
    this.keyPath = path.join(this.vaultDir, 'master.key');
    this.fallbackKey = this.loadOrCreateMasterKey();
    this.backendType = this.checkDpapiAvailable() ? 'windows-dpapi' : 'aes-256-gcm-vault';
  }

  private checkDpapiAvailable(): boolean {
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

  private loadOrCreateMasterKey(): Buffer {
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      const raw = Buffer.from(hex, 'hex');
      if (raw.length === 32) return this.deriveMachineKey(raw);
    }
    const raw = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, raw.toString('hex'), { mode: 0o600 });
    return this.deriveMachineKey(raw);
  }

  private deriveMachineKey(raw: Buffer): Buffer {
    const salt = `vibeci:${os.hostname()}:${os.userInfo().username}`;
    return crypto.scryptSync(raw, salt, 32);
  }

  private dpapiProtect(plaintext: string): string {
    const b64 = Buffer.from(plaintext, 'utf8').toString('base64');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($env:VIBECI_SECRET_IN); $p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($p)`,
      ],
      {
        env: { ...process.env, VIBECI_SECRET_IN: b64 },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }
    );
    return `dpapi:${out.trim()}`;
  }

  private dpapiUnprotect(payload: string): string {
    const b64 = payload.replace(/^dpapi:/, '');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($env:VIBECI_SECRET_IN); $u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($u)`,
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

  private aesEncrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.fallbackKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `aes:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  private aesDecrypt(payload: string): string {
    const [, ivB64, tagB64, encB64] = payload.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.fallbackKey, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(encB64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  /**
   * Stores a secret in the OS-protected vault outside SQLite and returns an opaque credential reference.
   */
  public storeSecret(plaintext: string, existingRef?: string | null): string {
    if (!plaintext) throw new Error('Cannot store empty secret');
    this.runtimeSecrets.add(plaintext);
    const ref = existingRef && /^cred_[a-f0-9-]+$/i.test(existingRef) ? existingRef : `cred_${crypto.randomUUID()}`;
    const targetPath = path.join(this.vaultDir, `${ref}.sec`);
    const sealed = this.backendType === 'windows-dpapi' ? this.dpapiProtect(plaintext) : this.aesEncrypt(plaintext);
    fs.writeFileSync(targetPath, sealed, { mode: 0o600 });
    return ref;
  }

  public retrieveSecret(ref: string | null | undefined): string | undefined {
    if (!ref || !/^cred_[a-f0-9-]+$/i.test(ref)) return undefined;
    const targetPath = path.join(this.vaultDir, `${ref}.sec`);
    if (!fs.existsSync(targetPath)) return undefined;
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    let plain: string;
    if (raw.startsWith('dpapi:')) plain = this.dpapiUnprotect(raw);
    else if (raw.startsWith('aes:')) plain = this.aesDecrypt(raw);
    else throw new Error('Unsupported credential vault envelope');
    if (plain.length >= 6) this.runtimeSecrets.add(plain);
    return plain;
  }

  public registerSecretForMasking(secret: string): void {
    if (secret && secret.length >= 6) {
      this.runtimeSecrets.add(secret);
    }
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
