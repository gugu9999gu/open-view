// Deterministic mock execFile/spawn runner for mobile device tests (zero adb/emulator required).
import { EventEmitter } from 'node:events';
import path from 'node:path';

/** Minimal valid 1x1 PNG buffer (with configurable IHDR width/height for screen dimension checks). */
export function createFakePng(width = 1080, height = 2400) {
  const buf = Buffer.alloc(32, 0);
  buf[0] = 0x89; buf[1] = 0x50; buf[2] = 0x4e; buf[3] = 0x47;
  buf[4] = 0x0d; buf[5] = 0x0a; buf[6] = 0x1a; buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

export function createFakeRunner(table = {}) {
  const calls = [];
  const spawns = [];

  return {
    calls,
    spawns,
    async execFile(bin, args, opts = {}) {
      calls.push({ bin, args: [...args], opts });
      const base = path.basename(String(bin || '')).replace(/\.(?:exe|bat)$/i, '').toLowerCase();
      const key = `${base} ${args.join(' ')}`;
      const entry = table[key];
      if (!entry) {
        const err = new Error(`ENOENT: unexpected command "${key}"`);
        err.code = 'ENOENT';
        throw err;
      }
      if (typeof entry === 'function') return entry(bin, args, opts);
      if (entry instanceof Error) throw entry;
      return { stdout: entry.stdout ?? '', stderr: entry.stderr ?? '' };
    },
    spawn(bin, args) {
      const ee = new EventEmitter();
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      let killed = false;
      const proc = Object.assign(ee, {
        stdout,
        stderr,
        get killed() { return killed; },
        emitLine(line) {
          stdout.emit('data', Buffer.from(String(line) + '\n', 'utf8'));
        },
        kill() {
          killed = true;
          ee.emit('exit', 0);
        },
      });
      spawns.push({ bin, args: [...args], proc });
      return proc;
    },
  };
}
