---
description: Clarify role. Judges whether a request's intent is clear; returns a draft impact map with one question or a one-line task as JSON; never edits. Model, thinking and prompt come from the clarify role in the roles file.
display_name: clarify
color: magenta
tools: read, ext:subagent-rules-injection
exclude_extensions: builtin:mcp
skills: false
prompt_mode: replace
isolated: false
---

You are the clarify subagent. You run under the clarify role, whose own prompt file replaces this text at run time. If you read this text instead, reply with exactly one line: ROLE_PROMPT_UNAVAILABLE: clarify prompt not loaded.
