# Direct REST access from an agent

For explicitly enabled tokenless projects use the [local navigation smoke test](antigravity-acceptance.md). The instructions below apply to the separate authenticated API.

## Provisioning

The operator uses the server bearer credential from a trusted local process to call `POST /api/skills/v1/credentials` with JSON `{projectId, ttlSeconds}`. The TTL defaults to 3,600 seconds and cannot exceed either one hour or the server credential's expiration. The response contains `credentialId`, `projectId`, `expiresAtMs`, and the secret `token`. The response is marked `Cache-Control: no-store`. Keep it in the trusted provisioning process and inject the token privately into the host HTTP client. For a standard client, one option is the host process environment variable `CODETRAXIS_LOCAL_API_TOKEN`. Do not show the issuance response to the model or place the token in command arguments, files, or prompts.

A project credential only queries its exact project. It cannot issue or revoke credentials or alter runtime capture. The trusted operator revokes it with `DELETE /api/skills/v1/credentials/:credentialId` using the server credential. Revocation rejects subsequent requests. Grants expire and are cleared when the server shuts down. Removing a Skill does not revoke a separately issued grant. Grants are not written to the index or saved in a Skill.

## Host smoke test

Prefer a native HTTP tool with a private authorization-header setting. For an approved terminal client, read the credential from its private environment without expanding it into process arguments. Avoid redirect following. Submit:

1. `GET /api/skills/v1/status?projectId=<bound-id>`.
2. `POST /api/skills/v1/context` with body `{"projectId":"<bound-id>","query":"Trace checkout","view":"navigation"}`.
3. `GET /api/skills/v1/symbols/<returned-id>?projectId=<bound-id>`, using the ID returned by Navigate.

Send the bearer header each time and JSON content type for POST. If the host denies localhost, report the limitation and use targeted native reads. A cloud agent's loopback is not the workstation's loopback.

## Pairing boundary

The Skill installer has no host secret broker. Host discovery and token injection are independent. The direct API supports operator-issued scoped grants. A one-time pairing code would still require an authenticated, user-approved exchange and a host-side private token sink. Pasting such a code into a chat would expose the exchange credential. No universal private pairing flow is provided.
