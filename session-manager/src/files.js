// Helpers for copying files into a session: workspace path validation and a minimal ustar writer
// (Docker's "copy to container" API takes a tar archive).
import path from 'node:path';

export class PathError extends Error {}

/**
 * Validates a path relative to /workspace and returns its normalised segments.
 * Rejects absolute paths outside /workspace, "..", empty and control characters.
 */
export function workspaceSegments(input) {
  let p = String(input ?? '').trim().replace(/\\/g, '/');
  if (p.startsWith('/workspace/')) p = p.slice('/workspace/'.length);
  else if (p.startsWith('/')) throw new PathError('path must be relative to /workspace');
  if (/[\x00-\x1f\x7f]/.test(p)) throw new PathError('path contains control characters');
  const segs = p.split('/').filter(s => s !== '' && s !== '.');
  if (!segs.length) throw new PathError('path is empty');
  if (segs.some(s => s === '..')) throw new PathError('path must not contain ".."');
  if (segs.some(s => Buffer.byteLength(s) > 100)) throw new PathError('path segment longer than 100 bytes');
  if (Buffer.byteLength(segs.join('/')) > 240) throw new PathError('path longer than 240 bytes');
  return segs;
}

/** Safe single file name from an uploaded file name (no directories). */
export function safeFileName(name) {
  const base = path.posix.basename(String(name ?? '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!base || base === '.' || base === '..') throw new PathError('invalid file name');
  return base;
}

function octal(n, width) {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header({ name, size = 0, type = '0', mode = 0o644, uid = 1000, gid = 1000, mtime = Math.floor(Date.now() / 1000) }) {
  const b = Buffer.alloc(512);
  let full = Buffer.from(name);
  let prefix = Buffer.alloc(0);
  if (full.length > 100) {
    // Split at a "/" so that name <= 100 and prefix <= 155 bytes.
    const s = name;
    let cut = -1;
    for (let i = s.length - 1; i > 0; i--) {
      if (s[i] === '/' && Buffer.byteLength(s.slice(i + 1)) <= 100 && Buffer.byteLength(s.slice(0, i)) <= 155) { cut = i; break; }
    }
    if (cut < 0) throw new PathError('path too long for tar');
    prefix = Buffer.from(s.slice(0, cut));
    full = Buffer.from(s.slice(cut + 1));
  }
  full.copy(b, 0);
  b.write(octal(mode, 8), 100, 'ascii');
  b.write(octal(uid, 8), 108, 'ascii');
  b.write(octal(gid, 8), 116, 'ascii');
  b.write(octal(size, 12), 124, 'ascii');
  b.write(octal(mtime, 12), 136, 'ascii');
  b.write('        ', 148, 'ascii'); // checksum placeholder
  b.write(type, 156, 'ascii');
  b.write('ustar\0', 257, 'ascii');
  b.write('00', 263, 'ascii');
  b.write('claude', 265, 'ascii');
  b.write('claude', 297, 'ascii');
  prefix.copy(b, 345);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(octal(sum, 7) + ' ', 148, 'ascii');
  return b;
}

/**
 * Same archive as tarFile, but streams the file body from `source` (e.g. the HTTP request) instead of holding it
 * in memory. `size` must be the exact byte count; a source that ends early or runs long is an error.
 */
export async function* tarStream(segs, source, size, { mode = 0o644 } = {}) {
  for (let i = 1; i < segs.length; i++) yield header({ name: segs.slice(0, i).join('/') + '/', type: '5', mode: 0o755 });
  yield header({ name: segs.join('/'), size, mode });
  let n = 0;
  for await (const chunk of source) {
    n += chunk.length;
    if (n > size) throw new PathError('upload is larger than its Content-Length');
    yield chunk;
  }
  if (n !== size) throw new PathError(`upload ended after ${n} of ${size} bytes`);
  const pad = (512 - (size % 512)) % 512;
  yield Buffer.alloc(pad + 1024);
}

/**
 * Tar archive with the parent directories of `segs` (owned by uid 1000) and one file.
 * Extracted at /workspace, it produces /workspace/<segs...>.
 */
export function tarFile(segs, data, { mode = 0o644 } = {}) {
  const parts = [];
  for (let i = 1; i < segs.length; i++) parts.push(header({ name: segs.slice(0, i).join('/') + '/', type: '5', mode: 0o755 }));
  parts.push(header({ name: segs.join('/'), size: data.length, mode }));
  parts.push(data);
  const pad = (512 - (data.length % 512)) % 512;
  if (pad) parts.push(Buffer.alloc(pad));
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
