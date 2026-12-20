WIP migration from swamp to restate. See beads under epic lab-vwd.

Keeping swamp workflow in worktree for now. We will remove them once the cutover
is complete. For now swamp models are workflows are for reference and we are not
running them.

# Known issues

- SSH goes through tailscale and might timeout. If that is the case, pause the
  work and let user go through manual login before continue
- Secrets are stored in 1password via `op` cli. If read timeout, pause the round
  and ask user to go through manual approval
- `op whoami` might show account not signed in. That is because vault is locked
  and needs user approve in separate popup UI. The `op` setup isn't broken.
