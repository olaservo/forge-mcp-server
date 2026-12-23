import { Bridge } from "./bridge.js";
import type { SeatStatus } from "./seat-events.js";

/**
 * Long-polls the bridge's `/wait` and reports every revision change, so a transport can push
 * `notifications/resources/updated` for `forge://status` to `subscriptions/listen` subscribers
 * instead of the agent polling forge_wait. One watcher per process; it idles with one open
 * request to the bridge and backs off while the bridge is down. The first status it reads is not a
 * change; `onSeed` receives it.
 */
export class StatusWatcher {
  private running = false;
  private since = -1;
  /** Whether a status has been read. The first one is the seed. */
  private seeded = false;

  constructor(
    private readonly bridge: Bridge,
    private readonly onChange: (revision: number, status: SeatStatus) => void | Promise<void>,
    private readonly opts: {
      timeoutSeconds?: number;
      retryMs?: number;
      sleep?: (ms: number) => Promise<void>;
      onSeed?: (status: SeatStatus) => void | Promise<void>;
    } = {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
  }

  private async loop(): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (this.running) {
      let status: SeatStatus & { revision: number };
      try {
        status = await this.bridge.get<SeatStatus & { revision: number }>("/wait", {
          since: this.since,
          timeout: this.opts.timeoutSeconds ?? 30,
        });
      } catch {
        if (!this.running) return;
        // A bridge that was restarted counts from zero, and holds a wait on the old bridge's revision until it times out.
        this.since = -1;
        await sleep(this.opts.retryMs ?? 5000);
        continue;
      }
      if (!this.running) return;
      if (status.revision === this.since) continue;
      this.since = status.revision;
      const seeded = this.seeded;
      this.seeded = true;
      // The bridge answered, so a failure here is not an outage to wait out.
      try {
        if (seeded) await this.onChange(status.revision, status);
        else await this.opts.onSeed?.(status);
      } catch (e) {
        console.error(`forge-mcp-server: bridge revision ${status.revision} was not handled: ${(e as Error).message}`);
      }
    }
  }
}
