# Project Overview

## Purpose

The Marque Technologies Business Support Assistant is a combined public support and
internal operations platform. It serves two related goals:

1. Give customers and prospects a trustworthy, knowledge-grounded way to get help
   with Marque Technologies services, Marque Contact digital business cards,
   general technical issues, and AI tooling.
2. Give Marque employees a focused workspace for delivery visibility, task
   management, controlled AI assistance, and auditable approval workflows.

The product is not a generic chatbot demo. It is an application with authenticated
company data, role boundaries, approval gates, audit records, and operational
email integration.

## Problem statement

Marque's customer support and delivery operations need a single system that can:

- Answer routine customer questions without inventing company facts.
- Separate public, read-only support from private employee operations.
- Let employees inspect real company records through an AI assistant.
- Prevent the AI assistant from silently changing records.
- Require independent human review for sensitive actions.
- Make every sensitive action traceable after the fact.
- Give employees a clear, low-friction workspace rather than a collection of
  disconnected tools.

## Product surfaces

### 1. Public support chatbot

Route: `/support`

The public assistant is designed for customer-facing support and technical
guidance. It:

- Uses approved Marque documents as grounding evidence for company-specific
  questions.
- Answers broader technical and AI questions without forcing company documents
  into unrelated conversations.
- Accepts text and supported file attachments.
- Applies shared rate limiting.
- Clearly states when approved evidence is insufficient.
- Refers users to verified human support channels when needed.

The assistant cannot access internal project records, create tickets, or notify a
human.

### 2. Employee authentication and workspace

Routes: `/login`, `/auth/*`, and the `(employee)` route group

The employee workspace is invitation-only. It includes:

- Supabase-backed sign-in and invitation activation.
- Server-side role resolution from the employee profile and company membership.
- A persistent navigation shell with role-filtered items.
- Company-scoped project, task, approval, team, activity, and integration views.
- Admin-only employee invitation and directory management.

### 3. Employee AI Operations Assistant

Route: `/assistant`

The internal assistant can read authorised company records and prepare drafts. It
can never execute a sensitive change directly. It supports:

- Project search and detail lookup.
- Task listing and detail lookup.
- Approval status inspection.
- Task-draft preparation.
- Project-draft preparation.
- Task status change requests.
- Approval-gated email drafting.
- Private conversation history with idempotent message storage.

### 4. Projects and tasks

Routes: `/projects`, `/tasks`, `/my-tasks`

The workspace provides:

- Portfolio status and progress visibility.
- Task status, priority, assignee, and deadline views.
- Direct project and task creation for eligible Managers and Admins.
- Assigned employees can update only the status of their own tasks.
- AI-created tasks follow a separate approval workflow.

### 5. Approvals

Route: `/approvals`

Approvals are the central control point for sensitive AI actions. The approval
queue supports:

- Pending, approved, rejected, executing, executed, expired, and failed states.
- Independent review by a different authorised Manager or Admin.
- Expiry enforcement.
- Database-backed decision recording.
- Execution of task creation, task status changes, and email sends.
- Audit event creation.

### 6. Email integrations

Routes: `/integrations`, `/settings`, and email API endpoints

The email subsystem supports Gmail, Outlook, and Zoho OAuth connections. It:

- Stores encrypted access and refresh tokens.
- Lets the mailbox owner or an authorised delegate share an account.
- Lets an employee select a default mailbox.
- Creates AI email drafts as approval requests.
- Sends only after approval, with idempotency and recovery paths.
- Records provider delivery state, including uncertain outcomes.

### 7. Notifications and audit

The application records employee notifications for AI-task approval events and
writes audit events for sensitive operations. Approval expiry runs as a scheduled
job.

## User roles

| Role | Purpose | Key capabilities |
| --- | --- | --- |
| Viewer | Read-only workspace access | View authorised workspace data; use read-only assistant tools; prepare task drafts |
| Staff | Operational contributor | Viewer capabilities plus task management, email drafting, and AI task-draft submission |
| Manager | Delivery and review responsibility | Staff capabilities plus approval review, direct project/task creation, mailbox sharing, and project drafts |
| Admin | Company administration | Manager capabilities plus employee invitations and directory administration |

The effective session role is the lower of the employee profile role and the
company-membership role ceiling. A suspended profile or inactive membership has no
workspace access.

## Core business workflows

### Public support request

1. A visitor opens `/support`.
2. The browser sends the conversation context and any attachments to `/api/chat`.
3. The server resolves the client identity, applies the shared rate limit, reads
   and validates the body, processes files, and detects whether the question is
   company-specific.
4. For company questions, the server retrieves approved knowledge passages and
   attaches explicit grounding rules.
5. Groq generates a response.
6. The server validates declared sources and returns the answer, sources, and an
   insufficient-evidence flag where applicable.

### Employee onboarding

1. An Admin enters an employee's name, email, and role.
2. The server calls Supabase Auth admin APIs to invite the user and calls the
   company invitation RPC.
3. The invitation email routes through `/auth/confirm`.
4. Invited users are routed to `/auth/activate`, choose a password, and the server
   accepts the company membership and completes activation.
5. The employee signs in at `/login` and lands in the workspace.

### Direct project and task creation

Managers and Admins can create projects and tasks through the UI. The server
re-checks the session role, permission, and Marque company administration before
writing. Direct task creation creates a `todo` task immediately; it does not use
the AI approval workflow.

### AI-assisted task creation

1. An employee asks the assistant to prepare a task.
2. The assistant calls `prepare_task_draft`, which saves a draft only.
3. The workspace displays the exact saved draft and requires explicit employee
   confirmation.
4. Confirmation submits the draft for approval with a snapshot hash and version.
5. A Manager or Admin other than the requester reviews it.
6. Approval executes task creation through a database RPC and records the result.
7. Notifications and audit events record the outcome.

### AI-assisted project creation

1. A Manager or Admin asks the assistant to prepare a project.
2. The assistant calls `prepare_project_draft`, which saves a 30-minute draft with a
   generated project code.
3. The workspace displays the exact name, code, summary, and status.
4. Explicit confirmation creates the project through the project-creation RPC.
5. The draft links to the created project and cannot be reused.

### Approval-gated email

1. An employee connects a mailbox through provider OAuth.
2. The employee selects the mailbox.
3. The assistant prepares an email draft from the selected server-side mailbox.
4. The draft becomes a pending approval; no message is sent.
5. A different authorised reviewer approves it.
6. Execution sends through the provider and records the delivery state.
7. Uncertain delivery is surfaced explicitly and can be reconciled or recovered.

## Design principles

### Server-derived identity

Company ID, user ID, role, and mailbox identity are resolved on the server. The
model and browser cannot choose them.

### Deny by default

Pages and API routes require an authenticated, active employee session and the
specific permission for the operation. Database policies provide a second layer.

### Human control of sensitive actions

AI tools may read and draft. Sensitive changes require confirmation and, for
approval-gated operations, independent review.

### Evidence over improvisation

Public company answers are grounded in approved documents. Internal company facts
come only from authorised tools returning real records.

### Idempotency and recovery

Approval decisions, draft submissions, conversation messages, and email sends use
idempotency keys or snapshots to survive retries and ambiguous failures.

### Auditability

Sensitive operations write audit events. Approval decisions record who decided,
when, and what happened during execution.

## Scope

### In scope

- Public support chat with approved knowledge grounding.
- Employee authentication, invitations, roles, and suspension handling.
- Company-scoped projects, tasks, approvals, notifications, and audit events.
- AI operations assistant with read tools and draft workflows.
- Approval-gated task creation, task status changes, and email sends.
- Gmail, Outlook, and Zoho OAuth mailbox connections.
- Scheduled approval expiry and rate-limit cleanup.

### Out of scope or not yet implemented

- Public self-registration.
- Customer support ticketing or human handoff automation.
- Internal project record access from public chat.
- Automation workflow execution; `/automations` is a placeholder.
- Non-email integration execution; `/integrations` currently focuses on email.
- Billing, invoicing, or CRM functionality.
- Autonomous AI execution without human approval.
- A general-purpose business, legal, medical, or financial assistant.

## Product status

| Area | Status |
| --- | --- |
| Public support chat | Implemented |
| Knowledge grounding | Implemented with seven approved documents |
| Employee auth and invitations | Implemented |
| Role-based workspace | Implemented |
| Projects and tasks | Implemented |
| Approvals and audit | Implemented |
| AI task creation | Implemented with approval |
| AI project creation | Implemented with explicit confirmation |
| Employee assistant conversations | Implemented |
| Email OAuth and approval-gated sends | Implemented for Gmail, Outlook, Zoho |
| Notifications | Implemented for AI-task events |
| Automation workflows | Placeholder |
| Additional integrations | Placeholder |

## Success criteria

The product succeeds when:

- Public answers remain grounded, honest, and within support scope.
- Employees can find and act on authorised work quickly.
- No sensitive AI action can occur without the required confirmation and review.
- Cross-company or cross-employee data cannot be read through the UI, API, or AI
  tools.
- Failures are explicit, recoverable, and auditable.
- Operational configuration is understandable and maintainable by the team.

## Related documentation

- [System Architecture](SYSTEM_ARCHITECTURE.md)
- [Database Documentation](DATABASE_DOCUMENTATION.md)
- [Security and Permissions](SECURITY_AND_PERMISSIONS.md)
- [AI Assistant](AI_ASSISTANT.md)
- [API Documentation](API_DOCUMENTATION.md)
- [Installation and Deployment](INSTALLATION_AND_DEPLOYMENT.md)
- [User Guide](USER_GUIDE.md)
