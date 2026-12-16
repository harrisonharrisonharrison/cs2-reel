import fs from 'node:fs';
import path from 'node:path';

// Remembers the newest share code seen and what happened to every match.
export class State {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'state.json');
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { lastShareCode: null, matches: {} };
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get lastShareCode() {
    return this.data.lastShareCode;
  }

  set lastShareCode(code) {
    this.data.lastShareCode = code;
    this.save();
  }

  match(matchId) {
    return this.data.matches[matchId];
  }

  updateMatch(matchId, patch) {
    this.data.matches[matchId] = { ...this.data.matches[matchId], ...patch, updatedAt: new Date().toISOString() };
    this.save();
  }
}
