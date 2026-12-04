import { Controller, Post, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { GoogleBackupGuard } from './google-backup.guard';
import type { Response } from 'express';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const retryWindowMs = 10 * 60 * 1000;

async function createArchive() {
  const directory = await mkdtemp(join(tmpdir(), 'billku-cloud-backup-'));
  try {
    // Run SQLite and OpenSSL in another process so customers can continue using the API.
    const tool = resolve('scripts/cloud-backup.js');
    const { stdout } = await run(process.execPath, [tool, directory], { timeout: 180_000, maxBuffer: 16_384, windowsHide: true });
    const archive = JSON.parse(stdout) as { file: string; bytes: number; sha256: string; recipientFingerprint: string };
    const name = basename(archive.file);
    if (dirname(archive.file) !== directory || !/^billku-[\dTZ-]+-[a-f0-9]{64}\.db\.cms$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(archive.sha256) || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(archive.recipientFingerprint)) {
      throw Error('Invalid encrypted backup metadata.');
    }
    // Google Apps Script accepts responses up to 50 MB. Bound memory before reading the file.
    const size = (await stat(archive.file)).size;
    if (size !== archive.bytes || !size || size > 50 * 1024 * 1024) throw Error('Unexpected archive size.');
    return { data: await readFile(archive.file), name, sha256: archive.sha256, fingerprint: archive.recipientFingerprint };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

@ApiExcludeController()
@Controller('operations')
@UseGuards(GoogleBackupGuard)
export class CloudBackupController {
  private recent?: { key: string; result: ReturnType<typeof createArchive> };

  @Post('cloud-backup')
  async backup(@Res() res: Response) {
    // Roll over at 02:00 Jakarta (19:00 UTC). Concurrent requests and short retries share one ciphertext.
    const day = new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);
    const key = day + '\n' + process.env.BILLKU_CLOUD_BACKUP_CERT;
    if (this.recent?.key !== key) {
      const pending = { key, result: createArchive() };
      this.recent = pending;
      const forget = () => { if (this.recent === pending) this.recent = undefined; };
      void pending.result.then(() => setTimeout(forget, retryWindowMs).unref(), forget);
    }
    const archive = await this.recent!.result.catch(() => { throw new ServiceUnavailableException('Encrypted backup unavailable.'); });
    res.status(200).set({
      'Cache-Control': 'private, no-store',
      'Content-Type': 'application/pkcs7-mime',
      'Content-Length': String(archive.data.length),
      'X-BillKu-Backup-Name': archive.name,
      'X-BillKu-Backup-SHA256': archive.sha256,
      'X-BillKu-Recipient-Fingerprint': archive.fingerprint,
    }).end(archive.data);
  }
}
