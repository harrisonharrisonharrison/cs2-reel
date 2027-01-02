// Small named JSON documents, one file each: beat presets and saved frag movies.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** A readable file name for a name; the hash keeps different names apart. */
export function slugOf(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  return `${slug || 'x'}-${createHash('sha1').update(name).digest('hex').slice(0, 6)}`;
}

export function checkName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f]/.test(name)) {
    throw new Error('Give it a name of 1 to 80 characters.');
  }
  return name.trim();
}

export class Store {
  constructor(dir, what) {
    this.dir = dir;
    this.what = what;
  }

  fileOf(name) {
    return path.join(this.dir, `${slugOf(name)}.json`);
  }

  list() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        return typeof doc?.name === 'string' ? [doc] : [];
      } catch {
        return [];
      }
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** By name, or by the start of one when only one fits. */
  find(name) {
    const all = this.list();
    const lower = String(name).toLowerCase();
    const exact = all.find((d) => d.name === name) ?? all.find((d) => d.name.toLowerCase() === lower);
    if (exact) return exact;
    const starts = all.filter((d) => d.name.toLowerCase().startsWith(lower));
    if (starts.length === 1) return starts[0];
    const names = all.map((d) => d.name).join(', ');
    throw new Error(starts.length ? `Which ${this.what}? "${name}" fits ${starts.map((d) => d.name).join(', ')}.` : `No ${this.what} "${name}"${names ? ` (there are: ${names})` : ' (none saved yet)'}.`);
  }

  save(doc) {
    const out = { ...doc, name: checkName(doc.name), updatedAt: new Date().toISOString() };
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.fileOf(out.name);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    return out;
  }

  remove(name) {
    fs.rmSync(this.fileOf(name), { force: true });
  }
}
