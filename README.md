# United Storage (US)

United Storage is part of [DataLens](https://datalens.tech) that provides universal API for storing, updating and retrieving various configuration objects.

## Getting started

```sh
pnpm install
pnpm run dev
```

[More details](https://github.com/datalens-tech/datalens)

## Optional project isolation

Leave `MULTITENANCY_ENABLED` unset for the existing single-project installation. US keeps the
`common` tenant and its existing authentication, sharing and private API behavior. The isolation
bootstrap does not run. Use a separate database for the first multi-project installation.

For the project gateway, configure US before running the standard preflight.

- Set `MULTITENANCY_ENABLED=true`, `AUTH_ENABLED=true` and `MULTITENANCY_PROJECTS=hr,sales`.
  Specify all allowed tenant slugs. The reserved tenant `common` is never a project.
- Set `AUTH_TOKEN_PUBLIC_KEY` to the gateway's dedicated PS256 verification key in PEM format.
  Only the gateway should hold the signing key. Keep US on a private service network.
- Run the normal `db:migrate` step as the schema owner. After regular migrations it registers
  missing tenants, installs PostgreSQL row security and verifies `SET ROLE datalens_us_request`.
  A cluster administrator can pre-create this role with `NOLOGIN NOINHERIT NOBYPASSRLS` and
  grant the US login permission to switch to it. Otherwise the bootstrap account needs the
  ability to create and switch to that role. Never assign table ownership to the request role.
  Run preflight before accepting traffic. A matching request role and policies are required.
- To add a project, register it in the gateway and in the US allowlist and repeat preflight.
  Removing a slug denies future requests after restart and preserves the tenant's metadata.
  Back up the entire database before enabling project mode. To roll back, restore the previous
  application and its single-project database together. Disabling the flag on a database
  containing multiple projects would restore unrestricted internal routes.

The gateway signs a short-lived bearer token per request. It must include `userId`, `sessionId`,
`exp`, a single effective role in `roles` and `project`. A direct session uses
`{"id":"hr","mode":"direct"}`. Even a `datalens.admin` token selects one project at a time.
Only an administrator can change connection definitions. The gateway is responsible for
checking membership and revocation before issuing another credential.

For a private dashboard, use `datalens.viewer` with `project.mode=embed`, `project.id`,
`project.workbookId` and `project.entryIds` containing the dashboard and all approved
dependencies. Use external DataLens IDs. US permits the selected workbook, published entries
and their metadata, and the project's color palettes. Search, drafts, modifications, public
sharing, anonymous embeds and master-token routes are blocked. The application and data
services still need their own checks for allowed queries, exports, credentials and row access.

Run `pnpm test:int project-isolation` with Docker available to exercise signed requests,
PostgreSQL policies, transaction failures and isolation between two projects.
