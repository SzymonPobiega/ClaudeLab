# GitHub tokens for sessions

Each template gets its own token (`github_token: <name>` → `secrets/github/<name>.token`), scoped to what that kind of
session needs. A session can read and leak whatever its token can read, so a session with open internet must never
hold a token that can see private repositories.

| Template | Token | What it should allow |
| --- | --- | --- |
| `public-repo` | `public.token` | Write to public repos only. Either a classic token with only the `public_repo` scope (all public repos you can write to, any owner), or a fine-grained token on your account with *Only select repositories* (public ones) and Contents / Pull requests / Issues read-write. |
| `private-repo` | `private.token` | Fine-grained, resource owner = the organisation (needs org approval), *Only select repositories*: just the private repos Claude works on, Contents / Pull requests / Issues read-write. It should not be able to write to public repos (that would be a way to publish private content). |
| `home-assistant` | `homeassistant.token` | Fine-grained, your account, only the Home Assistant config repo, Contents read-write. |
| `scratch` | none | |

## Several tokens in one session

A classic token can't name individual private repositories (the `repo` scope means all of them), and a fine-grained
token has a single owner. To combine them, map repositories to tokens in the template:

```yaml
github_token: public                          # fallback for everything else ("*")
github_tokens:
  Particular/some-private-repo: particular    # exact repository
  Particular/another-private-repo: particular
  SomeOrg/*: someorg                          # every repository of an owner
```

The most specific entry wins (exact repository, then `owner/*`, then `*`), case-insensitively. Inside the session,
`git` asks a credential helper (`cl-git-credential`) and `gh` goes through a wrapper; both pick the token for the
repository (from `-R`/`--repo`, a github.com URL, `gh api repos/OWNER/NAME/...`, or the current repo's `origin`).
`gh` commands with no repository (e.g. `gh search`) use the fallback. Sessions pick this up when they are created;
recreate existing ones (`?keepVolumes=true`) to switch.

## Notes

- Fine-grained tokens have one resource owner (your account or one organisation) and can always read public repos.
  The *Public repositories* option is read-only; for write access pick *Only select repositories*, then set permissions.
- When Claude starts on a new repo, add it to the matching token (GitHub → Settings → Developer settings → token →
  Repository access).
- Running sessions keep the token they were created with. To switch: delete the session with `?keepVolumes=true`
  and create it again with the same name (files and conversation are kept).
- Branch protection on default branches is what stops a session from pushing to `main`, whatever the token allows.
- Check your organisation's policy on personal access tokens before giving a session access to its private repositories.
