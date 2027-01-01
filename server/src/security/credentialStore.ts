import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

/**
 * Encrypted local credential store using AES-256-GCM with a machine-bound key
 * stored separately from SQLite with restricted permissions. Never stores plaintext keys in DB.
 */
export class CredentialStore {
  private readonly keyPath: string;
  private readonly key: Buffer;
  private readonly runtimeSecrets = new Set<string>();

  constructor(dataDir: string) {
    const vaultDir = path.join(dataDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    this.keyPath = path.join(vaultDir, 'master.key');
    this.key = this.loadOrCreateMasterKey();
  }

  private loadOrCreateMasterKey(): Buffer {
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      const raw = Buffer.from(hex, 'hex');
      if (raw.length === 32) {
        return this.deriveMachineKey(raw);
      }
    }
    const raw = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, raw.toString('hex'), { mode: 0o600 });
    return this.deriveMachineKey(raw);
  }

  private deriveMachineKey(raw: Buffer): Buffer {
    const salt = `vibeci:${os.hostname()}:${os.userInfo().username}`;
    return crypto.scryptSync(raw, salt, 32);
  }

  public encrypt(plaintext: string): string {
    if (!plaintext) return '';
    this.runtimeSecrets.add(plaintext);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  public decrypt(ciphertext: string): string {
    if (!ciphertext) return '';
    const parts = ciphertext.split(':');
    if (parts.length !== 3) throw new Error('Invalid encrypted credential format');
    const [ivB64, tagB64, encB64] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(encB64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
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
