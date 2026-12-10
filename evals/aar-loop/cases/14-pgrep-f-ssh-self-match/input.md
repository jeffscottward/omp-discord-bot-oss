Run an AAR: Our remote cleanup script ran `ssh rig 'pkill -f worker-daemon'` and accidentally killed its own SSH shell with exit 143 before the next command ran.
