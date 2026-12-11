# Read-only SQLite REST API

A Go service that exposes fixed, read-only REST endpoints for one customer's SQLite database. This initial version uses an illustrative `customers`, `orders`, and `invoices` schema; replace `schema.sql` and the matching API/store code when the production data model is available. The API does not accept SQL or arbitrary table names.

This component is the per-customer data API; the repository-level README describes its relationship to the planned customer application and central plugin management platform. Run the commands below from `services/customer-api`.

## API

Every route requires `Authorization: Bearer <api-key>`. There is no customer login, user account, or role model in this service.

| Method and route | Query parameters | Description |
| --- | --- | --- |
| `GET /v1/customers` | `limit`, `offset`, `name` | List customers; `name` is a literal substring search |
| `GET /v1/customers/{id}` | — | Read one customer |
| `GET /v1/orders` | `limit`, `offset`, `customer_id`, `status` | List and filter orders |
| `GET /v1/orders/{id}` | — | Read one order |
| `GET /v1/invoices` | `limit`, `offset`, `order_id`, `status` | List and filter invoices |
| `GET /v1/invoices/{id}` | — | Read one invoice |

`limit` defaults to 50 and must be 1–100. `offset` defaults to 0 and must be at most 1,000,000. List responses have the shape `{"data":[...],"pagination":{"limit":50,"offset":0}}`. Errors use a JSON `error` object. All non-GET methods return `405`; unsupported or repeated query parameters return `400`.

The service opens the configured SQLite file with read-only mode and enables `query_only`. The API key configuration is loaded at startup; changing it requires restarting the service.

The service speaks plain HTTP. Keep it on a trusted private network or terminate TLS in a trusted proxy; never send API keys over an untrusted network.

## Local development

Requirements: Go 1.23+ and SQLite CLI (only needed to create the illustrative database).

```sh
sqlite3 customer.sqlite < schema.sql
go run ./cmd/keygen
```

`keygen` prints a secret once and a JSON record to add to `api-keys.json`. Store the secret securely and send it only to the backend client. Keep the key file private and out of version control; the repository-level `.gitignore` excludes it. A minimal file has this shape:

```json
{
  "keys": [
    {
      "id": "key-example",
      "sha256": "replace-with-the-64-character-hex-digest-from-keygen",
      "expires_at": "2030-01-01T00:00:00Z"
    }
  ]
}
```

The example record above is not a usable credential. Use the actual record produced by `keygen`.

Start the service:

```sh
DB_PATH=./customer.sqlite API_KEYS_PATH=./api-keys.json go run ./cmd/api
```

Example request:

```sh
curl -H "Authorization: Bearer $API_KEY" \
  'http://127.0.0.1:8080/v1/orders?customer_id=1&limit=20'
```

Run tests with `go test ./...`.

## API key lifecycle

Keys are generated from 256 bits of cryptographic randomness and expire after 90 days. The file stores only each key's SHA-256 digest, ID, and expiration. API keys are high-entropy machine credentials, so a password hashing function such as Argon2 is unnecessary.

To rotate without downtime, generate a replacement, add its record while retaining the existing unexpired record, deploy the replacement to backend callers, and remove the old record after a 7-day overlap. Restart the API to load the updated file. Revoke a suspected exposed key immediately by removing its record and restarting the service. Never put keys in URLs, logs, images, or source control.

## Docker and Podman

The multi-stage Dockerfile builds a static, non-root image. The database and key file are mounted read-only and are not copied into the image. Ensure UID/GID `65532:65532` in the container can read both host files without making the key file broadly readable.

With Docker Compose:

```sh
sqlite3 customer.sqlite < schema.sql
go run ./cmd/keygen
docker compose up --build
```

With Podman Compose:

```sh
podman compose up --build
```

The Podman command requires a compatible Compose provider. The Dockerfile can also be built directly with `podman build` or `docker build`; Compose is only a convenience wrapper. The published port binds to host loopback (`127.0.0.1:8080`); adjust deployment networking deliberately if backend clients connect from another container or host.
