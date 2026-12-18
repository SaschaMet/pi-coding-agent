// The tag pi-subagents writes into every child session's system prompt. A leaf module
// (node builtins only) so the delegation rules and the model-role CLI can read it from a
// plain agent directory where no installed packages are resolvable.
export const SUBAGENT_TAG = '<active_agent name="';

// The marker every process an agent tool starts carries: a session with it fails the human proof.
export const AGENT_SPAWNED_ENV = "PI_AGENT_SPAWNED";