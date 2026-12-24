# Project

{{project.objective}}

# Current Issue

ID: {{issue.id}}
Summary: {{issue.summary}}

Description:
{{issue.description}}

# Previous Attempt (iteration {{iteration}})

In the previous iteration, you made the following tool calls:

{{#each previousActions}}

## {{type}}: {{path}} ({{realm}} realm)

```
{{content}}
```

{{/each}}

# Validation Results

The orchestrator ran validation after your previous attempt. There were failures.

{{#if validationContext}}
{{validationContext}}
{{else}}
All validation steps passed.
{{/if}}

{{#if toolResults}}

# Tool Results From Previous Iteration

{{#each toolResults}}

## {{tool}} (exit code: {{exitCode}})

```{{outputFormat}}
{{output}}
```

{{/each}}
{{/if}}

# Instructions

Fix the validation failures shown above. You have the same tools available. You can:

- Use **`Read`** / **`Glob`** to inspect the current state of your implementation
- Use **`Edit`** to fix the failing lines — surgical search/replace on the
  smallest span, never a whole-file re-`Write` (re-emitting a full `.gts`
  costs 1–2 minutes of generation; an `Edit` costs seconds). Reach for
  **`Write`** only when more than half the file is changing
- Use **`Bash`** + `boxel search` to check what cards exist in the realm
- If a lint violation is in your code, fix the code to pass lint
- If a card definition warning is in code you added or changed, fix it in the
  same pass. It isn't what failed validation
- If the test expectation is wrong, fix the test
- If the implementation is wrong, fix the implementation

Before you finish, run `run_lint({ path })` on each module you changed and fix
the `definition-syntax` warnings in code you added or changed, even when lint
passes. You get no later turn for them.

When done, call **`signal_done`** (factory MCP tool).
