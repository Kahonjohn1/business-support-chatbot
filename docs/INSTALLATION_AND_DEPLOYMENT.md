# Installation and Deployment

## Overview

This application is a Next.js App Router project backed by Supabase, Groq, and
optional email-provider OAuth integrations. It can run locally or on Vercel.

Production readiness depends on:

- A configured Supabase project and applied database migrations.
- A valid Groq account and model access.
- A server-only rate-limit HMAC secret.
- A cron secret.
- Correct deployment environment variables.
- At least one Admin to bootstrap employee access.

## Prerequisites

| Requirement | Version/Notes |
| --- | --- |
| Node.js | 20 or later recommended |
| npm | Included with Node.js |
| Git | Required for repository and integration test setup |
| Supabase project | Production and local development |
| Groq API key | Required for both assistants |
| PostgreSQL | 17, local disposable database, only for integration tests |
| Vercel | Optional deployment target |

The repository does not pin a Node.js version in `package.json`, so confirm the
deployment platform version before relying on a specific runtime.

## Local installation

```bash
git clone <repository-url>
cd business-support-chatbot
npm install
cp .env.example .env.local
```

Fill in `.env.local` with local development credentials. Never commit `.env.local`.

Start the development server:

```bash
npm run dev
```

Open `http://localhost:3000`.

## Environment variables

### Required variables

| Variable | Scope | Purpose |
| --- | --- | --- |
| `GROQ_API_KEY` | Server | Groq API access |
| `PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET` | Server | HMAC secret for rate-limit client keys; use at least 32 random bytes |
| `NEXT_PUBLIC_SUPABASE_URL` | Public | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Public | Supabase publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | Server | Admin invitation operations |
| `CRON_SECRET` | Server | Protects scheduled routes; at least 16 characters |

### Optional or provider-specific variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Primary chat/tool model |
| `GROQ_FALLBACK_MODEL` | Unset | One retry with a recoverable provider error |
| `GROQ_MAX_OUTPUT_TOKENS` | `1024` | Output cap; maximum 8192 |
| `RATE_LIMIT_MAX` | `30` | Requests per rate-limit window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window |
| `TRUST_PROXY` | `false` outside Vercel | Trust proxy client-IP handling |
| `TRUST_PROXY_HOPS` | `1` | Exact trusted proxy hops |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Unset | Legacy Supabase key fallback |
| `GMAIL_CLIENT_ID` | Unset | Gmail OAuth client |
| `GMAIL_CLIENT_SECRET` | Unset | Gmail OAuth secret |
| `GMAIL_SCOPES` | Provider default | Gmail OAuth scopes |
| `OUTLOOK_CLIENT_ID` | Unset | Outlook OAuth client |
| `OUTLOOK_CLIENT_SECRET` | Unset | Outlook OAuth secret |
| `OUTLOOK_TENANT_ID` | `common` | Outlook tenant |
| `OUTLOOK_SCOPES` | Provider default | Outlook scopes |
| `ZOHO_CLIENT_ID` | Unset | Zoho OAuth client |
| `ZOHO_CLIENT_SECRET` | Unset | Zoho OAuth secret |
| `ZOHO_REGION` | `com` | Zoho data-centre region |
| `ZOHO_SCOPES` | Provider default | Zoho scopes |
| `EMAIL_OAUTH_REDIRECT_URI` | Unset | Exact OAuth callback URL |
| `EMAIL_TOKEN_ENCRYPTION_KEY` | Unset | Base64-encoded 32-byte AES key for refresh tokens |
| `INTEGRATION_DATABASE_URL` | Unset | Local disposable PostgreSQL 17 test database |

Notes:

- `PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET` is required for the shared limiter; public
  chat fails closed in production without a trusted client identity.
- `CRON_SECRET` is server-only. Vercel sends it as
  `Authorization: Bearer <CRON_SECRET>`.
- Email integrations are unavailable until their provider variables, redirect URI,
  and encryption key are configured.
- Generate the encryption key without storing it in source control. One safe
  example is `openssl rand -base64 32`.

## Supabase setup

### 1. Create or select a project

Use a dedicated Supabase project for each environment. Do not point development at
production.

### 2. Configure authentication

Enable email/password authentication and confirm the site URL and redirect URLs
for each environment.

Add redirect URLs for:

- `https://<host>/auth/callback`
- `https://<host>/auth/confirm`
- `https://<host>/auth/confirm/session`
- Each email provider callback if applicable

### 3. Apply database migrations

The schema is defined by timestamped SQL files under `supabase/migrations/`.
The base tables `companies`, `company_memberships`, `projects`, `tasks`,
`profiles`, `conversations`, and `messages` are baseline tables and are not
created by these migrations; the project assumes they already exist.

Apply the migrations in filename order with the Supabase CLI or the project's
normal migration process:

```bash
supabase link --project-ref <project-ref>
supabase db push
```

Review the migration list before pushing. Do not edit applied migration files.
One migration in the working tree may be untracked in Git; ensure all intended
migrations are committed and deployed.

The Marque company record must use:

```text
3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80
```

This UUID is hard-coded in the application.

### 4. Create the first Admin

There is no public employee signup path. Bootstrap the first Admin through trusted
administrative steps:

1. Create or seed the Marque `companies` row if absent.
2. Create or invite the Admin Supabase Auth user.
3. Create an active `company_memberships` row with role `admin`.
4. Ensure the `employee_profiles` row has role `admin` if the profile exists.
5. Sign in and open `/admin/employees`.
6. Invite additional employees through the UI.

Use the Supabase dashboard or an existing trusted operator process. Do not place
service-role credentials in browser code.

### 5. Seed optional data

Seed projects, tasks, memberships, and knowledge documents as needed. The
knowledge base is loaded from `knowledge-base/` at request time and traced into the
deployment.

## Groq setup

1. Create a Groq API key at `https://console.groq.com/keys`.
2. Set `GROQ_API_KEY`.
3. Choose a model available to your account.
4. For the employee assistant, use a tool-capable model from the allowlist.
5. Optionally set a fallback model from a different model family.

Validate configuration by opening:

- `/support` and submitting a public question.
- `/assistant` as an authenticated employee and asking for a task list.

## Email-provider setup

### Redirect URI

Create one callback URL per environment:

```text
https://<host>/api/email/oauth/callback
```

Set the same exact value in `EMAIL_OAUTH_REDIRECT_URI` and in each provider's
console. A mismatch causes OAuth failure.

### Token encryption

Generate a 32-byte key and base64 encode it:

```bash
openssl rand -base64 32
```

Set it as `EMAIL_TOKEN_ENCRYPTION_KEY`. The application uses it to encrypt refresh
tokens. Rotating the key affects newly stored tokens unless a migration or
re-encryption plan is applied.

### Gmail

1. Create an OAuth client in Google Cloud.
2. Enable the Gmail API.
3. Add the callback URL as an authorised redirect URI.
4. Set `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET`.
5. Optionally set `GMAIL_SCOPES`.

### Outlook

1. Register an application in Microsoft Entra ID.
2. Add the callback URL.
3. Grant the required Microsoft Graph mail permissions.
4. Set `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET`, and optionally
   `OUTLOOK_TENANT_ID` and `OUTLOOK_SCOPES`.

### Zoho

1. Register a client in the Zoho API console.
2. Add the callback URL.
3. Set `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, and optionally `ZOHO_REGION` and
   `ZOHO_SCOPES`.

### Verify email integration

1. Sign in as an employee with `emails:send`.
2. Open `/integrations`.
3. Connect a provider.
4. Confirm the account appears and can be selected.
5. Ask the assistant to prepare an email draft.
6. Confirm that an approval request is created and that no email is sent before
   approval.
7. Have an independent reviewer approve the send.
8. Confirm the mailbox shows the sent message.

## Vercel deployment

### 1. Import the repository

Create a Vercel project and connect the Git repository.

### 2. Configure environment variables

Add all required production variables in Project Settings. Configure separate values
for Preview and Production. Never reuse development secrets in production.

### 3. Deploy

Use the default Next.js build:

```bash
npm run build
```

Vercel runs the project's build command automatically.

### 4. Configure crons

`vercel.json` defines:

| Path | Schedule |
| --- | --- |
| `/api/cron/approval-expiry` | `0 0 * * *` |
| `/api/cron/public-chat-rate-limit-cleanup` | `30 0 * * *` |

Set `CRON_SECRET` in Vercel. Vercel invokes the routes with the bearer token.

### 5. Verify deployment

- Open `/login`.
- Sign in as an Admin.
- Open `/dashboard`.
- Invite a test employee.
- Activate the invitation.
- Verify assistant and project/task pages.
- Verify public `/support`.
- Trigger a cron route manually with the bearer token and confirm a JSON response.
- Confirm provider callbacks use the production callback URL.

## Non-Vercel deployment

The application uses `proxy.ts` for session refresh and route protection. Deploy
behind a proxy you control.

Important settings:

- Set `TRUST_PROXY=true` only when your proxy appends the client address safely.
- Set `TRUST_PROXY_HOPS` to the exact number of trusted hops from the right.
- Do not trust arbitrary forwarding headers from clients.
- Ensure serverless or container instances share the database-backed rate limiter.
- Schedule the two cron paths externally and send the bearer token.
- Ensure the runtime supports the application body limits and Node dependencies.

## Local PostgreSQL integration tests

These tests use a disposable local PostgreSQL 17 database and are not a
production-facing deployment step.

The setup script:

- Refuses non-local hosts, unexpected ports, non-`postgres` users, or a database
  name other than `marque_integration`.
- Requires a fresh, empty `public` schema.
- Reads historical baseline migrations from
  `backup/master-old-development-pre-restart-20261127`.
- Applies historical and current migrations in filename order.
- Verifies `assistant_project_creation_drafts` exists.

Before running, make sure the historical ref is available:

```bash
git fetch origin backup/master-old-development-pre-restart-20261127
```

Create a local database:

```bash
createdb -U postgres marque_integration
```

Set:

```text
INTEGRATION_DATABASE_URL=postgres://postgres:<password>@localhost:5432/marque_integration
```

Run:

```bash
npm run postgres:integration
```

Do not use a shared, staging, or production database. If tests cannot run, report
that they were not executed; do not claim a passing PostgreSQL integration result.

## Verification commands

```bash
npm run lint
npx tsc --noEmit
npm test
npm run build
npm run eval:retrieval
```

`npm run eval:retrieval` exercises the approved knowledge corpus and does not call
Groq.

Use `npm run postgres:integration` only against the disposable local database. To
run only the test phase against an already prepared database, use
`npm run test:integration:postgres`.

## Operational checks

### Public chat

- `/support` loads and sends a message.
- Rate limiting works.
- Company questions return grounded sources.
- Unsupported company questions do not invent details.
- Missing Groq configuration is visible in server logs, not leaked to users.

### Employee authentication

- Login and invite activation work.
- Protected routes redirect unauthenticated users.
- Invite users are rejected from normal employee sessions.
- Role ceilings are enforced.

### Approvals

- AI task creation requires a different reviewer.
- Expired approvals cannot be decided.
- Cron expires due approvals.
- Notifications are delivered.

### Email

- OAuth connection and disconnect work.
- Disconnect revokes provider access when supported.
- Approval-gated send works only after review.
- Token encryption key is stable across instances.

### Assistant

- Conversations persist.
- Drafts show exact prepared content.
- Submission validates snapshot version and hash.
- Task creation is reported only after approval execution.

## Troubleshooting

| Symptom | Likely cause | Resolution |
| --- | --- | --- |
| `503` rate limiter unavailable | Missing HMAC secret, RPC, or trusted IP | Set `PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET`, verify Vercel/proxy configuration and migration |
| Public chat `500` not configured | Missing `GROQ_API_KEY` or invalid model | Set the key and verify model access |
| Assistant tools unsupported | Model not on allowlist | Set `GROQ_MODEL` to a tool-capable model |
| Invitation email failure | Missing service role or Supabase email config | Verify `SUPABASE_SERVICE_ROLE_KEY` and Supabase SMTP |
| OAuth callback mismatch | Redirect URI differs | Match provider console, `EMAIL_OAUTH_REDIRECT_URI`, and deployment origin |
| Email tokens cannot decrypt | Changed or missing encryption key | Restore the original `EMAIL_TOKEN_ENCRYPTION_KEY` |
| Cron `401` | Wrong or missing bearer token | Set `CRON_SECRET` in the platform and deploy |
| Migrations fail on baseline | Baseline tables missing | Restore the baseline schema before applying project migrations |
| Integration setup fails | Dirty database or missing historical ref | Recreate `marque_integration` and fetch the historical branch |
| Build fails on knowledge files | Knowledge files missing from deployment trace | Keep `knowledge-base/*.md` in the repository |

## Security checklist

- Secrets exist only in server environment variables.
- `.env.local`, provider credentials, and tokens are never committed.
- The service-role key is never exposed to the browser.
- `CRON_SECRET` is long, random, and server-only.
- Rate-limit HMAC secrets are identical across instances and not exposed.
- Email refresh tokens are encrypted at rest.
- Supabase redirect URLs are allowlisted per environment.
- Production uses HTTPS.
- Cron endpoints are not publicly callable without authorization.
- A trusted proxy is configured before enabling proxy header trust.
- Database backups and point-in-time recovery are enabled.

## Related documentation

- [Project Overview](PROJECT_OVERVIEW.md)
- [System Architecture](SYSTEM_ARCHITECTURE.md)
- [Database Documentation](DATABASE_DOCUMENTATION.md)
- [Security and Permissions](SECURITY_AND_PERMISSIONS.md)
- [API Documentation](API_DOCUMENTATION.md)
