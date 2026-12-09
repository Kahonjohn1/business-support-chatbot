# API Documentation

## Conventions

### Base URL

Use the deployment origin, for example `https://app.example.com`. All routes are
relative to that origin.

### Authentication

- Public support: no authentication.
- Employee routes: Supabase Auth session cookie.
- Cron routes: `Authorization: Bearer <CRON_SECRET>`.
- OAuth callback: Supabase Auth session plus a valid OAuth state.

### Content types

- JSON: `Content-Type: application/json`.
- Public chat with attachments: `multipart/form-data`.
- Some file/body endpoints enforce the content type strictly and return `415` when
  it is missing or wrong.

### Same-origin enforcement

Mutating employee, approval, notification, and email endpoints reject requests that
fail `isSameOriginRequest` with `403`.

### Error shape

Most JSON errors use:

```json
{ "error": "Human-readable message" }
```

Assistant errors may also include:

```json
{ "error": "...", "retryable": true }
```

Some responses include `code`, `emailStatus`, `providerRevocation`, or
`conversationId` for operational detail.

### Common status codes

| Status | Meaning |
| --- | --- |
| `200` | Success |
| `303` | Redirect after sign-out |
| `400` | Invalid input, JSON, title, tool arguments, or state |
| `401` | Missing or invalid authentication |
| `403` | Forbidden, wrong origin, wrong company, or insufficient role |
| `404` | Resource not found or not visible |
| `409` | Conflict, expired, already decided, or stale snapshot |
| `413` | Body or file too large |
| `415` | Unsupported content type |
| `429` | Rate limited |
| `500` | Configuration or unexpected server error |
| `502` | Provider/database failure or invalid upstream response |
| `503` | Service unavailable or not configured |
| `504` | Provider timeout |

## Public endpoints

### `POST /api/chat`

Public support chat.

**Request**

- JSON or `multipart/form-data`.
- Maximum 20 messages.
- Message shape:

```json
{
  "messages": [
    {
      "role": "user",
      "content": "How does Marque Contact NFC sharing work?",
      "attachmentIds": []
    }
  ]
}
```

- The last message must be from the user.
- `attachmentIds` are only meaningful on user messages.
- With files, the multipart body must contain the referenced files.

**Success**

```json
{
  "message": {
    "role": "assistant",
    "content": "Answer text",
    "sources": ["KB-004", "KB-005"],
    "insufficientEvidence": false
  }
}
```

`sources` and `insufficientEvidence` are omitted when not applicable.

**Errors**

- `400`: invalid body, message format, role, content, missing file, unsupported
  attachment.
- `413`: too many messages, message too long, conversation too large, too many
  attachments, attachments too large, oversized body.
- `415`: unsupported content type.
- `429`: rate limited, with `Retry-After`.
- `500`: chat service not configured or unexpected error.
- `502`: provider failure.
- `503`: rate limiter unavailable or trusted client identity unavailable.
- `504`: provider timeout.

## Employee endpoints

### `POST /api/employee/activate`

Complete invitation activation.

**Auth**: verified invitation session.

**Request**

```json
{ "password": "at-least-8-characters" }
```

Password length: 8-128.

**Success**

```json
{
  "ok": true,
  "code": "ACTIVATION_COMPLETE",
  "message": "Account activated."
}
```

**Errors**

- `400`: invalid password or password policy failure.
- `401`: no verified invitation session.
- `403`: not an employee invite user.
- `409`: no pending invitation or invitation no longer pending.
- `503`: configuration or service unavailable.

### `POST /api/employee/invitations`

Invite an employee.

**Auth**: `employees:invite` (Admin).

**Request**

```json
{
  "email": "person@example.com",
  "fullName": "Full Name",
  "role": "viewer"
}
```

`fullName`: 2-120 characters.
`role`: `viewer`, `staff`, `manager`, or `admin`.

**Success**

```json
{
  "ok": true,
  "message": "...",
  "emailStatus": "sent",
  "kind": "invited"
}
```

**Errors**

- `400`: invalid invitation details.
- `401`: not signed in.
- `403`: not an admin.
- `409`: already an active member.
- `502`: invitation creation failure.
- `503`: invitation service unavailable.

### `GET /api/employee/notifications`

List the current employee's latest 30 notifications and unread count.

**Success**

```json
{
  "notifications": [
    {
      "id": "uuid",
      "type": "ai_task_approval_pending",
      "message": "...",
      "readAt": null,
      "createdAt": "ISO timestamp"
    }
  ],
  "unreadCount": 1
}
```

`Cache-Control: no-store`.

**Errors**

- `401`: unauthenticated.
- `502`: notifications unavailable.

### `PATCH /api/employee/notifications`

Mark one notification as read.

**Request**

```json
{ "notificationId": "uuid" }
```

**Success**

```json
{ "ok": true }
```

**Errors**

- `400`: invalid body or ID.
- `401`: unauthenticated.
- `403`: invalid origin.
- `404`: notification not found.
- `415`: JSON required.
- `502`: service failure.

### `POST /api/employee/projects`

Create a project directly.

**Auth**: `projects:create` and active Marque owner/admin membership.

**Request**

```json
{
  "name": "Customer support portal",
  "projectCode": "CUSTOMER-SUPPORT-PORTAL",
  "summary": "Optional summary",
  "status": "planned"
}
```

Limits:

- `name`: 3-120 characters.
- `projectCode`: normalized uppercase, 3-64 characters, pattern
  `^[A-Z0-9]+(?:-[A-Z0-9]+)*$`.
- `summary`: maximum 2,000 characters.
- `status`: `planned`, `active`, `blocked`, or `completed`.

**Success**

```json
{
  "ok": true,
  "project": {
    "id": "uuid",
    "projectCode": "...",
    "name": "...",
    "summary": "...",
    "status": "planned"
  }
}
```

**Errors**

- `400`: invalid project details.
- `401`: unauthenticated.
- `403`: insufficient role or company admin.
- `409`: duplicate project code.
- `502`: write failure.
- `503`: service unavailable.

### `POST /api/employee/tasks`

Create a task directly.

**Auth**: Manager or above and active Marque owner/admin membership.

**Request**

```json
{
  "projectId": "uuid",
  "title": "Prepare the delivery timeline",
  "description": "Optional instructions",
  "assigneeId": "uuid",
  "priority": "medium",
  "dueDate": "2026-12-31"
}
```

Limits:

- `title`: 3-160 characters.
- `description`: maximum 2,000 characters.
- `priority`: `low`, `medium`, or `high`.
- `dueDate`: `YYYY-MM-DD` or null.
- `projectId` and `assigneeId`: UUIDs.

**Success**

```json
{ "ok": true, "task": { "id": "uuid" } }
```

**Errors**

- `400`: invalid details, invalid project, invalid assignee.
- `401`: unauthenticated.
- `403`: insufficient role.
- `409`: duplicate task code.
- `502`: write failure.
- `503`: service unavailable.

### `POST /api/employee/tasks/status`

Update the status of a task assigned to the current employee.

**Request**

```json
{
  "taskId": "uuid",
  "status": "in_progress"
}
```

Allowed status: `todo`, `in_progress`, `done`.

**Success**

```json
{ "ok": true, "message": "Task status updated." }
```

**Errors**

- `400`: invalid status or task.
- `401`: unauthenticated.
- `403`: not an active employee.
- `404`: task not assigned to the current employee.
- `502`: RPC failure.
- `503`: service unavailable.

### `POST /api/employee/assistant`

Generate an employee assistant turn.

**Auth**: active employee membership.

**Request**

```json
{
  "messages": [
    { "role": "user", "content": "Which tasks need attention?" }
  ],
  "conversationId": "optional-uuid",
  "clientMessageId": "optional-idempotency-key",
  "retryMode": false
}
```

Limits:

- Body: 64 KiB.
- 1-20 messages.
- 4,000 characters per message.
- 16,000 total characters.
- Last message must be from the user.
- Optional IDs must match the assistant contract.

**Success without persisted turn**

```json
{
  "message": "...",
  "usedTools": ["list_tasks"],
  "preparedTaskDraft": null,
  "preparedProjectDraft": null,
  "canSubmitTaskDraft": true
}
```

**Success with persisted turn**

```json
{
  "message": "...",
  "usedTools": [],
  "preparedTaskDraft": null,
  "preparedProjectDraft": null,
  "canSubmitTaskDraft": true,
  "conversationId": "uuid",
  "messageId": "uuid",
  "clientMessageId": "..."
}
```

**Errors**

- `400`: invalid conversation, IDs, retry mode, or JSON.
- `401`: unauthenticated.
- `403`: invalid origin or no active company membership.
- `413`: body too large.
- `415`: JSON required.
- `429`: provider rate limit.
- `500`: assistant configuration or unexpected failure.
- `502`: provider or tool-loop failure.
- `504`: timeout.
- `404`: conversation not found.
- `409`/`400`: conversation conflict.

### `GET /api/employee/assistant/conversations`

List the current employee's conversations.

**Success**

```json
{
  "conversations": [
    {
      "id": "uuid",
      "title": "...",
      "titleSource": "auto",
      "createdAt": "ISO timestamp",
      "updatedAt": "ISO timestamp"
    }
  ]
}
```

### `GET /api/employee/assistant/conversations/{conversationId}`

Read one conversation and its messages.

**Success**

```json
{
  "conversation": {
    "id": "uuid",
    "title": "...",
    "titleSource": "auto",
    "createdAt": "...",
    "updatedAt": "..."
  },
  "messages": [
    {
      "id": "uuid",
      "role": "user",
      "content": "...",
      "clientMessageId": "...",
      "metadata": {},
      "createdAt": "..."
    }
  ],
  "canSubmitTaskDraft": true
}
```

**Errors**

- `404`: invalid or missing conversation.
- `500`: storage failure.
- `401`/`403`: authentication/membership failure from the shared conversation
  resolver.

### `PATCH /api/employee/assistant/conversations/{conversationId}`

Rename a conversation.

**Request**

```json
{ "title": "New title" }
```

Limits: title 1-160 characters, body 8 KiB.

**Success**

```json
{
  "conversation": {
    "id": "uuid",
    "title": "New title",
    "titleSource": "manual",
    "createdAt": "...",
    "updatedAt": "..."
  }
}
```

**Errors**

- `400`: invalid JSON or title.
- `403`: invalid origin.
- `404`: not found.
- `413`: body too large.
- `415`: JSON required.
- `500`: rename failure.

### `DELETE /api/employee/assistant/conversations/{conversationId}`

Delete a conversation.

**Success**

```json
{ "deleted": true }
```

**Errors**

- `403`: invalid origin.
- `404`: not found.
- `500`: deletion failure.

### `POST /api/employee/assistant/task-drafts/submit`

Submit a confirmed task draft for approval.

**Auth**: Staff, Manager, or Admin.

**Request**

```json
{
  "workflowId": "uuid",
  "draftId": "uuid",
  "snapshotHash": "hex",
  "snapshotVersion": 1
}
```

Body limit: 4 KiB.

**Success**

```json
{
  "ok": true,
  "replayed": false,
  "approvalId": "uuid",
  "approvalRef": "appr_...",
  "expiresAt": "ISO timestamp",
  "snapshotVersion": 1,
  "auditEventId": "uuid-or-null"
}
```

**Errors**

- `400`: invalid confirmation.
- `401`: unauthenticated.
- `403`: insufficient role or invalid origin.
- `404`: draft not found.
- `409`: expired, changed, or stale snapshot.
- `413`: body too large.
- `415`: JSON required.
- `502`: RPC failure or invalid response.

### `POST /api/employee/assistant/project-drafts/confirm`

Confirm and create a prepared project draft.

**Auth**: Manager/Admin with active membership.

**Request**

```json
{
  "draftId": "uuid",
  "snapshotHash": "64-character-lowercase-or-uppercase-hex"
}
```

The body is limited to 4 KiB. Only these two keys are accepted.

**Success**

```json
{
  "ok": true,
  "replayed": false,
  "project": {
    "id": "uuid",
    "projectCode": "PROJECT-CODE",
    "name": "Project name",
    "summary": "",
    "status": "planned"
  }
}
```

`replayed` is true when the same completed confirmation is observed again.

**Errors**

- `400`: invalid JSON, invalid draft ID, or invalid snapshot hash.
- `401`: unauthenticated.
- `403`: insufficient role, invalid origin, or no active membership.
- `404`: draft not found.
- `409`: draft expired, already used, or conflicting.
- `413`: body too large.
- `415`: JSON required.
- `502`: creation or result-verification failure.
- `503`: project creation outcome could not be verified; retry the same
  confirmation shortly.

## Approval endpoint

### `POST /api/approvals/decisions`

Approve or reject a company approval.

**Auth**: `approvals:review` and active membership in the requester's company.

**Request**

```json
{
  "approvalId": "uuid",
  "decision": "approved"
}
```

`decision`: `approved` or `rejected`.

**Success**

```json
{
  "ok": true,
  "message": "Approval approved.",
  "replayed": false,
  "auditEventId": "uuid-or-null",
  "execution": {}
}
```

`execution` is present when execution runs.

**Errors**

- `400`: invalid body or decision details.
- `403`: forbidden, invalid origin, wrong company, self-approval, or permission
  failure.
- `404`: approval not found.
- `409`: expired or no longer pending.
- `502`: decision recording failure.

## Email endpoints

### `POST /api/email/oauth/start`

Start provider OAuth.

**Auth**: `emails:send`.

**Request**

```json
{
  "provider": "gmail",
  "redirectTo": "/settings"
}
```

`provider`: `gmail`, `outlook`, or `zoho`.
`redirectTo`: optional safe application path.

**Success**

```json
{ "authorizationUrl": "https://provider.example/oauth..." }
```

**Errors**

- `400`: unsupported or unconfigured provider, invalid body.
- `403`: forbidden, invalid origin, or no active membership.

### `GET /api/email/oauth/callback`

Provider OAuth callback.

The provider sends `state` and `code` query parameters. The route redirects with an
`email` status query parameter:

- `connected`
- `connection_cancelled`
- `invalid_state`
- `authentication_required`
- `authorization_required`
- `connection_failed`

The callback verifies user identity, state ownership, provider configuration, and
active company membership before storing the account.

### `POST /api/email/accounts/authorize`

Share a mailbox with another active company member.

**Auth**: `emails:share` and ownership/delegation rights.

**Request**

```json
{
  "accountId": "uuid",
  "userId": "uuid"
}
```

**Success**

```json
{ "ok": true }
```

**Errors**

- `400`: invalid IDs or target not active.
- `403`: forbidden, invalid origin, or not allowed to share.
- `502`: permission write failure.

### `POST /api/email/accounts/select`

Select the current employee's default mailbox.

**Auth**: `emails:send`.

**Request**

```json
{ "accountId": "uuid" }
```

**Success**

```json
{ "ok": true, "accountId": "uuid" }
```

**Errors**

- `400`: invalid ID.
- `403`: forbidden, invalid origin, or no active membership.
- `404`: account not authorised.
- `502`: selection write failure.

### `POST /api/email/accounts/disconnect`

Disconnect a mailbox.

**Auth**: `emails:send`.

**Request**

```json
{ "accountId": "uuid" }
```

**Success**

```json
{
  "ok": true,
  "providerRevocation": "revoked",
  "manualRevocationRequired": false
}
```

**Errors**

- `400`: invalid account.
- `403`: forbidden, invalid origin, or no active membership.
- Provider revocation errors are returned with the result status and
  `providerRevocation`.

### `POST /api/email/accounts/revoke`

Revoke mailbox authorization. Same contract and authorization as
`/api/email/accounts/disconnect`.

### `POST /api/email/recovery`

Recover stuck email sends.

**Auth**: `approvals:review` and active membership.

**Request**: empty body.

**Success**

```json
{ "ok": true, "results": [] }
```

**Errors**

- `403`: forbidden, invalid origin, or no active membership.

## Cron endpoints

### `GET /api/cron/approval-expiry`

Expire due approvals.

**Auth**: `Authorization: Bearer <CRON_SECRET>`.

**Success**

```json
{ "ok": true, "count": 0 }
```

**Errors**

- `401`: invalid authorization.
- `500`: sweep failure.
- `502`: invalid RPC response.
- `503`: cron secret not configured or service unavailable.

### `GET /api/cron/public-chat-rate-limit-cleanup`

Delete expired rate-limit buckets.

**Auth**: `Authorization: Bearer <CRON_SECRET>`.

**Success**

```json
{ "ok": true, "deleted": 0, "moreMayRemain": false }
```

**Errors**

- `401`: invalid authorization.
- `502`: invalid cleanup response.
- `503`: cron secret or service unavailable.

## Auth route handlers

These are navigational endpoints rather than JSON APIs.

### `GET /auth/callback`

Exchanges a Supabase auth code for a session and redirects to a safe `next` path.

Errors redirect to:

- `/login?error=missing_auth_code`
- `/login?error=auth_callback_failed`

### `GET /auth/confirm`

Handles invitation, email, recovery, signup, and magic-link confirmations.

- Code confirmation exchanges the session.
- OTP confirmation accepts `invite`, `email`, `recovery`, `signup`, and `magiclink`.
- Invite users redirect to `/auth/activate`.
- Other users accept the company invitation and redirect to the safe next path.
- Missing token data redirects to `/auth/confirm/session`.

Failure redirects include:

- `/login?error=confirm_failed`
- `/login?error=invalid_confirm_link`
- `/login?error=company_invitation_failed`

### `POST /auth/sign-out`

Signs out the local Supabase session.

**Success**: `303` redirect to `/login?signedOut=1`.
**Failure**: `303` redirect to `/dashboard?error=sign_out_failed`.
**Invalid origin**: `403` JSON error.

## Endpoint inventory

The repository has 25 route files:

- 3 auth routes
- 1 public chat route
- 2 cron routes
- 1 approval route
- 7 email routes
- 11 employee API route files

See the source under `src/app/api/**/route.ts` and `src/app/auth/**/route.ts`.

## Related documentation

- [Security and Permissions](SECURITY_AND_PERMISSIONS.md)
- [AI Assistant](AI_ASSISTANT.md)
- [Database Documentation](DATABASE_DOCUMENTATION.md)
