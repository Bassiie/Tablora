import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { writer } from '../src/disk.js';

test('disk: a file that is refused right away does not come back after cleaning up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-disk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 100; i++) {
    const file = path.join(dir, String(i));
    await assert.rejects(pipeline(Readable.from([Buffer.alloc(10)]), async function* () { throw new Error('full'); }, await writer(file)), /full/);
    fs.rmSync(file, { force: true });
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(fs.readdirSync(dir), []);
});
