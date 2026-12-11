# Central plugin-management platform

The plugin-management platform is a single central TypeScript/Express service with a React operator UI. It is separate from all per-customer runtime code. It manages customer instances, first-party plugin releases, per-customer settings, staged rollout/rollback, and an operator audit history.

## Local development

From the repository root:

```sh
npm ci
mkdir -p platform/plugin-management/{data,secrets}
```

The platform requires a local administrator on first startup. Create an initial password of at least 16 characters in `platform/plugin-management/secrets/admin-password`. The chosen authentication model is intentionally password-only (no MFA, per explicit project decision); keep the control plane private and behind HTTPS, and use a unique high-entropy administrator password. Admin login is rate-limited, sessions are opaque/hashed and HttpOnly/SameSite=Strict, and mutating browser requests require the configured `PLATFORM_APP_ORIGIN`.

Generate the Ed25519 signing key pair once:

```sh
npm run build:server --workspace @progetto/plugin-management
npm run keygen --workspace @progetto/plugin-management -- --out-dir secrets
```

The command creates `signing-key.pem` with mode 0600 and `signing-public.key`. Protect and back up the private key separately; never commit it or put it in an image. Set the public file's base64 contents as `PLATFORM_PUBLIC_KEY` on each customer application.

Start the API and UI:

```sh
cd platform/plugin-management
PLATFORM_ADMIN_USERNAME=operator \
PLATFORM_ADMIN_PASSWORD_FILE=secrets/admin-password \
PLATFORM_SIGNING_PRIVATE_KEY_PATH=secrets/signing-key.pem \
PLATFORM_APP_ORIGIN=http://127.0.0.1:8082 \
DATA_DIR=./data \
npm run start
```

Visit `http://127.0.0.1:8082`. The bootstrap credentials are only used when the platform database has no admin. Reset an existing admin password by mounting a protected file:

```sh
NEW_PASSWORD_FILE=secrets/new-password \
DATA_DIR=./data \
npm run reset-password
```

Password reset revokes existing sessions.

## Operator workflow

1. Provision a customer instance. The one-time polling key is shown once; install it only on that customer's application. The central platform stores its SHA-256 digest. Use **Rotate key** to revoke and replace it.
2. Register a first-party plugin with a stable lowercase slug.
3. Build the reference bundle or your first-party plugin as one JavaScript IIFE:

   ```sh
   npm run build --workspace @progetto/reference-plugin
   ```

4. Publish the resulting `packages/reference-plugin/dist/bundle.js` for a new immutable version.
5. Assign the plugin to a customer, configure its API base URL, and enable it. The URL must be an HTTP(S) origin with no credentials, query, fragment, or path. The customer's API key remains on its own backend.
6. To stage a rollout, select a plugin version and only the intended customer instances. Select an earlier version for rollback. Instances poll desired state over outbound HTTPS; no inbound platform connection to customer hosts is used.

Each manifest signs the exact JSON payload with Ed25519. The manifest includes the artifact digest, customer-specific enabled plugin set, version, API URL configuration, and artifact route. Artifacts are immutable and served only to their assigned customer instance after validating its unique polling key. The customer verifies the manifest signature and bundle digest before activation. Signing-key rotation requires distributing the replacement public key to customer instances before changing the platform signer.

## Container

The image is built from the repository workspace using Node 24, then runs as the non-root `node` user. SQLite state and immutable artifact files persist under `/data`; the Ed25519 private key and bootstrap password are mounted read-only under `/run/secrets`.

```sh
mkdir -p platform/plugin-management/{data,secrets}
chmod 700 platform/plugin-management/secrets
# Place admin-password and generated signing-key.pem in secrets/.
# Make bind-mounted files readable/writable by the container's node user (UID 1000).
chown -R 1000:1000 platform/plugin-management/data platform/plugin-management/secrets
chmod 600 platform/plugin-management/secrets/*
docker compose -f platform/plugin-management/compose.yaml up --build
# Or use Podman:
podman compose -f platform/plugin-management/compose.yaml up --build
```

For rootless Podman, use `podman unshare chown -R 1000:1000 platform/plugin-management/data platform/plugin-management/secrets` instead of host `chown` so the mapped container user can access those mounts. Ensure the parent directories are traversable by the container. The Compose file binds to loopback by default and uses portable read-only bind mounts rather than platform-specific secret features. Set `PLATFORM_APP_ORIGIN` to the public HTTPS origin and `COOKIE_SECURE=true` when deployed behind a trusted TLS proxy; keep the admin UI inaccessible from public networks unless protected by the deployment's network controls.

The platform persists audit records for operator actions, including provisioning, key rotation, plugin/release creation, per-customer configuration, rollout, and disablement. It does not store customer business data.
