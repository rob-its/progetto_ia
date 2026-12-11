# Project instructions

## Scope and design

- This project is a backend-to-backend, read-only REST API over one customer's SQLite database.
- Keep API access resource-oriented and fixed to the documented resources. Never accept or execute SQL supplied by a caller.
- Every API endpoint must require a valid API key. The API has no customer login, users, or roles.
- Keep the business database read-only at both the SQLite connection and query levels.
- Ask before changing the approved Go, SQLite, authentication, or container architecture, or adding dependencies.

## Development

- Use the Go standard library for HTTP, key generation, hashing, and constant-time comparisons. Use the approved pure-Go SQLite driver.
- Keep database values parameterized. Validate filters, IDs, pagination, and API-key configuration at the boundary.
- Never log API keys or commit secrets, customer databases, or generated key files.
- Add focused tests for behavior and security boundaries introduced by changes.
- Run `gofmt -w` on changed Go files and `go test ./...` before considering Go changes complete.

## Containers

- Keep the Dockerfile compatible with Docker and Podman and build the server as a static binary.
- Mount the business database and API-key configuration read-only. Do not copy customer data or secrets into the image.
- Keep Compose configuration portable; do not rely on Docker-only secret features.
