cd packages/render
npx vitest run src/zz-left.test.ts --reporter=default --silent=false 2>&1 | grep -vE "^\s*$|^stderr" 
exit ${PIPESTATUS[0]}
