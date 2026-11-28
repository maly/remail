import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { EngineError } from './errors.ts';
import type { ArtifactRef, ArtifactStore } from './types.ts';

// Write-once diagnostic artifacts under <ENGINE_DATA_DIR>/artifacts. Every file is written to a
// temp file, fsynced, then published under its final name without ever replacing an existing
// file (hard link, `wx` semantics), and the directory is fsynced. Paths and hashes go to the DB.

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

// Deterministic JSON: object keys sorted by UTF-16 code units, no whitespace. Used for artifact
// hashes and for config/input fingerprints (config_sha256 etc.).
export function canonicalJson(value: unknown): string {
  const out = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('canonicalJson: non-finite number');
    if (typeof v === 'bigint') throw new TypeError('canonicalJson: bigint');
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const src = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) sorted[k] = src[k];
      return sorted;
    }
    return v;
  });
  if (out === undefined) throw new TypeError('canonicalJson: value is not serializable');
  return out;
}

// Validates a store-relative path: forward slashes, no '.', '..', empty or absolute segments.
export function normalizeRel(rel: string): string {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\\') || rel.includes('\0') || isAbsolute(rel) ||
      rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
    throw new EngineError('bad_request', 'invalid artifact path');
  }
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) throw new EngineError('bad_request', 'invalid artifact path');
  return posix.join(...segs);
}

// fsync of a directory makes a rename/link durable on POSIX; Windows cannot open directories for it.
function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ensureDir(root: string, dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Make the new directory entries durable too.
  let d = dir;
  while (d.length > root.length && d !== dirname(d)) {
    fsyncDir(dirname(d));
    d = dirname(d);
  }
}

// Publishes tmp under final without replacing anything. Hard links fail with EEXIST if final exists;
// on file systems without hard links fall back to check + rename (single engine instance, §8.6).
function publish(tmp: string, final: string, rel: string): void {
  try {
    linkSync(tmp, final);
    unlinkSync(tmp);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      unlinkSync(tmp);
      throw new EngineError('conflict', `artifact already exists: ${rel}`);
    }
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') {
      try { unlinkSync(tmp); } catch { /* best effort */ }
      throw e;
    }
    if (existsSync(final)) {
      unlinkSync(tmp);
      throw new EngineError('conflict', `artifact already exists: ${rel}`);
    }
    renameSync(tmp, final);
  }
}

export interface EngineArtifactStore extends ArtifactStore {
  readonly root: string;
  absPath(rel: string): string;
}

export function createArtifactStore(root: string): EngineArtifactStore {
  mkdirSync(root, { recursive: true, mode: 0o700 });

  function begin(rel: string): { path: string; final: string; tmp: string; fd: number } {
    const path = normalizeRel(rel);
    const final = join(root, ...path.split('/'));
    const dir = dirname(final);
    ensureDir(root, dir);
    if (existsSync(final)) throw new EngineError('conflict', `artifact already exists: ${path}`);
    const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    return { path, final, tmp, fd };
  }

  function finish(w: { path: string; final: string; tmp: string; fd: number }): void {
    try {
      fsyncSync(w.fd);
    } finally {
      closeSync(w.fd);
    }
    publish(w.tmp, w.final, w.path);
    fsyncDir(dirname(w.final));
  }

  function abort(w: { tmp: string; fd: number }): void {
    try { closeSync(w.fd); } catch { /* already closed */ }
    try { unlinkSync(w.tmp); } catch { /* best effort */ }
  }

  function writeBytes(rel: string, data: Buffer): ArtifactRef {
    const w = begin(rel);
    try {
      let off = 0;
      while (off < data.length) off += writeSync(w.fd, data, off, data.length - off);
    } catch (e) {
      abort(w);
      throw e;
    }
    finish(w);
    return { path: w.path, sha256: sha256(data), bytes: data.length };
  }

  return {
    root,
    absPath: (rel) => join(root, ...normalizeRel(rel).split('/')),

    writeJson(rel, value) {
      return writeBytes(rel, Buffer.from(canonicalJson(value), 'utf8'));
    },

    writeText(rel, text) {
      return writeBytes(rel, Buffer.from(text, 'utf8'));
    },

    // Incremental writer (e.g. raw SSE of a model call); hash and size are computed on the fly.
    openStream(rel) {
      const w = begin(rel);
      const hash = createHash('sha256');
      let bytes = 0;
      let closed = false;
      return {
        write(chunk) {
          if (closed) throw new Error('artifact stream already closed');
          const buf = Buffer.from(chunk, 'utf8');
          try {
            let off = 0;
            while (off < buf.length) off += writeSync(w.fd, buf, off, buf.length - off);
          } catch (e) {
            closed = true;
            abort(w);
            throw e;
          }
          hash.update(buf);
          bytes += buf.length;
        },
        close() {
          if (closed) throw new Error('artifact stream already closed');
          closed = true;
          finish(w);
          return { path: w.path, sha256: hash.digest('hex'), bytes };
        },
      };
    },

    read(ref) {
      const file = join(root, ...normalizeRel(ref.path).split('/'));
      let data: Buffer;
      try {
        data = readFileSync(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new EngineError('not_found', `artifact missing: ${ref.path}`);
        throw e;
      }
      if (data.length !== ref.bytes || sha256(data) !== ref.sha256) {
        throw new EngineError('conflict', `artifact integrity check failed: ${ref.path}`);
      }
      return data.toString('utf8');
    },
  };
}
