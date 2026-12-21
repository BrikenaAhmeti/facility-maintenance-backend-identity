# Identity API

Run `npm ci` and `npm run docs:openapi` from the Identity repository to regenerate [the OpenAPI document](openapi.json). The command compiles the NestJS controllers and DTOs locally. It uses temporary signing keys in memory and needs no running services or `.env` file. No documentation endpoint is registered by the server.

## Web and mobile sessions

Set `CORS_ORIGIN` to the browser origins you serve, separated by commas. Include the scheme and any non-default port. Web sign-in, refresh, and logout require an allowlisted `Origin` header. Send credentials with web requests so the browser can store and send the HTTPS-only refresh cookie. The cookie is `HttpOnly`, scoped to `/api/v1/auth`, and uses `SameSite=None` for separately hosted web applications.

Native clients sign in with `client: mobile` and send their current refresh token in the body on refresh or logout. Both clients use the returned 15-minute bearer access token for protected operations. Identity checks current account status, role, organization, and any dated grant before serving those operations.

## Request limits and audit

`API_RATE_LIMIT_PER_MINUTE` defaults to 120 requests per IP across the API. Login also has a five-request-per-minute IP limit and a five-failure limit per email over 15 minutes. Rate-limit responses include `Retry-After`. Configure `TRUST_PROXY` with the actual proxy addresses or networks if Identity sits behind a proxy.

Identity sends `AuditRecorded` v1 through the existing outbox. Audit data includes actor and resource IDs, tenant, action, outcome, changed field names, and the correlation ID. Authentication secrets, payment references and amounts, and free-text reasons are excluded from the audit data.
