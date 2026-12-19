F="$RUNNER_TEMP/ffmpeg/ffmpeg.exe"; [ -f "$F" ] || F=$(command -v ffmpeg); "$F" -version | head -1
WF=$(cygpath -w "$F")
echo "== alone"; node .github/blurloop.mjs .github/blur "$WF" 240 2 blur-false,blur-true
echo "== many at once"; node .github/blurloop.mjs .github/blur "$WF" 420 10 blur-false,blur-true,zoomin-false,whip-false
echo "== all kinds"; node .github/blurloop.mjs .github/blur "$WF" 300 8 all
exit 0
