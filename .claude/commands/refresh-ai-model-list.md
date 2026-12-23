---
description: Refresh the AI assistant's default model list in cardstack/boxel-catalog to the latest models from each lab, run the hello-world eval on every added model, and open a PR with the results. Usage /refresh-ai-model-list
---

Update the AI assistant's default model list in cardstack/boxel-catalog (`SystemCard/default.json` and its `ModelConfiguration` cards) using this rule: the 2–3 latest models from each major lab (such as Anthropic, OpenAI, Google, xAI, DeepSeek, Moonshot, Qwen and Mistral), plus a fast, cheap "goldilocks" model such as Haiku. Drop models OpenRouter no longer lists, and keep the old ModelConfiguration cards so rooms that use them still resolve. Each new card must link to an OpenRouterModel card that exists in production and staging.

Show me the proposed list before you edit anything.

Then create a Linear ticket and open a boxel-catalog PR. Run the hello-world eval (`pnpm eval:models` in packages/ai-assistant-evals) on every added model against the local stack, using the PR's cards. Restore the local catalog clone afterwards. Before you blame a model for a failure, read its room, and rerun each failure once. Drop any model that fails the same way twice. Put a results table in the PR description (result, model, turns, cost, time, notes) and say why each dropped model was dropped.

If the picker doesn't offer a model locally, check that its OpenRouterModel card loads on the local realm server. A stale "deleted" row in the local index hides it, and touching the card's file reindexes it.
