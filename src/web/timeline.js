// The beat timeline (phase 2). For now: the song list.
import path from 'node:path';
import { DEFAULT_MUSIC, songsIn } from '../music.js';

export function timelineRoutes({ HttpError }) {
  return {
    async pinsFor() {
      return {};
    },
    handle() {
      throw new HttpError(404, 'Not found');
    },
    songs(req, res, { cfg, json }) {
      const music = { ...DEFAULT_MUSIC, ...cfg.music };
      return json(res, 200, songsIn(music.folder).map((s) => ({ name: path.basename(s) })));
    },
  };
}
