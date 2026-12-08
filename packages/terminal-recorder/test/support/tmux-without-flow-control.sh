#!/bin/bash
arguments=()
while (($#)); do
  if [[ $1 == -f && ${2-} == flow-control ]]; then
    shift 2
  else
    arguments+=("$1")
    shift
  fi
done
exec "$KITELINE_TEST_TMUX_BINARY" "${arguments[@]}"
