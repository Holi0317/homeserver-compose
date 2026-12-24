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

# Writing remote commands

- Remote commands follow the GitHub Actions step model (`run:` / `env:`):
  argv mode (`string[]`) for one program with no shell; script mode
  (`{ script }`) takes a constant script whose parameters ride in
  `shell.env`, never interpolated into the script source. Scripts run
  through `bash --noprofile --norc -e -o pipefail` on a staged file by
  default: a failing command fails the script, and cleanup uses
  `trap … EXIT` rather than `rc=$?` dances. Secrets and bulk data go on
  stdin.
- See `design/remote-execution.md` for the transport rules and the full
  mapping.
