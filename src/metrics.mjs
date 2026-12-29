// Non-sensitive operation telemetry & exact byte accounting (separated into app vs derived disk writes).
import fs from 'node:fs';
import path from 'node:path';

export class MetricsTracker {
  constructor(operation, spaceId) {
    this.operation = operation;
    this.spaceId = spaceId || null;
    this.startedAtMs = Date.now();
    this.diskBytesRead = 0;
    this.appBytesWritten = 0;
    this.derivedBytesWritten = 0;
    this.filesScanned = 0;
    this.filesRead = 0;
    this.filesFailed = 0;
  }

  addDiskRead(bytes) {
    this.diskBytesRead += bytes;
    this.filesRead += 1;
  }

  addDiskWrite(bytes, { derived = false } = {}) {
    if (derived) this.derivedBytesWritten += bytes;
    else this.appBytesWritten += bytes;
  }

  addDerivedWrite(bytes) {
    this.derivedBytesWritten += bytes;
  }

  addAppWrite(bytes) {
    this.appBytesWritten += bytes;
  }

  addScanned() {
    this.filesScanned += 1;
  }

  addFailed() {
    this.filesFailed += 1;
  }

  finalize(payload, internalDir, { allowLog = false, pretty = true } = {}) {
    const durationMs = Math.max(0, Date.now() - this.startedAtMs);
    const totalDiskWritten = this.appBytesWritten + this.derivedBytesWritten;

    const serialize = (obj) =>
      pretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj) + '\n';

    const provisional = {
      ...payload,
      size: {
        ...(payload.size || {}),
        diskBytesRead: this.diskBytesRead,
        diskBytesWritten: totalDiskWritten,
        appBytesWritten: this.appBytesWritten,
        derivedBytesWritten: this.derivedBytesWritten,
        outputBytes: 0,
      },
    };

    // Stabilize exact stdout byte count (converges in 2 passes)
    for (let pass = 0; pass < 3; pass++) {
      const len = Buffer.byteLength(serialize(provisional), 'utf8');
      if (provisional.size.outputBytes === len) break;
      provisional.size.outputBytes = len;
    }

    if (allowLog && internalDir) {
      try {
        if (fs.existsSync(internalDir)) {
          const logPath = path.join(internalDir, 'metrics.jsonl');
          const entryLine =
            JSON.stringify({
              ts: new Date().toISOString(),
              op: this.operation,
              space: this.spaceId,
              status: provisional.status || (provisional.ok ? 'OK' : 'ERROR'),
              diskBytesRead: this.diskBytesRead,
              diskBytesWritten: totalDiskWritten,
              appBytesWritten: this.appBytesWritten,
              derivedBytesWritten: this.derivedBytesWritten,
              outputBytes: provisional.size.outputBytes,
              filesScanned: this.filesScanned,
              filesRead: this.filesRead,
              filesFailed: this.filesFailed,
              truncated: Boolean(provisional.truncated),
              durationMs,
            }) + '\n';
          fs.appendFileSync(logPath, entryLine, 'utf8');
        }
      } catch {
        // Never fail an operation because metrics log directory is read-only.
      }
    }

    return provisional;
  }
}
