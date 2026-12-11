# Project overview

This repository is organized around three independently deployable components:

| Component | Responsibility | Current status |
| --- | --- | --- |
| Customer data API | Per-customer, read-only REST API over that customer's SQLite database | Implemented in [`services/customer-api`](services/customer-api/) |
| Customer application | Per-customer core for customer login, authenticated shell, plugin host, BFF, and outbound updater | MVP implemented in [`services/customer-app`](services/customer-app/) |
| Plugin management platform | Central platform for admin login, customer/plugin management, signed releases, staged rollout, and audit history | MVP implemented in [`platform/plugin-management`](platform/plugin-management/) |

The customer application calls the customer data API from its backend. Plugin UIs run in sandboxed iframes and use the core's authenticated BFF/SDK; API keys are never sent to the browser. The central platform manages immutable first-party plugin bundles and per-customer configuration. Customer instances pull signed desired-state manifests over outbound HTTPS and verify artifact digests before activation.

**Known prerequisite:** `services/customer-api/schema.sql` is illustrative (`customers`, `orders`, `invoices`). Obtain the real customer schema before implementing production-specific plugin data behavior.

The central platform currently uses password-only admin authentication with no MFA, per explicit project decision. Restrict its network exposure and use TLS and a high-entropy password.

## Development and verification

Install approved JavaScript workspace dependencies from the repository root:

```sh
npm ci
npm test
npm run typecheck
npm run build
```

The customer API is a separate Go module:

```sh
cd services/customer-api
go test ./...
```

Each component has its own detailed setup, container, and operations guide:

- [`services/customer-api/README.md`](services/customer-api/README.md)
- [`services/customer-app/README.md`](services/customer-app/README.md)
- [`platform/plugin-management/README.md`](platform/plugin-management/README.md)

The customer app and central platform each include Docker/Podman Compose examples. Run their commands from their respective component directory or pass the corresponding `-f` path to Compose.
