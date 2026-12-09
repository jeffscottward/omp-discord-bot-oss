#!/usr/bin/env bash
# Prepare hold-music clips for voice calls (owner playlist, personal use). For each chosen video:
# resolve the audio URL with yt-dlp, cut a 10-minute clip with ffmpeg (HTTP range seek), lower the
# volume, and encode 48 kHz stereo Ogg Opus into $STATE/hold-music/ready/. Re-run to refresh.
set -uo pipefail
PLAYLIST="https://www.youtube.com/playlist?list=PLxLnSvDPIqkIFsDF5ImXeTx9vl9F0Y7ei"
DIR="${OMP_BOT_STATE_DIR:-$HOME/.local/share/omp-discord-bot}/hold-music"
READY="$DIR/ready"
mkdir -p "$READY"
# Music-style entries only (gameplay, talks and long sleep-noise videos are skipped).
PICK='Cowboy Bebop|Playstation 1 nostalgia|Rainy Jazz Cafe|Severance'
yt-dlp -q --no-warnings --flat-playlist --print "%(id)s|%(duration)s|%(title)s" "$PLAYLIST" > "$DIR/list.txt"
grep -E "$PICK" "$DIR/list.txt" | while IFS='|' read -r id dur title; do
  out="$READY/$id.ogg"
  [ -s "$out" ] && continue
  start=$(( dur > 1800 ? 600 : 60 ))
  url=$(yt-dlp -q --no-warnings -f bestaudio -g "https://youtu.be/$id" 2>/dev/null | head -1)
  [ -n "$url" ] || { echo "skip $id (no url)"; continue; }
  if ffmpeg -loglevel error -y -ss "$start" -t 600 -i "$url" -vn -af "volume=0.3" -c:a libopus -ar 48000 -ac 2 -b:a 64k -frame_duration 20 "$DIR/$id.part.ogg" </dev/null; then
    mv "$DIR/$id.part.ogg" "$out" && echo "ok $id $title"
  else
    rm -f "$DIR/$id.part.ogg"; echo "fail $id"
  fi
done
ls -la "$READY"
