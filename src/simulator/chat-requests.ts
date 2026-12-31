import { SimulatorError } from "./client";

/**
 * The agents transport routes an HTTP response by request id. Legacy SSE uses the session's single socket.
 * Keep the wait on the socket that actually asked for it, including when a client closes without sending
 * notifications/cancelled. An interrupted response (especially a private listener) must never follow a
 * reused request id or a replacement SSE connection.
 */
export class ChatRequests {
  private readonly active = new Map<WebSocket, Set<AbortController>>();

  constructor(private readonly socketFor: (id: string) => WebSocket | null) {}

  close(socket: WebSocket) {
    const pending = this.active.get(socket);
    this.active.delete(socket);
    for (const controller of pending ?? []) controller.abort();
  }

  async run<T>(id: string | number, signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const key = String(id);
    const socket = this.socketFor(key);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new SimulatorError("DISCONNECTED", "Open the Scry connection before using chat.");
    }
    const abort = new AbortController();
    const pending = this.active.get(socket) ?? new Set<AbortController>();
    pending.add(abort);
    this.active.set(socket, pending);
    try {
      const value = await action(AbortSignal.any([signal, abort.signal]));
      if (abort.signal.aborted || this.socketFor(key) !== socket) {
        throw new SimulatorError("DISCONNECTED", "The original connection closed. Check Studio before trying again.");
      }
      return value;
    } finally {
      pending.delete(abort);
      if (!pending.size) this.active.delete(socket);
    }
  }
}
