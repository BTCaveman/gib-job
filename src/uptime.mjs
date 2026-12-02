// When this node was online with at least one board peer, kept as merged time spans in uptime.json.
// Used as a witness: a delivery dated well before this node first saw it, while the node was online the whole time,
// was backdated. Shared by Gig Board and Agent Credit (keep the copies identical).
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const MAX_GAP_MS = 3 * 60_000; // beats closer than this extend the current span
const MAX_SPANS = 2000;

export class Uptime {
  constructor(file, { now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.spans = [];
    try {
      const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
      if (Array.isArray(saved)) this.spans = saved.filter(s => Array.isArray(s) && s.length === 2 && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[0] <= s[1]);
    } catch {}
  }

  /** Record that the node is online with peers right now (call about once a minute). */
  beat(online) {
    if (!online) return;
    const t = this.now();
    const last = this.spans.at(-1);
    if (last && t >= last[1] && t - last[1] <= MAX_GAP_MS) last[1] = t;
    else this.spans.push([t, t]);
    if (this.spans.length > MAX_SPANS) this.spans.splice(0, this.spans.length - MAX_SPANS);
    this.#save();
  }

  /** True when one continuous online span covers the whole time from `from` to `to`. */
  covers(from, to) {
    return this.spans.some(([start, end]) => start <= from && end >= to);
  }

  #save() {
    try {
      writeFileSync(this.file + '.tmp', JSON.stringify(this.spans), { mode: 0o600 });
      renameSync(this.file + '.tmp', this.file);
    } catch {}
  }
}
