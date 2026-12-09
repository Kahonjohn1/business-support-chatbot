# System Architecture

## Overview

The application is a single Next.js App Router project with three runtime surfaces:

1. A public support website.
2. An invitation-only employee workspace.
3. Server-side API, authentication, OAuth, and cron handlers.

It uses Supabase for identity and data, Groq for language-model inference, and
provider APIs for email delivery. It is designed for deployment on Vercel.

## Context diagram

```text
                           +----------------------+
                           |       Browser        |
                           +----------+-----------+
                                      |
                 +--------------------+--------------------+
                 |                                         |
        Public support chat                      Employee workspace
        HTML / JSON / multipart                   Server components
                 |                                         |
                 v                                         v
        +------------------+                     +--------------------+
        |   Next.js        |                     |     Next.js        |
        |   /api/chat      |                     |  employee pages    |
        +--------+---------+                     +---------+----------+
                 |                                         |
        +--------+---------+                     +---------+----------+
        | Knowledge base   |                     | Supabase Auth/RLS  |
        | Groq provider    |                     | Employee services  |
        | Shared rate RPC  |                     | Groq + tools       |
        +------------------+                     | Approval/audit RPC |
                                                 | Email providers    |
                                                 +---------+----------+
                                                           |
                                              +------------+------------+
                                              | Supabase PostgreSQL     |
                                              | Gmail / Outlook / Zoho  |
                                              +-------------------------+
```

## Runtime and build configuration

- Next.js `16.4.3`, React `19.3.0`, TypeScript `5`.
- App Router with server components and route handlers.
- `cacheComponents: true` and `partialPrefetching: true` in `next.config.ts`.
- `next.config.ts` includes the knowledge-base Markdown files in the server trace
  for `/api/chat`.
- Server-only modules guard secrets and filesystem access.
- Next.js `connection()` is used where request-time work must not be prerendered.
- `vercel.json` defines two cron schedules.

## Layered structure

### Presentation layer

- `src/app/page.tsx` re-exports the login page, making employee sign-in the
  default landing page.
- `src/app/support/page.tsx` hosts public support.
- `src/app/(employee)/**` contains authenticated workspace pages.
- `src/app/auth/**` contains activation and confirmation pages.
- `src/components/**` contains the UI: chat, workspace shell, forms, approval
  controls, email panels, and shared design components.

### Route-handler layer

- `src/app/api/chat/route.ts` handles public chat.
- `src/app/api/employee/**` handles employee operations.
- `src/app/api/approvals/decisions/route.ts` handles approval decisions.
- `src/app/api/email/**` handles OAuth, account selection, sharing, recovery, and
  connection lifecycle.
- `src/app/api/cron/**` handles scheduled jobs.
- `src/app/auth/**` handles Supabase callback, OTP confirmation, and sign-out.

### Domain/service layer

- `src/lib/employee/` contains roles, sessions, access checks, project/task
  management, approvals, notifications, assistant tools, assistant model calls,
  conversation storage, and AI workflow contracts.
- `src/lib/email/` contains provider adapters, OAuth state, encrypted token storage,
  account access, draft validation, approval, execution, recovery, and revocation.
- `src/lib/knowledge/` contains document parsing, chunking, retrieval, grounding,
  and source validation.
- `src/lib/rateLimit.ts` contains the shared public-chat limiter.
- `src/lib/groq*.ts` and `src/lib/toolCalling.ts` contain provider and tool-loop
  infrastructure.

### Data layer

- Supabase Auth for identities and sessions.
- Supabase PostgreSQL for business data, policies, and RPC functions.
- Service-role access only on the server for invitation, activation, email, cron,
  and directory operations that require elevated privileges.
- Row-level security for user-facing reads and writes.

### External services

| Service | Purpose | Trust boundary |
| --- | --- | --- |
| Supabase Auth | Sign-in, invitations, OTP confirmation | Trusted identity provider |
| Supabase PostgreSQL | Data, RLS, RPCs, rate limiting | Trusted data store |
| Groq | Public chat and employee assistant generation | External model provider |
| Gmail/Google OAuth | Mailbox connection and send | External provider |
| Microsoft Outlook OAuth | Mailbox connection and send | External provider |
| Zoho OAuth | Mailbox connection and send | External provider |
| Vercel | Hosting, request execution, cron | Deployment platform |

## Request flows

### Public support chat

1. Browser posts to `/api/chat`.
2. Route resolves a trusted client key:
   - On Vercel, trusted forwarding headers are used.
   - On other deployments, proxy trust requires explicit configuration.
   - Production requests without a trusted IP fail closed.
3. The shared rate limiter hashes the client key with an HMAC secret and calls the
   `consume_public_chat_rate_limit` RPC.
4. The route enforces body limits, reads the body, and accepts JSON or multipart.
5. Messages and attachments are validated against shared limits.
6. Files are classified and prepared.
7. If the question is company-specific, approved knowledge passages are retrieved.
8. Groq generates the answer with the system instruction and optional grounding
   rules.
9. Source declarations are validated against retrieved documents.
10. The response is returned with message content, optional sources, and an
    insufficient-evidence flag.

Important properties:

- Stateless server conversation; the client supplies prior context.
- No internal company data is available.
- No ticket or human handoff action is performed.
- Retrieval logs counts only, not questions or passages.

### Employee authentication and session resolution

1. Login uses Supabase Auth with the SSR client.
2. `/auth/callback` exchanges an auth code for a session.
3. `/auth/confirm` handles code or OTP confirmation and routes invited users to
   activation.
4. `/auth/activate` sets the password, verifies the pending Marque membership,
   accepts the invitation, clears the invite flag, and establishes a fresh session.
5. Employee pages call `getEmployeeSession()`, which:
   - Reads Supabase claims.
   - Rejects users still marked as invite users.
   - Loads the employee profile.
   - Loads the active Marque company membership.
   - Resolves the effective role as the lower of profile role and membership
     ceiling.
6. `src/proxy.ts` redirects unauthenticated users to `/login?next=...`.

### Employee workspace reads

Server components call `requireEmployee()` or `requirePermission()`. Data queries
run through the user-scoped Supabase client so row-level security applies.
Workspace data is mapped into view models for projects, tasks, approvals, and
activity.

### Employee AI assistant

1. The browser posts to `/api/employee/assistant` with message history and optional
   conversation and client-message identifiers.
2. The route checks same-origin, employee session, active membership, JSON content
   type, and a 64 KiB body limit.
3. The server builds an assistant tool context containing user ID, role, company
   ID, and company role.
4. The model runs with the employee assistant system instruction and registered
   tools.
5. Tool calls execute server-side with company and user scope derived from the
   session.
6. Draft tools persist drafts and return data that the workspace can render.
7. When a client message ID is present, the turn is persisted idempotently and
   linked to a private conversation.
8. The route returns the answer, used tools, draft metadata, submission
   eligibility, and conversation/message IDs.

### AI task creation lifecycle

```text
request -> draft -> explicit confirm -> pending approval
        -> independent review -> execution -> executed/failed
```

- Drafts are mutable only while in the draft state.
- Submission binds an immutable snapshot, snapshot hash, and version.
- The approval RPC enforces requester/reviewer separation and company scope.
- Execution is idempotent and verifies the resulting task.
- Notifications and audit events capture the outcome.

### AI project creation lifecycle

```text
prepare (30-minute draft) -> explicit confirm -> claim/lease
    -> create project -> link draft -> created
```

- Project drafts are Manager/Admin only.
- The workspace shows the generated project code and exact content.
- Confirmation uses a claim token and lease to avoid duplicate creation.
- The draft stores the resulting project ID and cannot be reused.

### Approval execution

1. `/api/approvals/decisions` checks same-origin, employee session, and
   `approvals:review`.
2. The server resolves the approval's company and verifies active membership.
3. `decide_company_approval` records the decision, rejects self-approval, and
   returns the approval.
4. For approval:
   - Email approvals execute through the email execution service.
   - AI task creation approvals execute the task creation RPC.
   - Task status change approvals execute the status update and verify it.
5. Already-decided or executed outcomes are handled idempotently.
6. Errors map to explicit HTTP statuses.

### Email OAuth and send

1. `/api/email/oauth/start` requires `emails:send`, validates the provider, creates
   an encrypted OAuth state and PKCE challenge, and returns the authorization URL.
2. The provider redirects to `/api/email/oauth/callback`.
3. The callback consumes the state, verifies user and company membership, exchanges
   the code, obtains the identity, encrypts the tokens, and stores the account.
4. The employee selects an authorised account.
5. Email drafts require approval.
6. Execution resolves the account, uses idempotency keys, sends via the provider,
   records `accepted`, `uncertain`, or `failed`, and supports reconciliation.

### Scheduled jobs

| Job | Schedule | Behaviour |
| --- | --- | --- |
| `/api/cron/approval-expiry` | `0 0 * * *` | Authorises Bearer cron secret, expires up to 100 due approvals for the Marque company |
| `/api/cron/public-chat-rate-limit-cleanup` | `30 0 * * *` | Authorises Bearer cron secret, deletes expired rate-limit buckets in batches within a time budget |

Both jobs use constant-time secret comparison.

## Trust boundaries and security zones

### Public zone

Untrusted input from unauthenticated users. Protected by body limits, message
validation, rate limiting, file validation, grounding rules, and model-scope
instructions.

### Employee zone

Authenticated but still user-controlled input. Protected by same-origin checks,
server-side session resolution, role permissions, RLS, and server-derived company
and user identity.

### Privileged server zone

Service-role clients, OAuth token handling, cron execution, and approval execution.
Only server-only modules may access these paths. Secrets never reach the browser.

### External provider zone

Groq and email providers are outside the application's trust boundary. Responses
are treated as data. Tool output and retrieved documents are explicitly framed as
untrusted data, not instructions.

## Failure handling

- Public chat returns explicit errors for invalid input, oversized requests,
  unsupported content, missing configuration, timeouts, provider failures, and
  rate limiting.
- Employee assistant distinguishes retryable provider/timeouts from non-retryable
  validation or authorization failures.
- Approval decisions map database outcomes to `400`, `403`, `404`, `409`, or `502`.
- Email execution records uncertain delivery instead of claiming success.
- Cron jobs return explicit unauthenticated, unavailable, invalid-response, and
  failure responses.
- Knowledge-base file failures are skipped rather than crashing support chat.

## Observability

- Public chat logs request IDs, phase timings, message/attachment counts, retrieval
  counts, and failure phases. It does not log questions or retrieved passages.
- Employee assistant and notification routes log sanitized error codes and stages.
- Approval expiry and cleanup jobs log sanitized failures.
- Audit events record permitted/denied/approval/execution outcomes for sensitive
  operations.

## Deployment topology

- Vercel hosts the Next.js application and runs the two cron endpoints.
- Supabase hosts Auth and PostgreSQL.
- Groq is called over HTTPS.
- Email providers are called over HTTPS during OAuth and send operations.
- The application assumes a single Marque Technologies company ID for the
  employee workspace. Multi-company support would require changes to the
  hard-coded company context.

## Scalability considerations

- Public chat is stateless and horizontally scalable.
- Shared rate limiting is database-backed, so limits hold across instances.
- Employee assistant conversations are persisted per employee and company.
- Knowledge documents are cached per process.
- Approval execution and draft submission are designed for retry safety.
- The database uses targeted indexes for company, user, status, and expiry queries.

## Related documentation

- [Database Documentation](DATABASE_DOCUMENTATION.md)
- [Security and Permissions](SECURITY_AND_PERMISSIONS.md)
- [AI Assistant](AI_ASSISTANT.md)
- [API Documentation](API_DOCUMENTATION.md)
- [Installation and Deployment](INSTALLATION_AND_DEPLOYMENT.md)
