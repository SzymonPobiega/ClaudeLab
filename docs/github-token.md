# GitHub token for sessions

Goal: one token that can read personal and Particular repositories and open issues and pull requests.

## Constraints

- **Fine-grained tokens have one resource owner.** A fine-grained token is either for `SzymonPobiega` or for the
  `Particular` organisation, never both, and the organisation must approve it. "One token for both" therefore means
  either a **classic** token or two fine-grained tokens (one per owner, selected per template).
- **Opening a PR needs a branch to compare.** With read-only access Claude cannot push a branch to the repository, so
  "read + open PR" only works through a fork. Forks of private Particular repositories depend on organisation policy.
  In practice Claude needs *Contents: write* (push branches) on the repositories it works on.
- Branch protection on the default branch is what stops a session from pushing to `main`, whatever the token allows.

## Options

| Option | Setup | Trade-off |
| --- | --- | --- |
| A. Classic token from a dedicated machine account (recommended) | Create a GitHub account (e.g. `szymon-claude`), give it write access to the repos you want, classic token with `repo` scope | One token, PRs clearly authored by "Claude", revocable without touching your account. Particular admins must invite the machine account. |
| B. Two fine-grained tokens from your account | `default.token` for personal repos, `particular.token` for Particular (org approval) with Contents RW, Issues RW, Pull requests RW on selected repos | Tightest scope; PRs appear as you. Change `sessions/particular.yaml` to `github_token: particular`. |
| C. Classic token from your account | `repo` scope | Simplest, broadest: every session can write to every repo you can. Not recommended for Particular repos. |

Check Particular's policy on personal access tokens and machine accounts before giving a session access to
private Particular repositories.
