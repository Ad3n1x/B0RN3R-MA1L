import type { Response } from 'express';

/** Minimal SSE hub: one stream per inbox public id. */
export class SseHub {
  private streams = new Map<string, Set<Response>>();
  private heartbeats = new Map<string, NodeJS.Timeout>();

  add(inboxPublicId: string, res: Response) {
    let set = this.streams.get(inboxPublicId);
    if (!set) { set = new Set(); this.streams.set(inboxPublicId, set); }
    set.add(res);
    if (!this.heartbeats.has(inboxPublicId)) {
      const timer = setInterval(() => this.publish(inboxPublicId, 'ping', {}), 25000);
      timer.unref?.();
      this.heartbeats.set(inboxPublicId, timer);
    }
    res.on('close', () => this.remove(inboxPublicId, res));
  }

  remove(inboxPublicId: string, res: Response) {
    const set = this.streams.get(inboxPublicId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) {
      this.streams.delete(inboxPublicId);
      const t = this.heartbeats.get(inboxPublicId);
      if (t) clearInterval(t);
      this.heartbeats.delete(inboxPublicId);
    }
  }

  publish(inboxPublicId: string, event: string, data: unknown) {
    const set = this.streams.get(inboxPublicId);
    if (!set?.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...set]) {
      try { res.write(payload); } catch { this.remove(inboxPublicId, res); }
    }
  }
}
