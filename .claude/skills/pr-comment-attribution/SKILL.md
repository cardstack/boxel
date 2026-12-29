---
name: pr-comment-attribution
description: Identify the agent that wrote a GitHub PR comment with an attribution prefix. Use when posting a review summary, inline comment, thread reply, or top-level PR comment.
---

# PR Comment Attribution

Every PR comment begins with the prefix for the agent that wrote it. This identifies the author when the comment appears under a human GitHub account.

- Codex uses `[Codex 🤖]`.
- Claude Code uses `[Claude Code 🤖]`.
- Other agents use their known agent name followed by ` 🤖` in brackets. Use `[AI agent 🤖]` when the agent name is unavailable.

Choose the prefix from the current session's identity.

## Where it applies

Every PR comment the agent posts, with no exceptions:

- **Inline review comments and thread replies**
- **Top-level issue comments** on a PR
- **Review-summary bodies**

…across whichever tool posts it:

- `gh pr comment` (top-level issue comment)
- `gh pr review --comment` / `--approve` / `--request-changes` (review-summary body)
- `gh api repos/<owner>/<repo>/issues/<n>/comments` and `.../pulls/<n>/comments/<id>/replies`
- the GitHub MCP tools (`add_reply_to_pull_request_comment`, `add_issue_comment`, `pull_request_review_write`, etc.)

## Example

```
[Codex 🤖] Fixed in abc1234. The endpoint validates the token before reading
the body.
```

## Self-check

Before sending, verify that the first text in the body is the prefix for the agent that wrote it.
