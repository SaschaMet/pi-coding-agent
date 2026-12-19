---
description: Run the Clarify step (impact map, then one question or none) on a request
argument-hint: "[request]"
---
Run the Clarify step of the Coding workflow now on this request: ${@:-my previous message}. Pass the agent the request exactly as I typed it in the conversation (argument parsing drops quotes and line breaks); with no earlier message, ask me for it. Say whether a Clarify question was already asked for this task, and add a summary of the context that bears on it. Then run step 0 from the agent's draft map, as the Clarify step says.
