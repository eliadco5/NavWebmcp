// The page's confirmation dialog queue (NavWebMcp 3.12.1, security P6).
// Client-safe and pure. Each request to confirm is its own entry with its own
// id: the dialog shows the first, and an approval settles exactly the request
// that was on screen when the user clicked. A second request that arrives while
// one is open waits its turn; it never replaces the one being shown.
import type { ActionPreview } from "@navwebmcp/server";

export interface PendingConfirmation {
  id: number;
  name: string;
  input: Record<string, unknown>;
  preview?: ActionPreview;
  /** An agent asked (the in-page bridge), not the user's own click. */
  fromAgent: boolean;
  resolve: (approved: boolean) => void;
}

export class ConfirmQueue {
  private items: PendingConfirmation[] = [];
  private nextId = 1;
  constructor(private readonly onChange: (head: PendingConfirmation | null) => void = () => {}) {}

  /** Ask; resolves when the user decides on this very request. */
  ask(name: string, input: Record<string, unknown>, preview: ActionPreview | undefined, fromAgent: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      this.items.push({ id: this.nextId++, name, input, preview, fromAgent, resolve });
      if (this.items.length === 1) this.onChange(this.items[0]);
    });
  }

  /** The request on screen, or null. */
  head(): PendingConfirmation | null {
    return this.items[0] ?? null;
  }

  /** Settle request `id` (the one the user saw), and show the next. A stale id does nothing. */
  settle(id: number, approved: boolean): void {
    const i = this.items.findIndex((x) => x.id === id);
    if (i === -1) return;
    const [item] = this.items.splice(i, 1);
    item.resolve(approved);
    if (i === 0) this.onChange(this.items[0] ?? null);
  }

  /** Deny everything still waiting (the page is going away). */
  cancelAll(): void {
    const all = this.items.splice(0);
    for (const x of all) x.resolve(false);
    this.onChange(null);
  }
}
