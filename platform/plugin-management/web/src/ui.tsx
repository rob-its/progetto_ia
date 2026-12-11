import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import "./style.css";

type Tenant = {
  id: string;
  name: string;
  enabled: number;
  desired_version: number;
  applied_version: number;
  last_seen_at: string | null;
  last_status: string | null;
  last_error: string | null;
};
type Release = { version: string; digest: string; created_at: string };
type Plugin = { slug: string; name: string; releases: Release[] };
type Audit = { id: number; actor: string; action: string; subject: string; created_at: string };

async function requestJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
    headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers }
  });
  if (response.status === 401) throw new Error("session_expired");
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? "request_failed");
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function App() {
  const [admin, setAdmin] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [oneTimeKey, setOneTimeKey] = useState("");
  const [oneTimeLabel, setOneTimeLabel] = useState("");
  const [tenantForAssignment, setTenantForAssignment] = useState("");
  const [pluginForAssignment, setPluginForAssignment] = useState("");
  const [rolloutSlug, setRolloutSlug] = useState("");

  const load = useCallback(async () => {
    try {
      const session = await requestJSON<{ username: string }>("/api/admin/me");
      const [tenantList, pluginList, auditList] = await Promise.all([
        requestJSON<Tenant[]>("/api/tenants"),
        requestJSON<Plugin[]>("/api/plugins"),
        requestJSON<Audit[]>("/api/audit?limit=30")
      ]);
      setAdmin(session.username);
      setTenants(tenantList);
      setPlugins(pluginList);
      setAudit(auditList);
      setError("");
    } catch (reason) {
      setAdmin("");
      if (reason instanceof Error && reason.message !== "session_expired") setError("Sign in to manage customer instances.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function login(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await requestJSON("/api/admin/login", {
        method: "POST",
        body: JSON.stringify({ username: form.get("username"), password: form.get("password") })
      });
      setError("");
      await load();
    } catch (reason) {
      setError(reason instanceof Error && reason.message === "too_many_attempts"
        ? "Too many attempts. Try again later."
        : "Incorrect username or password.");
    }
  }

  async function logout(): Promise<void> {
    await requestJSON("/api/admin/logout", { method: "POST", body: "{}" }).catch(() => undefined);
    setAdmin("");
  }

  async function createTenant(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await requestJSON<{ id: string; name: string; instanceKey: string }>("/api/tenants", {
        method: "POST",
        body: JSON.stringify({ name: form.get("name") })
      });
      setOneTimeLabel(`Enrollment key for ${result.name} (${result.id}) — copy it now`);
      setOneTimeKey(result.instanceKey);
      formElement.reset();
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function rotateKey(tenant: Tenant): Promise<void> {
    try {
      const result = await requestJSON<{ instanceKey: string }>(`/api/tenants/${tenant.id}/rotate-key`, {
        method: "POST",
        body: "{}"
      });
      setOneTimeLabel(`Replacement enrollment key for ${tenant.name} — update its instance now`);
      setOneTimeKey(result.instanceKey);
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function setTenantEnabled(tenant: Tenant): Promise<void> {
    try {
      await requestJSON(`/api/tenants/${tenant.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !tenant.enabled })
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function createPlugin(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const created = await requestJSON<Plugin>("/api/plugins", {
        method: "POST",
        body: JSON.stringify({ slug: form.get("slug"), name: form.get("name") })
      });
      setPluginForAssignment(created.slug);
      formElement.reset();
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function uploadRelease(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const slug = String(form.get("slug"));
    const version = String(form.get("version"));
    const artifact = form.get("artifact");
    if (!(artifact instanceof File) || artifact.size === 0) {
      setError("Choose a compiled JavaScript bundle.");
      return;
    }
    try {
      await requestJSON(`/api/plugins/${encodeURIComponent(slug)}/releases/${encodeURIComponent(version)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/javascript" },
        body: artifact
      });
      formElement.reset();
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function assignPlugin(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const tenantId = String(form.get("tenantId"));
    const slug = String(form.get("slug"));
    const version = String(form.get("version"));
    const enabled = form.get("enabled") === "on";
    const apiBaseUrl = String(form.get("apiBaseUrl") ?? "").trim();
    try {
      await requestJSON(`/api/tenants/${encodeURIComponent(tenantId)}/plugins/${encodeURIComponent(slug)}`, {
        method: "PUT",
        body: JSON.stringify({ enabled, version, config: apiBaseUrl ? { apiBaseUrl } : {} })
      });
      setError("");
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function rollout(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const slug = String(form.get("slug"));
    const version = String(form.get("version"));
    const tenantIds = form.getAll("tenantIds").map(String);
    if (tenantIds.length === 0) {
      setError("Select at least one enabled customer instance.");
      return;
    }
    try {
      await requestJSON(`/api/plugins/${encodeURIComponent(slug)}/rollout`, {
        method: "POST",
        body: JSON.stringify({ version, tenantIds })
      });
      setError("");
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  if (loading) return <main className="loading">Loading control plane…</main>;
  if (!admin) {
    return (
      <main className="login-shell">
        <form className="login-card" onSubmit={(event) => void login(event)}>
          <div className="brand-icon">P</div>
          <div className="eyebrow">PLUGIN CONTROL PLANE</div>
          <h1>Operator sign in</h1>
          <p>Manage customer instances and approved plugin releases.</p>
          <label htmlFor="username">Username</label>
          <input id="username" name="username" autoComplete="username" required />
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
          {error && <div className="error" role="alert">{error}</div>}
          <button className="primary" type="submit">Continue</button>
          <div className="security-note">Central administrator access · password-only authentication</div>
        </form>
      </main>
    );
  }

  const assignedTenantOptions = tenants.filter((tenant) => tenant.enabled);
  const pluginOptions = plugins.filter((plugin) => plugin.releases.length > 0);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand"><span className="brand-icon small">P</span><strong>Plugin control plane</strong></div>
        <div className="operator"><span className="status-indicator" />{admin}<button onClick={() => void logout()}>Sign out</button></div>
      </header>
      <main className="dashboard">
        <div className="page-heading">
          <div><div className="eyebrow">CENTRAL OPERATIONS</div><h1>Manage customer instances</h1></div>
          <button className="refresh" onClick={() => void load()}>↻ Refresh</button>
        </div>
        {error && <div className="banner" role="alert">{error}<button onClick={() => setError("")}>×</button></div>}
        {oneTimeKey && (
          <div className="key-banner">
            <div><strong>{oneTimeLabel}</strong><p>It is shown once. Store it securely; the platform stores only its digest.</p></div>
            <code>{oneTimeKey}</code>
            <button onClick={() => { void navigator.clipboard?.writeText(oneTimeKey); }}>Copy key</button>
            <button className="dismiss" onClick={() => setOneTimeKey("")}>Dismiss</button>
          </div>
        )}

        <section className="metrics">
          <div className="metric"><span>CUSTOMER INSTANCES</span><strong>{tenants.length}</strong></div>
          <div className="metric"><span>ACTIVE INSTANCES</span><strong>{tenants.filter((tenant) => tenant.enabled).length}</strong></div>
          <div className="metric"><span>PLUGIN RELEASES</span><strong>{plugins.reduce((sum, plugin) => sum + plugin.releases.length, 0)}</strong></div>
        </section>

        <div className="grid-two">
          <section className="card">
            <div className="section-title"><div><div className="eyebrow">ONBOARDING</div><h2>Provision a customer</h2></div></div>
            <p className="muted">Create a per-customer instance record. Its polling key is revealed once.</p>
            <form className="inline-form" onSubmit={(event) => void createTenant(event)}>
              <input name="name" placeholder="Customer name" required maxLength={100} />
              <button className="primary" type="submit">Create instance</button>
            </form>
          </section>
          <section className="card">
            <div className="section-title"><div><div className="eyebrow">PLUGIN CATALOG</div><h2>Create a plugin</h2></div></div>
            <p className="muted">Register a first-party plugin before publishing immutable bundles.</p>
            <form className="inline-form" onSubmit={(event) => void createPlugin(event)}>
              <input name="name" placeholder="Display name" required maxLength={100} />
              <input name="slug" placeholder="plugin-slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" />
              <button className="primary" type="submit">Register</button>
            </form>
          </section>
        </div>

        <section className="card">
          <div className="section-title"><div><div className="eyebrow">CUSTOMER FLEET</div><h2>Instances</h2></div></div>
          {tenants.length === 0 ? <p className="muted">No customer instances have been provisioned.</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Customer</th><th>Instance ID</th><th>Status</th><th>Last poll</th><th>Release state</th><th /></tr></thead>
                <tbody>{tenants.map((tenant) => (
                  <tr key={tenant.id}>
                    <td className="strong">{tenant.name}</td>
                    <td><code>{tenant.id}</code></td>
                    <td><span className={`pill ${tenant.enabled ? "green" : "grey"}`}>{tenant.enabled ? "Enabled" : "Disabled"}</span></td>
                    <td>{tenant.last_seen_at ? new Date(tenant.last_seen_at).toLocaleString() : "Never"}</td>
                    <td>{tenant.last_status ?? "Pending"} · {tenant.applied_version}/{tenant.desired_version}</td>
                    <td className="actions">
                      <button onClick={() => void setTenantEnabled(tenant)}>{tenant.enabled ? "Disable" : "Enable"}</button>
                      <button onClick={() => void rotateKey(tenant)}>Rotate key</button>
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>

        <div className="grid-two">
          <section className="card">
            <div className="section-title"><div><div className="eyebrow">RELEASE PUBLISHING</div><h2>Publish an immutable bundle</h2></div></div>
            <p className="muted">Build with <code>npm run build --workspace @progetto/reference-plugin</code>, then publish the generated <code>bundle.js</code>.</p>
            <form className="stack-form" onSubmit={(event) => void uploadRelease(event)}>
              <select name="slug" required defaultValue=""><option value="" disabled>Select plugin</option>
                {plugins.map((plugin) => <option key={plugin.slug} value={plugin.slug}>{plugin.name} ({plugin.slug})</option>)}
              </select>
              <div className="inline-form">
                <input name="version" placeholder="Version, e.g. 1.0.0" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}" />
                <input name="artifact" type="file" accept=".js,application/javascript" required />
              </div>
              <button className="primary" type="submit">Publish and sign</button>
            </form>
          </section>

          <section className="card">
            <div className="section-title"><div><div className="eyebrow">CUSTOMER CONFIGURATION</div><h2>Enable a plugin</h2></div></div>
            <p className="muted">Configure a URL for this customer. API credentials remain on its backend.</p>
            <form className="stack-form" onSubmit={(event) => void assignPlugin(event)}>
              <select name="tenantId" required value={tenantForAssignment} onChange={(event) => setTenantForAssignment(event.target.value)}>
                <option value="" disabled>Select customer</option>
                {assignedTenantOptions.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
              </select>
              <select name="slug" required value={pluginForAssignment} onChange={(event) => setPluginForAssignment(event.target.value)}>
                <option value="" disabled>Select plugin</option>
                {pluginOptions.map((plugin) => <option key={plugin.slug} value={plugin.slug}>{plugin.name}</option>)}
              </select>
              <select name="version" required defaultValue="">
                <option value="" disabled>Select release</option>
                {plugins.find((plugin) => plugin.slug === pluginForAssignment)?.releases.map((release) =>
                  <option key={release.version} value={release.version}>{release.version}</option>)}
              </select>
              <input name="apiBaseUrl" placeholder="https://customer-api.example.test" type="url" />
              <label className="check"><input name="enabled" type="checkbox" defaultChecked /> Enable for this customer</label>
              <button className="primary" type="submit">Save desired state</button>
            </form>
          </section>
        </div>

        <section className="card">
          <div className="section-title"><div><div className="eyebrow">STAGED ROLLOUT / ROLLBACK</div><h2>Assign a release cohort</h2></div></div>
          <p className="muted">Choose instances to update. Assign an earlier release to roll back.</p>
          <form className="stack-form" onSubmit={(event) => void rollout(event)}>
            <div className="rollout-controls">
              <select name="slug" required value={rolloutSlug} onChange={(event) => setRolloutSlug(event.target.value)}>
                <option value="" disabled>Select plugin</option>
                {plugins.filter((plugin) => plugin.releases.length > 0).map((plugin) =>
                  <option key={plugin.slug} value={plugin.slug}>{plugin.name}</option>)}
              </select>
              <select name="version" required defaultValue="">
                <option value="" disabled>Select release</option>
                {plugins.find((plugin) => plugin.slug === rolloutSlug)?.releases.map((release) =>
                  <option key={release.version} value={release.version}>{release.version}</option>)}
              </select>
            </div>
            <div className="cohort">
              {assignedTenantOptions.map((tenant) => (
                <label key={tenant.id} className="check"><input name="tenantIds" type="checkbox" value={tenant.id} />{tenant.name}</label>
              ))}
              {assignedTenantOptions.length === 0 && <span className="muted">Provision an enabled instance first.</span>}
            </div>
            <button className="primary" type="submit">Update selected instances</button>
          </form>
        </section>

        <section className="card">
          <div className="section-title"><div><div className="eyebrow">AUDIT TRAIL</div><h2>Recent operator actions</h2></div></div>
          {audit.length === 0 ? <p className="muted">No operator actions recorded.</p> : (
            <div className="audit-list">{audit.map((entry) => (
              <div className="audit-item" key={entry.id}>
                <span className="audit-action">{entry.action}</span>
                <code>{entry.subject}</code>
                <span className="muted">{entry.actor}</span>
                <time>{new Date(entry.created_at).toLocaleString()}</time>
              </div>
            ))}</div>
          )}
        </section>
      </main>
    </div>
  );
}

function errorMessage(reason: unknown): string {
  if (!(reason instanceof Error)) return "The operation could not be completed.";
  if (reason.message === "session_expired") return "Your session expired. Sign in again.";
  return reason.message.replaceAll("_", " ");
}
