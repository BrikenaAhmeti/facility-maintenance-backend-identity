# Identity

Identity stores organizations, membership, subscriptions and invoices in PostgreSQL.
Redis supports login limits. Browsers refresh sessions using an HTTP-only cookie.

---

# Verified onboarding

The buyer accepts a server-priced quote, verifies their email and continues to a scoped
checkout. The test provider settles an invoice before provisioning access and sending
an invitation.

---

# Access follows membership

Versioned events give the other services current account and plan state. The demo shows the
seeded client administrator profile and a rejected unauthenticated read.

Use the [demo commands](demo.md) and [API contract](openapi.json). The account security changes
are recorded in commit `7e136c3` by `BrikenaAhmeti`.
