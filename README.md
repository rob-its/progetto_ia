# Project overview

This repository is organized around three independently deployable components:

| Component | Responsibility | Current status |
| --- | --- | --- |
| Customer data API | Per-customer, read-only REST API over that customer's SQLite database | Implemented in [`services/customer-api`](services/customer-api/) |
| Customer application | Per-customer core for customer login and hosting the enabled web plugins | Not implemented yet |
| Plugin management platform | Central platform for managing/configuring plugins and distributing updates to customer instances | Not implemented yet |

The customer application calls the customer data API from its backend. Plugin code is hosted by the customer application; the central platform manages plugin releases and per-customer configuration. The API remains a separate backend component with API-key authentication; it does not handle customer login or plugin management.

Only the customer API exists today. Future components should be added as their own directories when implementation begins; this repository intentionally has no empty placeholder directories.

## Customer data API

See [`services/customer-api/README.md`](services/customer-api/README.md) for its API contract, illustrative schema, API-key operations, and Docker/Podman instructions.

Run its tests from the component directory:

```sh
cd services/customer-api
go test ./...
```

The API schema is illustrative (`customers`, `orders`, and `invoices`) until the production database schema is available.
