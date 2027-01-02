import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Severity } from '../types.js';
import type { CredentialStore } from './credentialStore.js';

export interface SecretFinding {
  filePath: string;
  line: number;
  rule: string;
  severity: Severity;
  snippet: string;
}

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp; severity: Severity }> = [
  { name: 'OpenAI / Stripe Style Secret Key', regex: /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g, severity: 'Critical' },
  { name: 'Google API Key', regex: /\b(AIza[0-9A-Za-z_-]{30,})\b/g, severity: 'Critical' },
  { name: 'GitHub Personal Access Token', regex: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, severity: 'Critical' },
  { name: 'AWS Access Key ID', regex: /\b(AKIA[0-9A-Z]{16})\b/g, severity: 'Critical' },
  { name: 'Slack Token', regex: /\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g, severity: 'High' },
  { name: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, severity: 'Critical' },
  { name: 'Bearer Token', regex: /\bBearer\s+([A-Za-z0-9._-]{20,})\b/g, severity: 'High' },
  {
    name: 'Hardcoded Secret Assignment',
    regex: /\b([A-Z0-9_]*(?:SECRET|PASSWORD|API_KEY|ACCESS_TOKEN|PRIVATE_KEY|AUTH_TOKEN)[A-Z0-9_]*)\s*[:=]\s*["']?([A-Za-z0-9_/+=-]{8,})["']?/gi,
    severity: 'High',
  },
];

const ALLOWLISTED_EXECUTABLES = new Set([
  'npm',
  'npm.cmd',
  'npx',
  'npx.cmd',
  'node',
  'node.exe',
  'git',
  'git.exe',
  'pnpm',
  'pnpm.cmd',
  'yarn',
  'yarn.cmd',
  'bun',
  'bun.exe',
  'cargo',
  'cargo.exe',
  'rustc',
  'rustc.exe',
  'pytest',
  'pytest.exe',
  'python',
  'python.exe',
  'python3',
  'pip',
  'pip3',
  'uv',
  'uv.exe',
  'poetry',
  'ruff',
  'mypy',
  'go',
  'go.exe',
  'mvn',
  'mvn.cmd',
  'gradle',
  'gradle.bat',
  'dotnet',
  'dotnet.exe',
  'php',
  'composer',
  'ruby',
  'bundle',
  'mix',
  'flutter',
  'dart',
  'docker',
  'docker.exe',
]);

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'coverage',
  '.vibeci',
]);

export class SecurityEngine {
  constructor(private readonly credentials: CredentialStore) {}

  /**
   * Resolves a target path inside projectRoot and rejects path traversal or escaping symlinks.
   */
  public resolveSafeProjectPath(projectRoot: string, relativeOrTarget: string): string {
    const canonicalRoot = fs.realpathSync(path.resolve(projectRoot));
    const candidate = path.isAbsolute(relativeOrTarget)
      ? path.resolve(relativeOrTarget)
      : path.resolve(canonicalRoot, relativeOrTarget);

    // Check existing path or nearest existing parent via realpath to block symlink escapes
    let checkPath = candidate;
    while (!fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    const canonicalCheck = fs.realpathSync(checkPath);
    const normalizedRoot = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
    const isInside =
      canonicalCheck.toLowerCase() === canonicalRoot.toLowerCase() ||
      canonicalCheck.toLowerCase().startsWith(normalizedRoot.toLowerCase());

    if (!isInside) {
      throw new Error(`Security violation: path escapes project boundary (${relativeOrTarget})`);
    }
    return candidate;
  }

  public validateCommand(executable: string, args: string[]): void {
    const base = path.basename(executable).toLowerCase();
    if (!ALLOWLISTED_EXECUTABLES.has(base)) {
      throw new Error(`Security violation: executable '${executable}' is not in the VibeCI allowlist.`);
    }
    const joined = args.join(' ');
    // Block shell metacharacter injection & destructive patterns
    if (/[;&|`$<>]/.test(joined)) {
      throw new Error(`Security violation: shell metacharacters are forbidden in command arguments.`);
    }
    if (/\b(rm\s+-rf|del\s+\/f|format\s+|shutdown|mkfs|dd\s+if=)/i.test(joined)) {
      throw new Error(`Security violation: destructive command pattern blocked.`);
    }
  }

  public maskSecrets(input: string, extraSecrets: string[] = []): string {
    if (!input) return input;
    let masked = input;

    for (const secret of [...this.credentials.getKnownSecrets(), ...extraSecrets]) {
      if (secret && secret.length >= 6) {
        masked = masked.split(secret).join('[REDACTED_SECRET]');
      }
    }

    masked = masked.replace(/\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_API_KEY]');
    masked = masked.replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_GOOGLE_KEY]');
    masked = masked.replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED_GITHUB_TOKEN]');
    masked = masked.replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_AWS_KEY]');
    masked = masked.replace(/\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g, '[REDACTED_SLACK_TOKEN]');
    masked = masked.replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/gi, '$1[REDACTED_TOKEN]');
    masked = masked.replace(
      /\b([A-Z0-9_]*(?:SECRET|PASSWORD|API_KEY|ACCESS_TOKEN|PRIVATE_KEY|AUTH_TOKEN|DB_PASS)[A-Z0-9_]*)\s*([:=])\s*([^\s"',;]+)/gi,
      '$1$2[REDACTED]'
    );
    masked = masked.replace(
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
      '[REDACTED_PRIVATE_KEY]'
    );
    return masked;
  }

  /**
   * Scans a project directory for accidentally committed/exposed secrets (read-only).
   */
  public scanProjectSecrets(projectRoot: string, maxFiles = 400): SecretFinding[] {
    const canonicalRoot = fs.realpathSync(path.resolve(projectRoot));
    const findings: SecretFinding[] = [];
    let scanned = 0;

    const gitignorePath = path.join(canonicalRoot, '.gitignore');
    const gitignoreContent = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
    const envIsGitignored = /^\.env\b/m.test(gitignoreContent);

    const walk = (dir: string) => {
      if (scanned >= maxFiles) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= maxFiles) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        // Do not flag local .env files that are properly excluded in .gitignore
        if (envIsGitignored && /^\.env(\.local)?$/i.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try {
          const stat = fs.lstatSync(full);
          if (stat.isSymbolicLink()) continue; // never follow symlinks during scan
          if (stat.isDirectory()) {
            walk(full);
          } else if (stat.isFile() && stat.size < 512 * 1024) {
            const ext = path.extname(entry.name).toLowerCase();
            if (['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.pdf', '.zip', '.sqlite', '.db', '.exe'].includes(ext)) {
              continue;
            }
            scanned++;
            const content = fs.readFileSync(full, 'utf8');
            const lines = content.split(/\r?\n/);
            const relPath = path.relative(canonicalRoot, full).replace(/\\/g, '/');

            lines.forEach((lineText, idx) => {
              // Skip obvious example placeholders
              if (/example|placeholder|changeme|your_.*_here|xxxx|\[REDACTED/i.test(lineText)) return;
              for (const pattern of SECRET_PATTERNS) {
                pattern.regex.lastIndex = 0;
                if (pattern.regex.test(lineText)) {
                  findings.push({
                    filePath: relPath,
                    line: idx + 1,
                    rule: pattern.name,
                    severity: pattern.severity,
                    snippet: this.maskSecrets(lineText.trim()).slice(0, 140),
                  });
                  break;
                }
              }
            });
          }
        } catch {
          // ignore unreadable files
        }
      }
    };

    walk(canonicalRoot);
    return findings;
  }

  /**
   * Computes a SHA-256 fingerprint of configuration keys (never secret values!).
   */
  public computeConfigFingerprint(projectRoot: string): string {
    const canonicalRoot = fs.realpathSync(path.resolve(projectRoot));
    const keys: string[] = [];
    for (const file of ['.env', '.env.local', '.env.example', 'package.json']) {
      const p = path.join(canonicalRoot, file);
      if (!fs.existsSync(p)) continue;
      if (file.startsWith('.env')) {
        const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
        for (const l of lines) {
          const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
          if (m) keys.push(`${file}:${m[1]}`);
        }
      } else if (file === 'package.json') {
        try {
          const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
          keys.push(`pkg:${pkg.name ?? ''}@${pkg.version ?? ''}`);
        } catch {
          // ignore
        }
      }
    }
    keys.sort();
    return crypto.createHash('sha256').update(keys.join('|')).digest('hex').slice(0, 16);
  }
}
