# ASEF Workspace Instructions

This repository may be configured with the ASEF MCP server. For product implementation work, read AI_ENTRYPOINT.md and use the ASEF tools rather than an untracked agent-only workflow.

- Start with asef_start_project and pass the complete user problem statement.
- Use asef_next_assignment, follow the returned specialist/task prompt and complete skill/template instructions, and submit full artifacts with asef_submit_result.
- Continue until asef_get_status reports a terminal result.
- Do not write assigned implementation artifacts directly outside ASEF's collection/verification path.
- Do not invent test results, bypass independent verification, use mock fallback, or claim production deployment without the explicit release evidence.
- IDE-hosted execution reuses this host's authenticated model session; no direct LLM API key is required. Host billing is not exposed to ASEF.
- If ASEF tools are unavailable, explain that asef init <workspace> --ide all and an IDE reload are required. Reading Markdown alone does not start execution.
