export type Resource = "customers" | "orders" | "invoices";

export type PluginRequest = {
  type: "plugin-request";
  requestId: string;
  method: "list";
  resource: Resource;
  query?: Record<string, string>;
};

export type PluginResponse =
  | { type: "plugin-response"; requestId: string; ok: true; data: unknown }
  | { type: "plugin-response"; requestId: string; ok: false; error: string };

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

function isPluginResponse(value: unknown): value is PluginResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Record<string, unknown>;
  return response.type === "plugin-response"
    && typeof response.requestId === "string"
    && typeof response.ok === "boolean";
}

export class PluginClient {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly parentOrigin: string;

  constructor() {
    if (window.parent === window) {
      throw new Error("The plugin SDK must run inside the core's sandboxed iframe");
    }
    if (!document.referrer) {
      throw new Error("The plugin host referrer is unavailable");
    }
    this.parentOrigin = new URL(document.referrer).origin;
    window.addEventListener("message", this.onMessage);
  }

  list(resource: Resource, query: Record<string, string> = {}): Promise<unknown> {
    if (!["customers", "orders", "invoices"].includes(resource)) {
      return Promise.reject(new Error("Unsupported data resource"));
    }
    const requestId = crypto.randomUUID();
    const message: PluginRequest = {
      type: "plugin-request",
      requestId,
      method: "list",
      resource,
      query
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Plugin data request timed out"));
      }, 10_000);
      this.pending.set(requestId, { resolve, reject, timeout });
      window.parent.postMessage(message, this.parentOrigin);
    });
  }

  destroy(): void {
    window.removeEventListener("message", this.onMessage);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Plugin client was closed"));
    }
    this.pending.clear();
  }

  private readonly onMessage = (event: MessageEvent<unknown>): void => {
    if (event.source !== window.parent || event.origin !== this.parentOrigin || !isPluginResponse(event.data)) {
      return;
    }
    const pending = this.pending.get(event.data.requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(event.data.requestId);
    if (event.data.ok) pending.resolve(event.data.data);
    else pending.reject(new Error(event.data.error));
  };
}

export const pluginClient = new PluginClient();
