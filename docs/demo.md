# Identity demo

Use the disposable parent stack and its seeded client admin. Sign in, then call
`GET /api/v1/users/me`. Show the user's role and organization. Sign out and repeat the
profile request without a session to show `401`. For browser auth, point out the refresh
cookie flags in developer tools with the cookie value hidden.

For a checkout rehearsal, set Identity's `NODE_ENV` to `development` or `test` in the
disposable stack. Submit an application with a fresh buyer email and site address. Use the
six-digit message in local Mailpit and the server's test checkout. Read the checkout status
before following the activation link. Keep the verification code, invitation and password
outside any recording.

The parent Compose smoke checked registration email delivery. Use the Identity suites for
checkout and account security cases. See the [contract](openapi.json) and
[presentation notes](presentation.md).
