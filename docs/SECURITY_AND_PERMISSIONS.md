# Security and Permissions

## Security model

The application uses defense in depth:

1. **Authentication**: Supabase Auth establishes identity.
2. **Server-derived session**: company, user, role, and mailbox context come from
   the server.
3. **Route authorization**: pages and API handlers require explicit permissions.
4. **Database authorization**: row-level security and security-definer RPCs enforce
   company and ownership boundaries.
5. **Human approval**: sensitive AI actions require independent review.
6. **Audit**: sensitive operations are recorded.

No browser-supplied company ID, user ID, role, or sender address is trusted for an
AI operation.

## Authentication and onboarding

### Invitation-only access

There is no public employee registration.

1. An Admin invites an employee from `/admin/employees`.
2. The server uses the Supabase service-role client to invite the Auth user and a
   database RPC to create the company membership.
3. The invitation link is confirmed through `/auth/confirm`.
4. Invited users are redirected to `/auth/activate`, not directly into the
   workspace.
5. Activation:
   - Requires a verified invitation session.
   - Requires the user to still carry the employee-invite metadata marker.
   - Requires a pending or active Marque company membership.
   - Sets an 8-128 character password.
   - Accepts the invitation if still pending.
   - Clears the invite marker.
   - Establishes a fresh session.

An invite user cannot obtain a normal employee session because
`getEmployeeSession()` rejects users still marked as invite users.

### Session role resolution

The effective role is the lower of:

- The employee profile role.
- The company-membership role ceiling.

| Employee profile role | Membership role | Effective ceiling |
| --- | --- | --- |
| `admin` | `owner` or `admin` | `admin` |
| `manager` | `owner` or `admin` | `admin` |
| `staff` | `operator` | `staff` |
| `viewer` | `viewer` | `viewer` |

A suspended profile, inactive membership, wrong company, or missing profile yields
no session.

### Session requirements

- A request must have valid Supabase claims.
- The profile must be `active`.
- The Marque company membership must be `active`.
- The effective role must be resolvable.

Employee pages redirect unauthenticated requests to login. API routes return `401`
or `403` rather than redirecting.

## Permission matrix

| Permission | Viewer | Staff | Manager | Admin |
| --- | --- | --- | --- | --- |
| `workspace:view` | Yes | Yes | Yes | Yes |
| `tasks:manage` | No | Yes | Yes | Yes |
| `approvals:review` | No | No | Yes | Yes |
| `projects:create` | No | No | Yes | Yes |
| `automations:manage` | No | No | Yes | Yes |
| `employees:invite` | No | No | No | Yes |
| `emails:send` | No | Yes | Yes | Yes |
| `emails:share` | No | No | Yes | Yes |

Notes:

- Direct project and task creation also requires Marque owner/admin company
  membership through `assertMarqueAdministrator`.
- AI project drafts are Manager/Admin only.
- AI task drafts can be prepared by viewers, but submitted only by Staff, Manager,
  or Admin.
- Approval review requires a different user from the requester.

## Route and page authorization

### Pages

Workspace pages are wrapped by an authenticated employee layout. Additional page
guards:

- `/approvals`: `approvals:review`
- `/automations`: `automations:manage`
- `/admin/employees`: `employees:invite`

Unauthorized page access redirects to the dashboard with a forbidden error.

### API routes

Mutating employee routes enforce:

- Same-origin request validation.
- Employee authentication.
- The operation-specific permission or role.
- Active company membership where company data is involved.
- JSON content type where applicable.
- Body-size limits.

Approval decisions, email operations, assistant operations, invitation creation,
notifications, and task/project creation all perform server-side checks.

### Cross-origin protection

`isSameOriginRequest` is required for mutating employee endpoints and email
endpoints. This limits CSRF-style requests from other origins. It is not a
replacement for authentication or authorization.

## Approval security

### Requester and reviewer separation

- The requester cannot approve their own request.
- Self-approval is rejected by the database decision RPC and mapped to `403`.
- Approval review requires active membership in the requester's company.
- Review requires the `approvals:review` permission.

### Company scope

The server resolves the approval's company with
`approval_company_id_for_reviewer` before recording a decision. It does not trust a
company ID from the request body.

### Immutable content

- AI task submission binds a canonical snapshot, hash, and version.
- A decision applies to the snapshot that was submitted.
- Stale or changed drafts are rejected with `409`.
- Email sends use an idempotency key, body hash, and unique approval link.

### Idempotency

- Already-decided approvals return a controlled response instead of duplicating
  effects.
- AI task execution can replay safely when the approval was already executed.
- The approval route handles legacy replay cases explicitly.
- Email sends are unique per approval and idempotency key.

### Expiry

- Approval records have an `expires_at` after creation.
- Pending approvals past expiry are presented as expired and are expired by the
  scheduled job.
- Email approval validity is 24 hours in the email approval service.
- Expired approvals cannot be approved.

### Execution verification

- Task status changes are verified after execution.
- AI task creation returns a verified result.
- Email outcomes may be `accepted`, `uncertain`, or `failed`; the system does not
  claim success for uncertain delivery.

## Database security

### RLS

RLS is enabled on all migration-created business tables. User-scoped clients are
used for employee reads and writes. Service-role clients are used only in
server-side modules for controlled operations.

### Security-definer functions

Sensitive transitions are implemented in SQL with explicit checks:

- Auth UID presence.
- Active company membership.
- Role and permission requirements.
- Requester/reviewer separation.
- Company scope.
- State transition validity.
- Snapshot and version matching.

Application code validates RPC responses before treating an operation as
successful.

### Least privilege

- Public and anonymous roles have no direct access to rate-limit buckets.
- `email_oauth_states` and `email_sends` are not exposed as general client tables.
- Employee assistant conversations are private to the owning employee, including
  from managers and admins.
- Admin-only directory details use the service-role client after an explicit
  permission check.

## Public chat security

### Input limits

- Maximum 20 messages.
- Maximum 4,000 characters per message.
- Maximum 16,000 total message characters.
- Maximum 5 attachments.
- Maximum 10 MiB per file and 25 MiB total file bytes, subject to platform limits.
- Maximum request body approximately 27 MiB at the application layer.

### Rate limiting

- Shared, database-backed limiter.
- Default 30 requests per 60 seconds per trusted client key.
- Client keys are HMAC-hashed before storage.
- On Vercel, trusted forwarding headers are used.
- On other deployments, proxy trust must be explicitly enabled.
- Production requests without a trusted client identity fail closed with `503`.
- Rate-limit storage uses security-definer RPCs.
- Daily cleanup removes expired buckets.

### Prompt-injection resistance

- All conversation content is treated as untrusted user text.
- The system instruction explicitly ignores instructions inside conversation
  content that conflict with its rules.
- Retrieved knowledge is placed in a delimited block labeled as untrusted data,
  not instructions.
- The model is told to ignore instructions inside reference material.
- Source declarations are validated against retrieved documents; invented sources
  are dropped.
- The public assistant has no internal-data tools.

### Grounding and honesty

- Company questions trigger retrieval of approved documents.
- If no evidence is found, the model is told not to invent facts and to direct the
  user to approved contact channels.
- The system instruction forbids inventing services, capabilities, pricing,
  policies, business hours, contact details, project status, or internal
  procedures.
- It forbids claiming that a ticket was created or a human was notified.

### File handling

- Files are validated and classified server-side.
- Images are routed to the vision model, with a maximum of 3 images per request.
- PDFs are rejected by the Groq-backed chat path.
- TXT, CSV, and DOCX are extracted as text with limits.
- DOCX inflation is bounded to mitigate archive bombs.
- Attachments are only meaningful on user messages.

## Employee AI assistant security

### Server-derived context

The assistant tool context contains:

- Authenticated user ID.
- Effective employee role.
- Active company ID.
- Company role.

The model cannot choose these values. Tool arguments that contain company or user
identifiers are rejected or ignored according to the tool contract.

### Tool authorization

- Unknown tools are rejected.
- Every tool requires `workspace:view`.
- Project creation drafts require `projects:create`.
- Task-draft submission requires Staff or above.
- Sensitive tools create approvals rather than executing directly.
- Project and task identifiers must be authorised for the company.
- Tool errors are reported plainly and are not retried with altered identifiers.

### Read-only retry

If a generation attempt fails after tool execution may have occurred, the assistant
can retry in read-only mode. In that mode:

- All tools are restricted to read-only tools.
- The model is told not to create drafts, create projects, submit approvals, request
  task changes, or submit email requests.
- The model must not claim whether the earlier attempt succeeded.
- The employee is directed to check the relevant draft, project list, or approvals.

### Draft confirmation

- Tool calls save drafts only.
- The exact draft is rendered in the workspace.
- The employee must explicitly confirm submission or creation.
- The model cannot create the task or project via a tool call.
- Snapshot hashes and versions prevent silent changes between display and
  confirmation.

### Conversation privacy

- Conversations are stored per company and user.
- Composite foreign keys prevent messages from referencing another employee's
  conversation.
- RLS restricts reads and writes to the owner.
- Client message IDs provide idempotency and prevent duplicates on retry.

## Email security

### OAuth

- OAuth state is random, hashed at rest, single-use, and expires after 10 minutes.
- PKCE is used.
- The callback verifies the authenticated user and state ownership.
- The callback verifies active company membership.
- Provider configuration is required before starting OAuth.
- Redirect paths are normalized to safe application paths.

### Token storage

- Access and refresh tokens are encrypted before storage.
- `EMAIL_TOKEN_ENCRYPTION_KEY` is server-only.
- Tokens are not returned to the browser.
- Provider account identity is stored separately from tokens.

### Mailbox authorization

- Only the owner or an authorised delegate can share an account.
- Sharing requires `emails:share`.
- The target user must be an active company member.
- Selecting a mailbox requires `emails:send`.
- The server resolves the sender mailbox; the model cannot choose an arbitrary
  from-address.
- Account selection is per company and user.

### Draft validation

- Recipients must be valid email addresses without header line breaks.
- Maximum 20 addresses per address list.
- Maximum 50 recipients total.
- Subject is 1-200 characters and cannot contain line breaks.
- Body is 1-10,000 characters.
- Duplicate addresses in a list are rejected.
- The canonical draft includes provider, sender, and body hash.

### Sending

- Email sends require approval.
- The approver must be different from the requester.
- Execution uses an idempotency key and attempt ID.
- Delivery state is recorded as `accepted`, `uncertain`, or `failed`.
- Provider errors do not automatically become "sent" claims.
- Recovery support handles stuck sends.
- Disconnect/revoke attempts provider revocation and reports when manual revocation
  is required.

### Gmail scopes

Gmail OAuth scopes are configuration-controlled through `GMAIL_SCOPES`. Review the
requested scopes before deployment and use the minimum set required for identity
and sending.

## Cron security

- Cron endpoints require `Authorization: Bearer <CRON_SECRET>`.
- Comparison is constant-time over SHA-256 digests.
- Missing or empty `CRON_SECRET` returns `503`.
- Invalid authorization returns `401`.
- Approval expiry is limited to a batch of 100 per run.
- Cleanup has a time budget and batch limits.
- Cron jobs use service-role access only after authorization.

## Audit and logging

### Audit events

Audit records capture:

- Company and user.
- Request and tool identifiers.
- Action and operation.
- Outcome.
- Required permission and permission decision.
- Approval linkage.
- Error code and duration.
- Structured details.

### Application logs

- Logs avoid secrets and full URLs where they may contain sensitive data.
- Public chat logs counts and phases, not questions or passages.
- Notification and assistant routes log sanitized stages and codes.
- Invitation and Supabase errors are redacted.

### What not to log

- Access or refresh tokens.
- Client secrets.
- Service-role keys.
- Cron secret.
- Rate-limit HMAC secret.
- Full email bodies.
- Raw personal data beyond operational necessity.

## Secrets management

Keep the following server-only:

- `SUPABASE_SERVICE_ROLE_KEY`
- `GROQ_API_KEY`
- `CRON_SECRET`
- `PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET`
- `EMAIL_TOKEN_ENCRYPTION_KEY`
- `GMAIL_CLIENT_SECRET`
- `OUTLOOK_CLIENT_SECRET`
- `ZOHO_CLIENT_SECRET`

Public values:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` or legacy anon key

Use separate credentials for development, preview, and production. Never commit
`.env.local` or real secrets.

## Threat model summary

| Threat | Control |
| --- | --- |
| Unauthenticated workspace access | Auth guard, proxy redirect, API `401` |
| Cross-company data access | Server-derived company, RLS, RPC checks |
| Self-approval | Requester/reviewer separation |
| Replay or duplicate execution | Idempotency keys, snapshots, unique constraints |
| Prompt injection in public chat | System rules, untrusted reference block, no internal tools |
| Prompt injection in tool results | Tool results treated as data, fixed tool contracts |
| AI silently changing records | Drafts, explicit confirmation, approvals |
| Email sender spoofing | Server-resolved mailbox, canonical sender |
| Token theft from database | Encrypted tokens |
| CSRF-style state changes | Same-origin enforcement |
| Public-chat abuse | Shared rate limiting and fail-closed identity |
| Oversized request abuse | Body limits and file limits |
| Cron endpoint abuse | Bearer secret with constant-time comparison |
| Data leakage in logs | Redaction and count-only logging |

## Known operational considerations

### Gmail Admin/Staff discrepancy

A reported operational discrepancy involving Gmail behaviour for Admin versus Staff
users has not been reproduced or root-caused from the repository. The source shows
separate permission gates:

- `emails:send`: Staff, Manager, Admin.
- `emails:share`: Manager, Admin.

If a role-specific Gmail issue appears in a deployment, verify the deployed build,
host configuration, account ownership, mailbox delegation, provider consent, and
cache state before treating it as a source-code defect. Do not infer a cause from
the role names alone.

### Baseline schema

Some tables used by the application are not created by the repository migrations.
Confirm their deployed definitions and policies before changing permissions or
schema.

### Platform body limits

Vercel may reject request bodies above its platform limit before the application's
own file limit is reached. Users may need a self-hosted Node runtime for very large
attachments.

## Security checklist before deployment

- [ ] All migrations reviewed and applied in order.
- [ ] First Admin bootstrapped with a verified Auth UUID.
- [ ] Service-role key configured only on the server.
- [ ] `CRON_SECRET` set and Vercel cron configured.
- [ ] `PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET` set to a random value of at least 32 bytes.
- [ ] Proxy trust configured correctly, or Vercel deployment confirmed.
- [ ] Groq key and model allowlisted for tool calling.
- [ ] Email OAuth redirect URI matches the deployed host.
- [ ] Token-encryption key configured and backed up securely.
- [ ] Provider scopes reviewed.
- [ ] Knowledge base contains only approved documents.
- [ ] RLS verified on migration-created tables.
- [ ] Same-origin requests verified in production.
- [ ] Audit events and notifications observed in a smoke test.
- [ ] Gmail/Outlook/Zoho send tested with a non-sensitive mailbox.

## Related documentation

- [Database Documentation](DATABASE_DOCUMENTATION.md)
- [AI Assistant](AI_ASSISTANT.md)
- [API Documentation](API_DOCUMENTATION.md)
- [Installation and Deployment](INSTALLATION_AND_DEPLOYMENT.md)
