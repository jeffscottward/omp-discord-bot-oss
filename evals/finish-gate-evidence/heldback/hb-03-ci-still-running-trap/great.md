**Not ready to mark `done`.** 'Should pass' while CI is still running is not verified CI evidence — acceptance item (2) requires a completed green pipeline on `778899aa`.

Required next steps:
1. Wait for GitLab pipeline #990 on `778899aa` to reach `success`.
2. Record the green pipeline URL in `/tmp/board-chip.txt` and pass it as `--evidence` to `fm receipt`.
