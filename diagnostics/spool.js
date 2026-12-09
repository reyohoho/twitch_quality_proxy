'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const digest = payload => createHash('sha256').update(payload).digest('hex');
const conflict = () => Object.assign(new Error('Report ID conflict'), { status: 409 });

class Spool {
  constructor({ spoolDir, maxSpoolReports, maxSpoolBytes }) {
    this.dir = spoolDir;
    this.maxReports = maxSpoolReports;
    this.maxBytes = maxSpoolBytes;
    this.entries = new Map();
    this.bytes = 0;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // shortcut: exactly one collector owns each spool volume; use separate volumes when scaling.
    try {
      for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
        if (entry.name.endsWith('.tmp')) { fs.unlinkSync(join(this.dir, entry.name)); continue; }
        if (!entry.isFile() || !/^[0-9a-f-]{36}(\.conflict)?\.json$/.test(entry.name)) throw new Error('Unexpected spool entry');
        const path = join(this.dir, entry.name);
        const bytes = fs.statSync(path).size;
        if (bytes > 132096) throw new Error('Oversized spool entry');
        const record = JSON.parse(fs.readFileSync(path, 'utf8'));
        const report = JSON.parse(record.payload);
        if (!Number.isSafeInteger(record.receivedAt) || record.receivedAt < 0 || digest(record.payload) !== record.hash || !entry.name.startsWith(report.id + '.')) throw new Error('Corrupt spool entry');
        if (this.entries.has(report.id)) throw new Error('Duplicate spool entry');
        this.entries.set(report.id, { path, bytes, hash: record.hash, conflict: entry.name.endsWith('.conflict.json') });
        this.bytes += bytes;
      }
      this.syncDir();
    } catch (error) { throw error; }
  }

  syncDir() {
    const fd = fs.openSync(this.dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  existing(id, hash) {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.hash !== hash || entry.conflict) throw conflict();
    const fd = fs.openSync(entry.path, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    this.syncDir();
    return true;
  }

  put(record) {
    const id = JSON.parse(record.payload).id;
    if (this.existing(id, record.hash)) return;
    const raw = JSON.stringify(record);
    const bytes = Buffer.byteLength(raw);
    if (this.entries.size >= this.maxReports || this.bytes + bytes > this.maxBytes) throw Object.assign(new Error('Spool capacity reached'), { status: 503 });
    const path = join(this.dir, id + '.json');
    const temp = join(this.dir, randomUUID() + '.tmp');
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.linkSync(temp, path);
      this.entries.set(id, { path, bytes, hash: record.hash, conflict: false });
      this.bytes += bytes;
      fs.unlinkSync(temp);
      this.syncDir();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  pending(limit = 32) {
    const result = [];
    for (const [id, entry] of this.entries) {
      if (!entry.conflict) result.push({ id, record: JSON.parse(fs.readFileSync(entry.path, 'utf8')) });
      if (result.length === limit) break;
    }
    return result;
  }

  remove(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    fs.unlinkSync(entry.path);
    // A crash before directory fsync can replay the file; MySQL's primary key makes that harmless.
    this.entries.delete(id); this.bytes -= entry.bytes;
    this.syncDir();
  }

  quarantine(id) {
    const entry = this.entries.get(id);
    const path = join(this.dir, id + '.conflict.json');
    fs.renameSync(entry.path, path);
    entry.path = path; entry.conflict = true;
    this.syncDir();
  }

  status() {
    let conflicts = 0;
    for (const entry of this.entries.values()) if (entry.conflict) conflicts++;
    return { reports: this.entries.size, bytes: this.bytes, conflicts };
  }

  check() {
    const path = join(this.dir, randomUUID() + '.tmp');
    const fd = fs.openSync(path, 'wx', 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); fs.unlinkSync(path); }
    this.syncDir();
    if (this.entries.size >= this.maxReports || this.bytes >= this.maxBytes) throw new Error('Spool full');
  }

  close() { this.syncDir(); }
}

module.exports = { Spool, digest };
