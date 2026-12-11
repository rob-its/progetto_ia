import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import "./style.css";

type Plugin = { slug: string; name: string; version: string };
type PluginRequest = {
  type: "plugin-request";
  requestId: string;
  method: "list";
  resource: "customers" | "orders" | "invoices";
  query?: Record<string, string>;
};

async function getJSON<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 401 ? "Your session has expired." : "Request failed.");
  return response.json() as Promise<T>;
}

export function App() {
  const [username, setUsername] = useState<string>();
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [active, setActive] = useState<Plugin>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);

  const refresh = useCallback(async () => {
    try {
      const session = await getJSON<{ username: string }>("/api/me");
      const installed = await getJSON<Plugin[]>("/api/plugins");
      setUsername(session.username);
      setPlugins(installed);
      setActive((current) => installed.find((item) => item.slug === current?.slug) ?? installed[0]);
      setError("");
    } catch (reason) {
      setUsername(undefined);
      setPlugins([]);
      setActive(undefined);
      if (reason instanceof Error && !reason.message.includes("session has expired")) {
        setError("Sign in to continue.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const handlePluginMessage = async (event: MessageEvent<unknown>) => {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow ||
          !active || !isPluginRequest(event.data)) {
        return;
      }
      const message = event.data;
      const query = message.query ?? {};
      if (!query || typeof query !== "object" || Array.isArray(query) ||
          Object.entries(query).some(([key, value]) => typeof key !== "string" ||
            typeof value !== "string" || value.length > 200)) {
        reply({ type: "plugin-response", requestId: message.requestId, ok: false, error: "Invalid query." });
        return;
      }
      try {
        const parameters = new URLSearchParams(query);
        const response = await fetch(
          `/api/plugin-data/${encodeURIComponent(active.slug)}/${message.resource}?${parameters}`,
          { credentials: "same-origin", cache: "no-store" }
        );
        const payload = await response.json() as unknown;
        if (!response.ok) throw new Error("The data request could not be completed.");
        reply({ type: "plugin-response", requestId: message.requestId, ok: true, data: payload });
      } catch (reason) {
        reply({
          type: "plugin-response",
          requestId: message.requestId,
          ok: false,
          error: reason instanceof Error ? reason.message : "The data request failed."
        });
      }
    };
    const reply = (message: Record<string, unknown>) => {
      frame.current?.contentWindow?.postMessage(message, "*");
    };
    window.addEventListener("message", handlePluginMessage);
    return () => window.removeEventListener("message", handlePluginMessage);
  }, [active]);

  async function login(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          username: form.get("username"),
          password: form.get("password")
        })
      });
      if (!response.ok) throw new Error(response.status === 429
        ? "Too many attempts. Try again later."
        : "Incorrect username or password.");
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Sign-in failed.");
    }
  }

  async function logout(): Promise<void> {
    try {
      await fetch("/api/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" }
      });
    } finally {
      setUsername(undefined);
      setPlugins([]);
      setActive(undefined);
    }
  }

  if (loading) return <main className="loading">Loading workspace…</main>;
  if (!username) {
    return (
      <main className="signin-shell">
        <form className="signin-card" onSubmit={(event) => void login(event)}>
          <div className="eyebrow">CUSTOMER WORKSPACE</div>
          <h1>Sign in</h1>
          <p>Sign in to view your workspace.</p>
          <label htmlFor="username">Username</label>
          <input id="username" name="username" autoComplete="username" required maxLength={100} />
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
          {error && <div className="notice" role="alert">{error}</div>}
          <button type="submit">Continue</button>
        </form>
      </main>
    );
  }

  return (
    <div className="workspace">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">C</span><span>Customer workspace</span></div>
        <div className="nav-label">YOUR PLUGINS</div>
        <nav aria-label="Plugins">
          {plugins.map((plugin) => (
            <button
              className={`nav-item${active?.slug === plugin.slug ? " selected" : ""}`}
              key={plugin.slug}
              onClick={() => setActive(plugin)}
            >
              <span className="plugin-dot" />{plugin.name}
            </button>
          ))}
          {plugins.length === 0 && <p className="empty-sidebar">No plugins are enabled yet.</p>}
        </nav>
        <div className="account">
          <div className="avatar">{username.slice(0, 1).toUpperCase()}</div>
          <span className="account-name">{username}</span>
          <button className="signout" onClick={() => void logout()} aria-label="Sign out" title="Sign out">↗</button>
        </div>
      </aside>
      <main className="content">
        <header className="topbar"><span>WORKSPACE</span><span className="secure-label">Private session</span></header>
        {active ? (
          <section className="plugin-panel">
            <div className="plugin-heading">
              <div><div className="eyebrow">PLUGIN</div><h1>{active.name}</h1></div>
              <span className="version">v{active.version}</span>
            </div>
            <iframe
              key={`${active.slug}:${active.version}`}
              ref={frame}
              title={active.name}
              src={`/plugins/${encodeURIComponent(active.slug)}`}
              sandbox="allow-scripts"
              referrerPolicy="same-origin"
            />
          </section>
        ) : (
          <section className="welcome">
            <div className="welcome-icon">✦</div>
            <div className="eyebrow">WORKSPACE READY</div>
            <h1>Welcome back</h1>
            <p>Your enabled plugins will appear here when they are assigned to this customer.</p>
          </section>
        )}
      </main>
    </div>
  );
}

function isPluginRequest(value: unknown): value is PluginRequest {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return message.type === "plugin-request"
    && typeof message.requestId === "string"
    && message.requestId.length <= 100
    && message.method === "list"
    && ["customers", "orders", "invoices"].includes(String(message.resource));
}

