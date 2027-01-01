import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';

export const GB = 1000 ** 3;
/** How much can be written before the disk is looked at again. */
const STEP = 16 * 1000 ** 2;

function size(dir) {
  let total = 0;
  let list = [];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true, recursive: true });
  } catch { /* a folder that is not there takes no room */ }
  for (const f of list) {
    if (!f.isFile()) continue;
    try {
      total += fs.statSync(path.join(f.parentPath, f.name)).size;
    } catch { /* just removed */ }
  }
  return total;
}

/**
 * A stream to a new file, which is there as soon as this is done. `fs.createWriteStream` makes the file a bit later, so when an upload is refused right
 * away, it could appear after it was cleaned up.
 */
export const writer = async (file, mode) => (await fs.promises.open(file, 'w', mode)).createWriteStream();

/** The room that an organization may use, so that it cannot fill the disk of the others. `limit` gives the number of GB, or null without a limit. */
export class Disk {
  constructor(dirs, limit = () => null) {
    Object.assign(this, { dirs, limit });
  }

  used() {
    return this.dirs.reduce((n, d) => n + size(d), 0);
  }

  /** For one transfer: call the result for every piece. `extra` is for temporary files, which may take that many times the room. */
  meter(extra = 1) {
    let left = 0;
    return (bytes) => {
      if (this.limit() === null || (left -= bytes) > 0) return;
      const room = this.limit() * GB * extra - this.used();
      if (room <= bytes) throw new HttpError(507, 'The storage of this organization is full ({max} GB)', { params: { max: this.limit() } });
      left = Math.min(room, STEP);
    };
  }
}
