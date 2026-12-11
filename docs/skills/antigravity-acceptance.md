# Antigravity direct REST acceptance

Use a CodeTraxis server built with local navigation support. In its dashboard select **Antigravity** and **REST fallback only**, check **Enable tokenless read-only navigation**, and click **Install Selected**. Leave the Runtime Debug Agent unchecked for this test.

Open the same local workspace in Antigravity and invoke the generated `.agents/skills/codetraxis/SKILL.md` (for example, select the Skill or use `/codetraxis` where available). Ask Antigravity to run the requests below **from its agent terminal**. Replace `PORT` and `PROJECT_ID` with the values in that generated Skill and reuse the symbol ID from the Navigate response. These requests require no credential, environment variables, or CodeTraxis executable.

```sh
curl --fail-with-body --max-time 15 'http://127.0.0.1:PORT/api/navigation/v1/status?projectId=PROJECT_ID'
curl --fail-with-body --max-time 15 'http://127.0.0.1:PORT/api/navigation/v1/context' \
  --json '{"projectId":"PROJECT_ID","query":"Trace the checkout flow","view":"navigation"}'
curl --fail-with-body --max-time 15 'http://127.0.0.1:PORT/api/navigation/v1/symbols/RETURNED_SYMBOL_ID?projectId=PROJECT_ID'
```

Accept when readiness identifies the expected project, Navigate returns a `navigation` map, and a returned symbol ID yields matching verified excerpts. If the project has no checkout flow, substitute a known flow from that project. To test revocation, click **Revoke local navigation** or disconnect the Skill, then repeat the status request and expect HTTP 403.

If Antigravity blocks a command on sandbox networking, its agent must invoke Antigravity's native per-command approval mechanism. The prompt must say that the command targets the local read-only CodeTraxis Navigation API and show only that exact `curl` command against the bound `127.0.0.1:PORT` endpoint. Approve it once, then confirm the agent executes it and receives the expected response. Do not approve a shell, a wildcard endpoint, persistent unrestricted networking, or a global sandbox change.

Minimal acceptance is one status command: trigger the sandbox block, verify the narrowly scoped approval prompt, approve it, and verify the expected project readiness response. If approval is denied or unavailable, the agent must report the limitation without executing or bypassing the request. A successful request from a different terminal, curl in a fixture, or a Skill installation badge does not establish Antigravity compatibility.
