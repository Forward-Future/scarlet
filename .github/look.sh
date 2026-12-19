export LEFT_FILE="$(cygpath -w "$PWD")\\left.txt"
for round in 1 2; do
  : > left.txt
  pnpm -r --no-bail --workspace-concurrency=2 --filter "!@scarlet/server" test > round.txt 2>&1; echo "ROUND $round ended $?"
  grep -vE "gone after" left.txt | cut -c1-900
  echo "LEFT gone after, sorted: $(grep "gone after" left.txt | sed 's/.*after //' | sort -n | tr '\n' ' ')"
  grep -E "none of its Chrome behind|Tests  | FAIL |AssertionError" round.txt | cut -c1-300
done
exit 0
