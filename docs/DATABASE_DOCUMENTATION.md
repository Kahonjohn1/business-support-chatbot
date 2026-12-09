# Database Documentation

## Overview

The application uses Supabase PostgreSQL. Supabase Auth owns identity records in
`auth.users`; application data lives in `public`.

The repository contains 27 SQL migration files under `supabase/migrations/`,
plus a minimal PostgreSQL bootstrap at
`scripts/postgres-integration/bootstrap.sql` for optional integration tests.

Key database properties:

- UUID primary keys generated with `gen_random_uuid()`.
- Company-scoped business records.
- Row-level security (RLS) on all migration-created business tables.
- Security-definer RPCs for invitation, activation, approval, AI drafts, email
  execution support, notifications, and public rate limiting.
- Snapshot hashes and idempotency keys for retry-safe workflows.
- Audit records for sensitive operations.

The migrations are applied manually through a reviewed deployment process. They are
not run by the Next.js application.

## Schema conventions

- Company ID for Marque Technologies is
  `3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80`.
- Timestamps use `timestamptz` and default to `now()` or `pg_catalog.now()`.
- JSON fields are constrained to objects or arrays where the application depends
  on their shape.
- Important state transitions are recorded in dedicated status columns and audit
  events.
- Partial unique indexes prevent duplicate active drafts or project links.
- Function search paths are usually set to `''` or `public` explicitly.

## Enumerated types

| Type | Values |
| --- | --- |
| `employee_role` | `viewer`, `staff`, `manager`, `admin` |
| `company_role` | `owner`, `admin`, `operator`, `viewer` |
| `approval_status` | `pending`, `approved`, `rejected`, `executing`, `executed`, `expired`, `failed` |
| `audit_outcome` | `permitted`, `denied`, `pending_approval`, `approved`, `rejected`, `executing`, `executed`, `failed` |
| `assistant_workflow_state` | `requested`, `awaiting_information`, `projects_searched`, `project_resolved`, `status_checked`, `draft_prepared`, `awaiting_approval`, `approved`, `rejected`, `executing`, `executed`, `expired`, `failed`, `cancelled` |
| `assistant_task_draft_state` | `draft`, `submitted`, `approved`, `executed`, `rejected`, `expired`, `failed`, `cancelled` |
| `email_account_status` | `connected`, `disconnected`, `error` |
| `email_account_scope` | `personal`, `shared` |
| `email_send_status` | `not_sent`, `accepted`, `uncertain`, `failed` |

## Migration-created tables

### `employee_profiles`

Employee identity and workspace role.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key; references `auth.users(id)` on delete cascade |
| `full_name` | `text` | Not null; defaults to `Employee` |
| `role` | `employee_role` | Not null; defaults to `viewer` |
| `status` | `text` | `active` or `suspended` |
| `created_at` | `timestamptz` | Not null |
| `updated_at` | `timestamptz` | Not null; updated by trigger |

The migration adds a trigger on `auth.users` to create a profile for invited users
whose metadata marks them as employee invites.

### `approvals`

Central approval record for sensitive AI-initiated actions.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `approval_ref` | `text` | Unique; format `appr_[A-Za-z0-9_-]+` |
| `request_id` | `text` | Non-blank |
| `conversation_id` | `uuid` | FK to `conversations`; nullable |
| `task_id` | `uuid` | FK to `tasks`; nullable |
| `requested_by` | `uuid` | FK to `auth.users`; nullable; must equal `user_id` if present |
| `tool_name` | `text` | Non-blank |
| `raw_arguments` | `text` | Raw tool arguments |
| `summary` | `text` | Non-blank |
| `details` | `jsonb` | Object; defaults to `{}` |
| `status` | `approval_status` | Defaults to `pending` |
| `created_at` | `timestamptz` | Not null |
| `updated_at` | `timestamptz` | Not null |
| `expires_at` | `timestamptz` | Must be after creation |
| `decision_by` | `text` | Decision actor label |
| `decision_by_user_id` | `uuid` | FK to `auth.users` |
| `decision_at` | `timestamptz` | Decision time |
| `execution_started_at` | `timestamptz` | Execution start |
| `execution_completed_at` | `timestamptz` | Execution completion |
| `execution_result` | `jsonb` | Execution outcome |
| `failure_reason` | `text` | Maximum 500 characters |
| `user_id` | `uuid` | Not null; FK to `auth.users` |

Later AI migrations add:

- `company_id uuid`
- `workflow_id uuid`
- `draft_id uuid`

These are nullable to preserve compatibility with legacy approval types.

### `audit_events`

Append-oriented record of sensitive operations.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` on delete cascade |
| `user_id` | `uuid` | FK to `auth.users` |
| `request_id` | `text` | Optional correlation ID |
| `tool_name` | `text` | Optional tool identifier |
| `operation` | `text` | Optional operation name |
| `action` | `text` | Non-blank |
| `outcome` | `audit_outcome` | Not null |
| `permission_allowed` | `boolean` | Permission decision |
| `required_permission` | `text` | Permission checked |
| `approval_id` | `uuid` | FK to `approvals` |
| `error_code` | `text` | Failure code |
| `duration_ms` | `integer` | Non-negative when present |
| `details` | `jsonb` | Object; defaults to `{}` |
| `occurred_at` | `timestamptz` | Not null |
| `created_at` | `timestamptz` | Not null |

### `email_accounts`

Connected mailbox record with encrypted tokens.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` on delete cascade |
| `provider` | `text` | `gmail`, `outlook`, or `zoho` |
| `provider_account_id` | `text` | Unique with provider |
| `email_address` | `text` | Validated address; unique with company and provider |
| `display_name` | `text` | Optional |
| `scope` | `email_account_scope` | Defaults to `personal` |
| `status` | `email_account_status` | Defaults to `connected` |
| `owner_user_id` | `uuid` | Not null; FK to `auth.users` |
| `access_token_encrypted` | `text` | Required encrypted token |
| `refresh_token_encrypted` | `text` | Optional encrypted token |
| `token_expires_at` | `timestamptz` | Token expiry |
| `token_scope` | `text` | Provider scopes |
| `token_type` | `text` | Defaults to `Bearer` |
| `last_connected_at` | `timestamptz` | Not null |
| `last_error_at` | `timestamptz` | Optional |
| `created_at`, `updated_at` | `timestamptz` | Not null |

Unique `(company_id, id)` supports composite foreign keys from related tables.

### `email_account_permissions`

Delegated mailbox access.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null |
| `account_id` | `uuid` | Not null |
| `user_id` | `uuid` | Not null; FK to `auth.users` |
| `created_by` | `uuid` | FK to `auth.users` |
| `created_at` | `timestamptz` | Not null |

Foreign key `(company_id, account_id)` references `email_accounts(company_id, id)`.
Unique `(account_id, user_id)`.

### `email_account_selections`

Default mailbox per employee per company.

| Column | Type | Notes |
| --- | --- | --- |
| `company_id` | `uuid` | Part of primary key; FK to `companies` |
| `user_id` | `uuid` | Part of primary key; FK to `auth.users` |
| `account_id` | `uuid` | Not null |
| `updated_at` | `timestamptz` | Not null |

Foreign key `(company_id, account_id)` references `email_accounts(company_id, id)`.

### `email_oauth_states`

Short-lived OAuth state with encrypted PKCE verifier.

| Column | Type | Notes |
| --- | --- | --- |
| `state_hash` | `text` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `user_id` | `uuid` | Not null; FK to `auth.users` |
| `provider` | `text` | `gmail`, `outlook`, or `zoho` |
| `code_verifier_encrypted` | `text` | Required |
| `redirect_to` | `text` | Defaults to `/settings` |
| `created_at` | `timestamptz` | Not null |
| `expires_at` | `timestamptz` | Must be after creation |
| `consumed_at` | `timestamptz` | One-time consumption marker |

OAuth state expires after 10 minutes in application code.

### `email_sends`

Provider delivery record for approved email sends.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `approval_id` | `uuid` | Unique; FK to `approvals` |
| `request_id` | `text` | Not null |
| `account_id` | `uuid` | Not null |
| `provider` | `text` | `gmail`, `outlook`, or `zoho` |
| `from_address` | `text` | Not null |
| `to_addresses` | `jsonb` | Array |
| `cc_addresses` | `jsonb` | Array; defaults to `[]` |
| `bcc_addresses` | `jsonb` | Array; defaults to `[]` |
| `subject` | `text` | Non-blank |
| `body_sha256` | `text` | 64-character lowercase hex |
| `idempotency_key` | `text` | Unique |
| `status` | `email_send_status` | Defaults to `not_sent` |
| `provider_message_id` | `text` | Optional |
| `provider_status` | `text` | Optional |
| `provider_details` | `jsonb` | Object |
| `attempt_count` | `integer` | Defaults to `0` |
| `requested_by` | `uuid` | FK to `auth.users` |
| `decision_by` | `uuid` | FK to `auth.users` |
| `sent_at` | `timestamptz` | Optional |
| `created_at`, `updated_at` | `timestamptz` | Not null |

Foreign key `(company_id, account_id)` references `email_accounts(company_id, id)`
on delete restrict.

### `assistant_workflows`

Tracks the lifecycle of AI task-creation workflows.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `requester_user_id` | `uuid` | Not null; FK to `auth.users` |
| `state` | `assistant_workflow_state` | Defaults to `requested` |
| `selected_project_id` | `uuid` | FK to `projects` |
| `current_draft_id` | `uuid` | FK to `assistant_task_drafts` |
| `approval_id` | `uuid` | FK to `approvals` |
| `executed_task_id` | `uuid` | FK to `tasks` |
| `missing_information` | `jsonb` | Object |
| `known_information` | `jsonb` | Object |
| `failure_code` | `text` | Maximum 120 characters |
| `failure_reason` | `text` | Maximum 1000 characters |
| `created_at`, `updated_at` | `timestamptz` | Not null |

Failure code and reason must both be present or both absent.

### `assistant_task_drafts`

Mutable draft that becomes an immutable approval snapshot.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `workflow_id` | `uuid` | Not null; FK to `assistant_workflows` on delete cascade |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `requester_user_id` | `uuid` | Not null; FK to `auth.users` |
| `project_id` | `uuid` | Not null; FK to `projects` on delete restrict |
| `title` | `text` | 3-160 characters after trim |
| `description` | `text` | Defaults to empty; maximum 2000 characters |
| `assignee_id` | `uuid` | Not null; FK to `auth.users` on delete restrict |
| `priority` | `text` | `low`, `medium`, or `high` |
| `due_date` | `date` | Optional |
| `state` | `assistant_task_draft_state` | Defaults to `draft` |
| `canonical_snapshot` | `jsonb` | Object |
| `snapshot_hash` | `text` | Non-blank |
| `snapshot_version` | `integer` | At least 1 |
| `submitted_at` | `timestamptz` | Null only while in draft state |
| `created_at`, `updated_at` | `timestamptz` | Not null |

A constraint enforces the relationship between draft state and `submitted_at`.

### `employee_notifications`

Per-employee AI-task event notifications.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `recipient_user_id` | `uuid` | Not null; FK to `auth.users` |
| `notification_type` | `text` | See allowed types below |
| `message` | `text` | 1-240 characters after trim |
| `resource_type` | `text` | Null or `approval` |
| `resource_id` | `uuid` | Null or approval ID |
| `read_at` | `timestamptz` | Null when unread |
| `dedupe_key` | `text` | 1-200 characters |
| `created_at` | `timestamptz` | Not null |

Allowed types:

- `ai_task_approval_pending`
- `ai_task_approved`
- `ai_task_rejected`
- `ai_task_created`

Unique `(company_id, recipient_user_id, dedupe_key)` prevents duplicate notices.

### `assistant_project_creation_drafts`

Short-lived project draft for explicit confirmation.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null |
| `requester_user_id` | `uuid` | Not null |
| `name` | `text` | 3-120 characters |
| `project_code` | `text` | Pattern `^[A-Z0-9]+(-[A-Z0-9]+)*$` |
| `summary` | `text` | Defaults to empty; maximum 2000 characters |
| `status` | `text` | `planned`, `active`, `blocked`, or `completed` |
| `snapshot_hash` | `text` | 64-character hex |
| `state` | `text` | `prepared`, `creating`, `created`, `expired`, or `superseded` |
| `project_id` | `uuid` | FK to `projects` on delete restrict |
| `claim_token` | `uuid` | Required while `creating` |
| `lease_expires_at` | `timestamptz` | Claim lease |
| `expires_at` | `timestamptz` | Defaults to now plus 30 minutes |
| `created_at`, `updated_at` | `timestamptz` | Not null |

A draft in `created` state must have a project ID, and a non-created draft must not.
A partial unique index ensures one draft per created project.

### `employee_assistant_conversations`

Private AI assistant conversation headers.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `user_id` | `uuid` | Not null; FK to `auth.users` |
| `title` | `text` | 1-160 characters after trim |
| `title_source` | `text` | `auto` or `manual` |
| `created_at`, `updated_at` | `timestamptz` | Not null |

Unique `(id, company_id, user_id)` supports scoped composite foreign keys.

### `employee_assistant_messages`

Private messages within an employee assistant conversation.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `conversation_id` | `uuid` | Not null |
| `company_id` | `uuid` | Not null; FK to `companies` |
| `user_id` | `uuid` | Not null; FK to `auth.users` |
| `role` | `text` | `user` or `assistant` |
| `content` | `text` | 1-20000 characters after trim |
| `client_message_id` | `text` | Pattern `^[A-Za-z0-9:_-]{1,200}$` |
| `metadata` | `jsonb` | Object; defaults to `{}` |
| `created_at` | `timestamptz` | Not null |

Composite FK `(conversation_id, company_id, user_id)` references the conversation
scope. Unique `(company_id, user_id, client_message_id)` provides idempotency.

### `public_chat_rate_limit_buckets`

Shared public-chat rate-limit storage.

| Column | Type | Notes |
| --- | --- | --- |
| `client_key_hash` | `text` | Primary key; 64-character lowercase hex |
| `request_times` | `timestamptz[]` | Recent request timestamps; at most 10,000 |
| `window_ms` | `integer` | 1 to 86,400,000 |
| `expires_at` | `timestamptz` | Cleanup marker |

RLS is enabled and forced. Table access is revoked from all client roles; access is
through security-definer RPCs.

## Baseline tables outside the migration history

These tables are part of the existing Supabase application schema but are not
created by the migrations in this repository. The application reads or references
them, so their deployed definitions must be present.

| Table | Role in this application |
| --- | --- |
| `auth.users` | Supabase Auth identities; referenced by profiles, memberships, approvals, drafts, notifications, email records |
| `companies` | Company records; referenced by memberships, audit logs, approvals, email, AI workflows, rate limiting |
| `company_memberships` | Employee-to-company membership and company role/status |
| `projects` | Company projects |
| `tasks` | Company tasks |
| `profiles` | Legacy/public profile display names, used as a fallback for names |
| `conversations` | Legacy customer-support conversations, referenced by approvals |
| `messages` | Legacy customer-support messages |

Columns used by the application include:

- `company_memberships`: `company_id`, `user_id`, `role`, `status`.
- `projects`: `id`, `user_id`, `project_code`, `name`, `status`,
  `progress_notes`, `blockers`, `created_by`, `created_at`, `updated_at`.
- `tasks`: `id`, `task_code`, `title`, `description`, `project_id`, `status`,
  `priority`, `assignee_id`, `assignee_label`, `due_date`, `user_id`,
  `created_by`, `created_at`, `updated_at`.
- `profiles`: `id`, `display_name`.

Migration `20261126000000_marque_project_task_management.sql` adds the task-to-project
foreign key. Other column definitions are owned by the baseline schema and should be
verified against the deployed database before making schema changes.

## Relationships

```text
auth.users
  |-- employee_profiles
  |-- company_memberships --> companies
  |-- approvals
  |-- assistant_task_drafts
  |-- employee_notifications
  |-- employee_assistant_conversations
  `-- employee_assistant_messages

companies
  |-- audit_events
  |-- email_accounts
  |-- assistant_workflows
  |-- assistant_project_creation_drafts
  |-- employee_notifications
  `-- public_chat_rate_limit_buckets (via RPCs)

assistant_workflows
  |-- assistant_task_drafts
  `-- approvals

approvals
  |-- audit_events
  |-- email_sends
  |-- assistant_workflows
  `-- tasks

email_accounts
  |-- email_account_permissions
  |-- email_account_selections
  `-- email_sends
```

## Row-level security and access

RLS is enabled on all migration-created business tables:

- `employee_profiles`
- `approvals`
- `audit_events`
- `email_accounts`
- `email_account_permissions`
- `email_account_selections`
- `email_oauth_states`
- `email_sends`
- `assistant_workflows`
- `assistant_task_drafts`
- `employee_notifications`
- `assistant_project_creation_drafts`
- `employee_assistant_conversations`
- `employee_assistant_messages`
- `public_chat_rate_limit_buckets`

Representative policy behaviour:

- Employees can read their own profile; Managers and Admins can read company
  profiles subject to active membership.
- Approvals are visible to the requester and to authorised reviewers in the same
  company.
- Audit events are company-scoped.
- Email accounts are visible to owners and authorised delegates.
- Employee notifications are visible only to the recipient with active membership.
- Assistant conversations and messages are private to the owning employee, even
  within the same company.
- Project creation drafts are not directly readable by client roles; access is via
  RPCs.
- Public rate-limit buckets are not directly readable or writable by client roles.

Service-role access bypasses RLS and is used only on the server for controlled
operations.

## Functions and RPCs

The migrations define a large security-definer function surface. The most important
application-facing functions are grouped below.

### Identity, roles, and membership

- `current_employee_role()`
- `is_active_marque_employee(p_user_id)`
- `is_marque_manager_admin(p_user_id)`
- `user_has_active_company_membership(company_id, user_id)`
- `has_active_company_membership(company_id)`
- `company_role_for_employee_role(...)`-style helpers in SQL used by authorization
- `approval_company_id_for_reviewer(p_approval_id)`

### Invitations and activation

- `invite_company_member(...)`
- `accept_company_invitation(...)`

### Project and task access

- `is_marque_project(p_project_id)`
- `can_manage_marque_project(p_project_id)`
- `can_read_marque_project(p_project_id)`
- `can_read_delegated_task(p_owner_user_id)`
- `can_assign_task_to(p_assignee_user_id)`
- `can_manage_marque_task_owner(p_task_owner_user_id)`
- `update_my_marque_task_status(p_task_id, p_status)`

### Approvals and audit

- `decide_approval(...)`
- `decide_company_approval(...)`
- `begin_approval_execution(...)`
- `complete_approval_execution(...)`
- `expire_approval(...)`
- `expire_due_approvals(p_company_id, p_limit)`
- `record_audit_event(...)`

### AI task creation

- `create_ai_task_creation_workflow(...)`
- `save_ai_task_creation_draft(...)`
- `submit_ai_task_creation_request(...)`
- `execute_approved_ai_task_creation(...)`
- `notify_ai_task_approval_change(...)`

The exact RPC parameter lists and response shapes are defined in the migrations.
Application routes validate RPC responses before using them.

### AI project creation

- `prepare_ai_project_creation_draft(...)`
- `claim_ai_project_creation_draft(...)`
- `reclaim_ai_project_creation_draft(...)`
- `execute_ai_project_creation_draft(...)`
- `complete_ai_project_creation_draft(...)`

### Notifications

- `mark_employee_notification_read(p_notification_id)`

### Public chat rate limiting

- `consume_public_chat_rate_limit(p_client_key_hash, p_limit, p_window_ms)`
- `cleanup_public_chat_rate_limit_buckets(batch_size)`

## Indexes and triggers

Representative indexes:

- Employee profiles by role/status where needed by policies and directory views.
- Approvals by requester, company, status, and expiry.
- Audit events by company and occurrence time.
- Email accounts by company and status.
- Email sends by company, status, and creation time.
- Assistant conversations by company/user/updated time.
- Assistant messages by conversation and creation order.
- Notifications by recipient, creation time, and unread partial index.
- Project drafts by requester and created time; unique project link when created.
- Rate-limit bucket expiry for cleanup.

Important triggers:

- Updated-at triggers for employee profiles, email accounts, selections, sends, and
  other mutable records.
- `handle_new_employee` on `auth.users` for invited employee profiles.
- Approval/draft workflow triggers that maintain timestamps or enforce state
  transitions where defined in the migrations.

## Retention and cleanup

- Expired public-chat rate-limit buckets are deleted by the daily cleanup job.
- Pending approvals are expired by the daily approval-expiry job.
- OAuth states are one-time and short-lived; expired states are rejected even if
  cleanup has not run.
- AI project drafts expire after 30 minutes.
- Assistant conversations are retained until the owner deletes them.
- Audit events are retained as operational records; no automatic deletion is
  implemented in this repository.

## Migration inventory

The repository contains these migrations, in order:

1. `20261124000000_employee_auth_foundation.sql`
2. `20261125000000_grant_employee_profiles_select_to_service_role.sql`
3. `20261125020000_employee_task_delegation.sql`
4. `20261126000000_marque_project_task_management.sql`
5. `20261127000000_restore_company_invitation_rpcs.sql`
6. `20261127010000_grant_employee_profiles_write_to_service_role.sql`
7. `20261128000000_grant_company_memberships_select_to_service_role.sql`
8. `20261128010000_fix_accept_company_invitation_row_count_type.sql`
9. `20261128020000_recover_approval_audit_foundations.sql`
10. `20261129000000_secure_cross_employee_approval_authorization.sql`
11. `20261130000000_email_accounts_and_sends.sql`
12. `20261130010000_email_security_reliability_repairs.sql`
13. `20261202000000_approval_expiry_enforcement.sql`
14. `20261203000000_ai_task_creation_schema_foundations.sql`
15. `20261203010000_ai_task_creation_schema_security_corrections.sql`
16. `20261203020000_ai_task_creation_schema_final_security_corrections.sql`
17. `20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql`
18. `20261203040000_ai_task_creation_decision_rpc.sql`
19. `20261203050000_ai_task_creation_workflow_draft_management.sql`
20. `20261203060000_ai_task_creation_submission_rpc.sql`
21. `20261203070000_ai_task_creation_execution_rpc.sql`
22. `20261204000000_employee_notifications.sql`
23. `20261204010000_ai_project_creation_assistant.sql`
24. `20261205000000_employee_assistant_conversations.sql`
25. `20261208000000_secure_employee_profile_membership_authorization.sql`
26. `20261208181000_prevent_marque_task_owner_reassignment.sql`
27. `20261208190000_public_chat_shared_rate_limit.sql`

Before deployment, confirm that every migration intended for the target environment
is tracked, reviewed, and applied in order. Some migrations are intentionally
additive or corrective; do not rewrite applied history.

## Operational cautions

- Do not run integration tests against production.
- Do not apply migrations through an unreviewed automated path.
- Bootstrap the first Admin manually with a verified Auth user UUID.
- Do not backfill every `auth.users` row into `employee_profiles`.
- Treat `approvals`, `assistant_task_drafts`, `email_sends`, and their state
  transitions as security-sensitive.
- Verify baseline table definitions in the deployed database before changing
  project, task, company, or membership schema.
