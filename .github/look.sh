F="$RUNNER_TEMP/ffmpeg/ffmpeg.exe"; [ -f "$F" ] || F=$(command -v ffmpeg); "$F" -version | head -1
WF=$(cygpath -w "$F")
for round in 1 2 3; do
  echo "== old $round"; node .github/blurloop.mjs .github/blur "$WF" 100 10 blur-false,whip-false,zoomin-false,wipe-false | sed 's/^/OLD /'
  echo "== new $round"; node .github/blurloop.mjs .github/blur2 "$WF" 200 10 blur-false,whip-false,zoomin-false,wipe-false,dissolve-false,spin-false,zoomout-false,blur-true | sed 's/^/NEW /'
done
exit 0
