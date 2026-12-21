---
name: linear-create-task
description: Drafts the text of a Linear issue (title + PRD-style description) for a feature, fix or follow-up in this theme. Use when the user says "create Linear task", "draft a Linear issue", "/linear-task", or asks to turn a finding into a ticket. Drafts only — coding sessions do not write to Linear; a human files the issue.
---

# Linear Create Task (draft only)

Drafts a Linear issue as text: a short title and a PRD-style description. A human copies it into Linear and picks the team, project, assignee and labels.

**Coding sessions do not write to Linear.** Do not call Linear tools to create, update or comment on issues from a coding session, even if a Linear connection is available. Return the draft in your reply (or in the PR description, under "Follow-ups") and stop.

## Rules to apply

Read `.config/ai/rules/00-rule-index.mdc` first. For conventions on scope, estimates and labels, see `linear-task-creation.mdc`.

## Draft structure

```markdown
**Title:** <problem + fix in a few words>

<Problem / context: 1–2 sentences or bullets.>

### Scope
- What changes, and what is explicitly out of scope.

### Proposed solution
1. …
2. …

### Related files
- `sections/…`
- `snippets/…`

### Acceptance
- Observable checks a reviewer can run (Theme Check clean, preview URL shows X, …).

### Screenshots / reference
<Only if the user gave media: describe what it shows. Do not invent details.>
```

Optional suggestions (a human decides): type (feat / fix / chore), area (template, section or snippet name), risk (low / medium / high) and estimate (1, 2, 3, 5, 8).

## Workflow

1. **Gather input.** Title (from the user, or derived from the request). If the description is thin, expand it into the structure above.
2. **Look at the code.** For theme work, find the relevant `sections/`, `snippets/`, `_scripts/` and `_styles/` files and list them under Related files. Skip this for non-theme tasks (data, metafields, content).
3. **Use attached media.** If the user attached images or videos, describe only what they show.
4. **Return the draft.** Reply with the Markdown draft and the suggested type, area, risk and estimate. Say that a human needs to file it in Linear.

## Do not

- Do not create, edit or comment on Linear issues from a coding session.
- Do not hard-code team, project, milestone, label or user IDs.
- Do not put client, store or person names in the draft unless the user gave them for that issue.
- Do not put tokens, passwords or store secrets in the draft.
