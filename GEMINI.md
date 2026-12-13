# Antigravity Workspace Instructions

For software build, implementation, debugging, testing, security, or deployment-preparation requests, use ASEF's IDE-hosted MCP workflow. Read AI_ENTRYPOINT.md, then call asef_start_project with the user's complete problem statement. Obtain each controller-owned assignment with asef_next_assignment, complete it using the existing Antigravity model session, and return its complete filepath-fenced artifacts through asef_submit_result. Repeat until asef_get_status reports completion or a blocked state.

ASEF controls planning, skills/templates, task state, retry/rework budgets, artifact collection, independent verification, and release gates. Do not bypass it by directly editing assigned implementation files or asserting test success without evidence. No separate LLM API key is needed; provider billing is not visible to ASEF. Production release remains operator-controlled.

If tools are unavailable, stop and report that the workspace requires asef init <workspace> --ide antigravity and an IDE reload. AI_ENTRYPOINT.md is guidance, not an executable server.
