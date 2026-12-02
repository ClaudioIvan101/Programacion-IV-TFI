#!/bin/sh

status=0
run() {
  printf '\n--- %s ---\n' "$1"
  shift
  "$@" || status=1
}

run Django sh -ec 'cd python && python -B -m unittest discover -s tests -v && python -B -m django check --settings=backend.settings'
run Contratos python -B -m unittest discover -s contracts/tests -v
run Frontend sh -ec 'cd frontend && node --test'
run Factory python -B -m unittest discover -s factory/tests -v
run "Smoke T4" node express/scripts/smoke-t4.mjs
exit "$status"
