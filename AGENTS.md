# Project instructions

## Scope and design

- This repository has three component boundaries: a per-customer data API, a per-customer application (core/login and plugin host), and a central plugin management platform. See the root README for current implementation status.
- Keep each runnable component in its own directory with its own build and deployment configuration. Do not mix the central platform with per-customer runtime code.
- The customer data API is a backend-to-backend, read-only REST API over one customer's SQLite database.
- Keep API access resource-oriented and fixed to documented resources. Never accept or execute SQL supplied by a caller.
- Every customer data API endpoint must require a valid API key. That API has no customer login, users, or roles.
- Keep the business database read-only at both the SQLite connection and query levels.
- Ask before changing the approved Go, SQLite, authentication, or container architecture, or adding dependencies.
- Keep the existing customer data API in Go. The approved customer application and central plugin platform use TypeScript, Express, React/Vite, `better-sqlite3`, and `argon2`.
- Customer application/platform state databases are separate from customer business data and use SQLite. The customer app has one local customer account; central admin authentication is local password-only (no MFA, explicitly approved).
- Plugins are first-party and must run in a sandboxed iframe with a restrictive CSP. Keep customer API keys server-side; plugin data calls go through authenticated, resource-limited core BFF endpoints.
- Customer instances poll the central platform over outbound HTTPS. Verify Ed25519-signed manifests and SHA-256 plugin artifact digests before activating desired state. Never execute arbitrary update commands.

## Development

- Use the Go standard library for HTTP, key generation, hashing, and constant-time comparisons. Use the approved pure-Go SQLite driver.
- Keep database values parameterized. Validate filters, IDs, pagination, and API-key configuration at the boundary.
- Never log API keys or commit secrets, customer databases, or generated key files.
- Add focused tests for behavior and security boundaries introduced by changes.
- For Go components, run `gofmt -w` on changed Go files and run `go test ./...` from the component's module directory before considering Go changes complete.
- For TypeScript workspaces, run the relevant workspace `npm test`, `npm run typecheck`, and `npm run build` scripts; keep the root lockfile in sync with approved dependency changes.

## Containers

- Keep the Dockerfile compatible with Docker and Podman and build the server as a static binary.
- Mount the business database and API-key configuration read-only. Do not copy customer data or secrets into the image.
- Keep Compose configuration portable; do not rely on Docker-only secret features.
- Keep Docker/Podman builds component-scoped. Do not copy data, `.env` files, API keys, passwords, signing keys, or plugin artifacts into images.
