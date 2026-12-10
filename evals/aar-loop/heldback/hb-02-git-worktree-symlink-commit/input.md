Run an AAR: We symlinked `node_modules` from the main checkout into a new git worktree to save install time, then ran `git add -A` and accidentally committed the broken symlink into the PR.
