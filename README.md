# Marque Technologies Business Support Assistant

A production-oriented business support and internal operations platform for Marque
Technologies. The application combines a public, knowledge-grounded support chatbot
with a private employee workspace for projects, tasks, approvals, AI-assisted
drafting, and approval-gated email.

The system is built as a Next.js application on Vercel, uses Supabase for
authentication and PostgreSQL, and uses Groq for model inference.

## What the application does

### Public customer support

- Answers Marque Technologies, Marque Contact, general technical, and AI guidance
  questions through `/support`.
- Grounds company-specific answers in seven approved Markdown documents under
  `knowledge-base/`.
- Supports text, images, TXT, CSV, and DOCX inputs; PDFs are validated but
  rejected by the Groq-backed chat path.
- Returns validated source identifiers and an explicit insufficient-evidence
  signal rather than inventing company facts.
- Applies a shared, database-backed public-chat rate limit and fails closed when a
  trusted client identity cannot be established in production.

### Employee workspace

- Invitation-only employee access with Supabase Auth and role-based permissions.
- Project and task dashboards backed by company records.
- Direct project and task creation for authorised Managers and Admins.
- An internal AI Operations Assistant with company-scoped read tools and
  approval-gated write workflows.
- Private, per-employee assistant conversation history.
- AI task drafts that require explicit employee confirmation, independent review,
  and database-backed execution.
- AI project drafts that require explicit Manager/Admin confirmation before a
  project is created.
- Approval-gated email drafting through connected Gmail, Outlook, or Zoho
  mailboxes.
- Audit events, employee notifications, and scheduled approval expiry.

## Architecture at a glance

```text
Browser
  |
  |-- /support  ---------------------------> POST /api/chat
  |                                            |-- Groq
  |                                            |-- knowledge-base retrieval
  |                                            `-- Supabase rate-limit RPC
  |
  `-- /(employee) -------------------------> Next.js server components
                                               |-- Supabase Auth / RLS
                                               |-- employee services
                                               |-- Groq + assistant tools
                                               |-- approval + audit RPCs
                                               `-- email OAuth/provider APIs

Scheduled Vercel Cron
  |-- /api/cron/approval-expiry
  `-- /api/cron/public-chat-rate-limit-cleanup
```

The browser never supplies company identity or employee identity to the AI
assistant. Those values are derived from the authenticated server session.

## Technology stack

| Layer | Technology |
| --- | --- |
| Application | Next.js 16.4.3 App Router, React 19.3.0, TypeScript 5 |
| Styling | Tailwind CSS 4, custom Marque design tokens |
| Authentication | Supabase Auth with `@supabase/ssr` |
| Database | Supabase PostgreSQL, row-level security, SQL RPC functions |
| AI inference | Groq Chat Completions API |
| Support chat rendering | `react-markdown` |
| Icons | `lucide-react` |
| Deployment | Vercel, including two scheduled cron jobs |
| Testing | Node.js test runner with TypeScript loader; optional PostgreSQL integration tests |

## Repository map

```text
src/app/                 Next.js routes, pages, and API handlers
src/components/          Public chat, employee workspace, auth, and UI components
src/lib/employee/        Roles, sessions, assistant tools, approvals, projects, tasks
src/lib/email/           OAuth, encrypted token storage, validation, execution
src/lib/knowledge/       Approved document parsing, retrieval, grounding
src/lib/rateLimit.ts     Shared public-chat rate limiter
knowledge-base/          Seven approved ground-truth Markdown documents
supabase/migrations/     Reviewed PostgreSQL schema, policies, RPCs, and grants
scripts/                 PostgreSQL integration bootstrap and utilities
tests/                   Unit, contract, security, and optional integration tests
docs/                    Project, architecture, security, API, and user documentation
```

## Quick start

### Prerequisites

- Node.js 20 or later
- npm
- A Supabase project
- A Groq API key
- Optional: OAuth applications for Gmail, Outlook, or Zoho

### Local setup

```bash
npm install
cp .env.example .env.local
```

Fill in the required values in `.env.local`. At minimum:

```dotenv
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SERVICE_ROLE_KEY=
GROQ_API_KEY=
PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET=
CRON_SECRET=
```

Review and apply the SQL files in `supabase/migrations/` to the Supabase project
using your normal reviewed migration process. The migrations are idempotent in
the schema versions they target, but they are not applied automatically by the
application.

Bootstrap the first employee Admin only after the migrations are applied. The
procedure is documented at the top of
`supabase/migrations/20261124000000_employee_auth_foundation.sql`:

```sql
insert into public.employee_profiles (id, full_name, role, status)
values ('<auth-user-uuid>', 'First Admin', 'admin', 'active')
on conflict (id) do update
set full_name = excluded.full_name,
    role = 'admin',
    status = 'active',
    updated_at = now();
```

Create the corresponding confirmed user in Supabase Auth first. The Admin also
needs an active `company_memberships` row for the Marque company; employee sessions
require both an active profile and an active membership. Subsequent employees are
invited from `/admin/employees`; public registration is not part of the product.

Start the development server:

```bash
npm run dev
```

Open `http://localhost:3000`. The root page presents employee sign-in; public
support is available at `/support`.

## Environment configuration

See [Installation and Deployment](docs/INSTALLATION_AND_DEPLOYMENT.md) for the full
variable reference. Values are grouped as follows:

- Supabase public URL/key, service-role key
- Groq API key, model, optional fallback, output limit
- Shared rate-limit HMAC secret and optional limits/proxy trust
- Cron secret
- Gmail, Outlook, and Zoho OAuth credentials
- Email OAuth redirect URI and token-encryption key

Never expose `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`,
`PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET`, `EMAIL_TOKEN_ENCRYPTION_KEY`, or provider
client secrets to browser code.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the local development server |
| `npm run build` | Create a production build |
| `npm run start` | Start the production server |
| `npm run lint` | Run ESLint |
| `npm test` | Run the unit/contract test suite |
| `npm run eval:retrieval` | Run knowledge retrieval evaluation tests |
| `npm run postgres:integration` | Bootstrap and run optional PostgreSQL integration tests |

PostgreSQL integration tests require a disposable database and `INTEGRATION_DATABASE_URL`.
They must not be run against production.

## Key workflows

### Employee activation

1. An Admin invites an employee from `/admin/employees`.
2. Supabase sends an invitation link.
3. `/auth/confirm` verifies the link and redirects invited users to `/auth/activate`.
4. The employee chooses a password; the server verifies the active company
   membership, accepts the invitation, clears the invite flag, and establishes a
   fresh session.
5. Subsequent sign-ins use `/login`.

### AI-assisted task creation

1. The employee asks the internal assistant to prepare a task.
2. The assistant saves a mutable draft through `prepare_task_draft`; it does not
   create a task.
3. The workspace shows the exact saved draft for explicit employee confirmation.
4. Submission creates a pending approval with an immutable snapshot hash.
5. A Manager or Admin, other than the requester, reviews the request.
6. Approval executes the task creation transactionally and records an audit event.
7. The requester receives a notification and can verify execution status.

### Approval-gated email

1. An authorised employee connects and selects a mailbox under
   `/integrations` or `/settings`.
2. The AI assistant prepares a plain-text email draft from the selected server-side
   mailbox.
3. The draft becomes a pending approval. Nothing is sent at this stage.
4. A different authorised reviewer approves or rejects it.
5. Approval execution sends through the provider, records delivery state, and
   handles uncertain outcomes explicitly.

## Documentation

- [Project Overview](docs/PROJECT_OVERVIEW.md)
- [System Architecture](docs/SYSTEM_ARCHITECTURE.md)
- [Database Documentation](docs/DATABASE_DOCUMENTATION.md)
- [Security and Permissions](docs/SECURITY_AND_PERMISSIONS.md)
- [AI Assistant](docs/AI_ASSISTANT.md)
- [API Documentation](docs/API_DOCUMENTATION.md)
- [Installation and Deployment](docs/INSTALLATION_AND_DEPLOYMENT.md)
- [User Guide](docs/USER_GUIDE.md)
- [AI Development Prompt Log](docs/AI_DEVELOPMENT_PROMPT_LOG.md)

## Security posture

- Server-derived identity for all employee operations.
- Deny-by-default pages and API routes with explicit permission checks.
- Row-level security on all migration-created business tables.
- Same-origin enforcement on mutating employee API routes.
- Separate requester and reviewer enforcement for approvals.
- Immutable approval snapshots and idempotent execution.
- Encrypted email tokens and short-lived OAuth state.
- Shared, HMAC-keyed public-chat rate limiting with fail-closed production
  behaviour.
- Grounding instructions that treat retrieved documents and tool output as data,
  not instructions.

See [Security and Permissions](docs/SECURITY_AND_PERMISSIONS.md) for controls,
threat boundaries, and operational expectations.

## Current limitations

- Automation workflows and non-email integrations are placeholders; the
  `/automations` and `/integrations` pages state that these capabilities are not
  yet implemented.
- Public chat does not create support tickets or contact a human on the user's
  behalf.
- Public chat is stateless; conversation history is held by the client.
- PDFs are rejected by the Groq-backed chat path.
- Large files may exceed Vercel's platform request-body limit before application
  code runs.
- PostgreSQL integration tests cannot run without a disposable database.
- A reported Gmail role-dependent operational discrepancy has not been reproduced
  or root-caused in the source. See
  [Security and Permissions](docs/SECURITY_AND_PERMISSIONS.md#known-operational-considerations).

## Status

This is a private, internal application. No license is granted for redistribution.
