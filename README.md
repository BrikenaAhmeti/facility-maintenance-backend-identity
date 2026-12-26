# Facility Maintenance Identity

Identity owns accounts, client organizations, roles, paid sites, plans and invoices. It
verifies a buyer's email, settles the test checkout and issues an activation invitation.
Property and Maintenance receive access and plan snapshots over RabbitMQ.

## Local development

Use Node 26.13.1 and run `npm ci`. Copy `.env.example` to `.env` and supply local
PostgreSQL, Redis and RabbitMQ connections, matching JWT keys and a seed password. Keep
these values private. Use the parent stack for Mailpit and the other APIs.

```sh
npm run migrate
npm run seed
npm run start
```

The build produced by `npm run seed` is used by `npm run start`. Health is at
`http://localhost:3001/health`. Run `npm run events:replay` after the other services'
consumers are ready to restore their copies of user and organization state.

## Checks

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run docs:openapi
```

Set `E2E_USE_SERVICES=true` and use disposable PostgreSQL, Redis and RabbitMQ instances for
`npm run test:e2e`. See [authentication and API documentation](docs/README.md),
the [demo](docs/demo.md) and [presentation notes](docs/presentation.md). System setup is
in the [parent repository](https://github.com/BrikenaAhmeti/facility-maintenance-backend).
