// Indirection between the ui_* operations and the relay store that carries
// commands to the user's open tab. The registry is also bundled into the
// browser, where no relay exists, so the ops depend only on this port and the
// host installs its store with installUiRelay() on the server.
import type { Result } from "../result.js";
import type { UiCommand, UiPageSnapshot } from "../ui/contract.js";

export interface StoredSnapshot extends UiPageSnapshot {
  updatedAt: number;
}

export interface UiRelayPort {
  pickPage(userId: string, tabId?: string): Promise<StoredSnapshot | null>;
  livePages(userId: string): Promise<StoredSnapshot[]>;
  enqueueCommand(userId: string, tabId: string, cmd: UiCommand): Promise<void>;
  awaitResult(userId: string, cmdId: string): Promise<Result<unknown> | undefined>;
}

declare global {
  // eslint-disable-next-line no-var
  var __uiRelayPort: UiRelayPort | undefined;
}

export function installUiRelay(port: UiRelayPort): void {
  globalThis.__uiRelayPort = port;
}

export function uiRelay(): UiRelayPort | undefined {
  return globalThis.__uiRelayPort;
}
