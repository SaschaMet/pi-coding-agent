// The tag pi-subagents writes into every child session's system prompt. A leaf module
// (node builtins only) so the delegation rules and the model-role CLI can read it from a
// plain agent directory where no installed packages are resolvable.
export const SUBAGENT_TAG = '<active_agent name="';