# secrets/

Everything here except this file is git-ignored. Files are read when a session is created.

| File | Content |
| --- | --- |
| `manager/api_token` | Password for the API and web UI (`/login?token=...`). Generated at setup; rotate by replacing it. |
| `claude/oauth_token` | Output of `claude setup-token` (uses your Claude Max subscription). Preferred. |
| `claude/api_key` | Alternative: an Anthropic API key (used only if `oauth_token` is absent). |
| `github/<name>.token` | GitHub token referenced by a template's `github_token: <name>`. `default` is used by the shipped templates. |

All sessions share the Claude token, and so share the Max 5x usage limit. Each session only receives the
GitHub token its template names.
