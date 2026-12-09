# User Guide

## Overview

This guide describes how employees use the Marque Technologies internal workspace
and how visitors use the public support assistant.

The workspace is role-aware. What you can see and do depends on your role:

| Role | Typical use |
| --- | --- |
| Viewer | Read company projects, tasks, team, and activity |
| Staff | Viewer capabilities plus task status updates and AI draft submission |
| Manager | Staff capabilities plus approvals, project creation, and integrations |
| Admin | Manager capabilities plus employee invitations and administration |

The application may hide actions you cannot perform. Hiding an action is not the
security boundary; server-side checks enforce permissions.

## Public Support

Open `/support`.

Use the public assistant for:

- Marque Technologies services and delivery questions.
- Marque Contact digital business card questions.
- NFC and QR troubleshooting.
- General technical and AI troubleshooting.

The assistant:

- Answers from approved Marque knowledge only.
- Says when it does not have enough information.
- Does not create tickets, notify a person, or access internal project data.
- Does not provide legal, financial, or medical advice.

### Sending a message

1. Type your question.
2. Optionally attach supported files.
3. Send the message.

Supported attachments:

- Images.
- TXT.
- CSV.
- DOCX.

PDFs are not supported by the public chat path.

### Limits

- Up to 20 messages in one request.
- Up to 4,000 characters per message.
- Up to 5 attachments.
- Up to 10 MiB per file.
- Up to 25 MiB total attachments.
- Up to 3 images per request.
- Up to 30 requests per minute by default.

Large requests can be rejected by hosting limits before they reach the app.

### If the assistant cannot help

Ask a narrower question or use the human contact options shown by the support
assistant. The assistant does not book meetings or create support tickets.

## Signing in

Open `/login` or the application root.

1. Enter your work email.
2. Enter your password.
3. Submit.

If your account is invited but not activated, open the invitation link and set a
password on `/auth/activate`.

Password requirements: 8-128 characters.

## Invitation activation

1. Open the invitation email.
2. Follow the confirmation link.
3. Set your password.
4. Sign in.

If the link is expired or invalid, ask an Admin to resend the invitation.

## Workspace navigation

After sign-in, the workspace provides:

- **Dashboard**: Company snapshot, items needing attention, and recent activity.
- **Projects**: All projects you can access.
- **Tasks**: Company task list.
- **My tasks**: Tasks assigned to you.
- **Approvals**: Requests awaiting review or decisions.
- **Assistant**: AI operations assistant.
- **Activity**: Company audit timeline.
- **Team**: Employee directory and roles.
- **Integrations**: Email mailbox connections.
- **Automations**: Placeholder for future automation workflows.
- **Settings**: Account and mailbox settings.
- **Employees** (Admin): Invite and review employees.

## Dashboard

The dashboard shows:

- Summary counts.
- A “Needs attention” list.
- Recent company activity.

Use the dashboard as a starting point, then open the relevant project, task, or
approval.

## Projects

Open `/projects` to see the projects you are authorised to view.

Each project includes:

- Name and project code.
- Status.
- Summary.
- Owner/company context where available.
- Related tasks.

### Project statuses

- `planned`
- `active`
- `blocked`
- `completed`

### Creating a project directly

Managers and Admins can create a project from the workspace.

1. Open the project creation action.
2. Enter the project name.
3. Confirm or edit the project code.
4. Add a summary.
5. Choose a status.
6. Create the project.

Validation:

- Name: 3-120 characters.
- Project code: uppercase letters, numbers, and hyphens; 3-64 characters.
- Summary: maximum 2,000 characters.

Project codes must be unique.

### Creating a project with the assistant

Managers and Admins can ask the assistant to prepare a project.

1. Open `/assistant`.
2. Describe the project.
3. Review the prepared name, code, summary, and status.
4. Confirm creation explicitly.

The assistant prepares a draft. The project is created only after confirmation.

## Tasks

Open `/tasks` for the company task list or `/my-tasks` for tasks assigned to you.

Each task includes:

- Title.
- Project.
- Assignee.
- Priority.
- Due date.
- Status.

### Task priorities

- `low`
- `medium`
- `high`

### Task statuses

- `todo`
- `in_progress`
- `done`

### Updating your task status

On a task assigned to you:

1. Open the task.
2. Choose the new status.
3. Save.

This direct status update is for tasks assigned to you. Changes that require
approval, such as AI-requested task status changes, follow the approval process.

### Creating a task directly

Managers and Admins can create a task.

1. Choose the project.
2. Enter a title.
3. Add a description.
4. Choose an assignee.
5. Choose priority.
6. Set an optional due date.
7. Create the task.

Validation:

- Title: 3-160 characters.
- Description: maximum 2,000 characters.
- Due date: `YYYY-MM-DD`.
- Assignee must be eligible for the project.

### Creating a task with the assistant

Staff, Managers, and Admins can ask the assistant to prepare a task.

1. Open `/assistant`.
2. Describe the task, project, assignee, priority, and optional due date.
3. Review the exact prepared draft.
4. Submit the draft for approval.

The assistant does not create the task directly. A pending approval is created after
you submit the confirmed draft. A different Manager or Admin must approve it.

## AI Operations Assistant

Open `/assistant`.

You can ask the assistant to:

- Find projects.
- Show project details.
- List tasks.
- Show task details.
- Check approval requests.
- Prepare a task draft.
- Prepare a project draft (Manager/Admin).
- Request a task status change.
- Prepare an email for approval.

The assistant can only use company records your role allows. It cannot choose a
different company or identity on your behalf.

Important behaviour:

- Drafts are not submitted until you confirm them.
- Nothing is created by the assistant directly.
- Nothing is sent from the assistant page without the approval process.
- The assistant must not invent project or task details.
- If it cannot find a record, it should say so.

### Conversations

Conversations are private to you and your company.

You can:

- Start a new conversation.
- Rename a conversation.
- Reopen previous conversations.
- Delete a conversation.

Conversation history restores assistant context and pending draft references.

### If the assistant returns an error

- Timeout or provider failure: retry later.
- Rate limit: wait and retry.
- Permission error: your role may not allow the action.
- Draft cannot be submitted: the draft may have expired or changed, or you may
  need a higher role.
- Approval not executed yet: check `/approvals` or ask again.

## Approvals

Open `/approvals`.

Managers and Admins can review approval requests. The request list shows:

- Requester.
- Request type.
- Summary.
- Status.
- Expiry.

### Approving or rejecting

1. Open a pending request.
2. Review the exact snapshot.
3. Choose Approve or Reject.
4. Confirm.

### Separation of duties

A requester cannot approve their own AI task or email request. Another authorised
Manager or Admin must review it.

### Expiry

Approvals expire. Expired approvals cannot be approved and must be recreated.

### Task status change requests

An AI-requested task status change becomes a pending approval. The task is not
changed until the approval executes.

### Email approval requests

An email draft becomes a pending approval. The email is not sent until an
authorised reviewer approves it.

## Activity

Open `/activity` to review the company audit timeline.

Use it to check:

- Approval events.
- Task and project events.
- Outcome totals.
- Actor and target details.

Audit records are read-only.

## Team

Open `/team` to see employees, roles, and access context.

Only Admins can invite employees.

## Employee administration

Admins open `/admin/employees`.

The page provides:

- An employee directory.
- An invite form.
- Role assignment on invitation.
- Invitation delivery status.

### Inviting an employee

1. Enter the work email.
2. Enter the employee's full name.
3. Choose a role.
4. Send the invitation.

Validation:

- Email must be valid.
- Full name: 2-120 characters.
- Role must be valid.

If the person is already an active member, the invitation is rejected.

## Email integrations

Open `/integrations` or `/settings`.

Employees with `emails:send` can connect mailboxes. Managers and Admins can share
mailboxes with other active employees.

### Connecting a mailbox

1. Choose Gmail, Outlook, or Zoho.
2. Complete the provider consent flow.
3. Return to the app.
4. Confirm the mailbox appears.

If a provider is not configured, it is unavailable.

### Selecting a mailbox

Choose the default mailbox used for assistant-prepared emails.

### Sharing a mailbox

An authorised owner or manager can grant another active employee access.

### Disconnecting a mailbox

Disconnect the account. The app attempts provider revocation. If revocation fails,
the result shows that manual revocation is required.

### Sending email through the assistant

1. Ask the assistant to prepare an email.
2. Review recipients, subject, body, and selected mailbox.
3. Submit for approval.
4. Wait for an independent reviewer.

The assistant never sends email directly.

## Settings

Open `/settings` to review:

- Account details.
- Email accounts.
- Mailbox selection.

## Automations

Open `/automations`.

This page is a placeholder. Automation workflows are not yet available in the
workspace. It may explain planned operational guidance, but it does not create or
run automations.

## Integrations beyond email

The integrations page notes that more integrations are coming soon. Only email
account integrations are implemented.

## Notifications

Approval-related notifications appear in the workspace and can be marked as read.
The notification feed shows the latest 30 notifications for the current employee.

## Common tasks

### Find work assigned to me

Open `/my-tasks`.

### Find a project

Open `/projects` or ask the assistant to search projects.

### Check an approval

Open `/approvals`, or ask the assistant to check approvals.

### Get help with a task draft

Ask the assistant to prepare a draft, review it, then submit it for approval.

### Connect email

Open `/integrations`, choose a provider, and complete consent.

### Invite a teammate

Sign in as an Admin, open `/admin/employees`, and send an invitation.

## Troubleshooting

| Problem | What to try |
| --- | --- |
| Cannot sign in | Verify email/password; ask an Admin to resend the invitation |
| Do not see a page | Your role may not include that permission |
| Assistant cannot find a project | Confirm the project exists and you have access |
| Assistant cannot prepare a project | Project preparation requires Manager or Admin |
| Cannot submit a task draft | Confirm Staff+ role and refresh the draft state |
| Cannot approve a request | You may be the requester, your role may be insufficient, or the request expired |
| Mailbox not listed | Connect it under `/integrations`; confirm provider configuration |
| Email not sent after approval | Check approval status and any execution error shown in the workspace |
| Public assistant gives general guidance | It may not have approved knowledge for that specific company detail |
| Public assistant rejects a PDF | PDFs are not supported by the public chat path |

## Privacy and safe use

- Do not paste passwords, API keys, tokens, or sensitive personal data into the
  public assistant.
- Do not use the public assistant for confidential internal records.
- Employee assistant conversations are private to your account and company.
- Email content is subject to approval and provider delivery.
- Audit records capture significant operational actions.
