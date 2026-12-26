#!/usr/bin/bash
set -eu
export LC_ALL=C
inputChunkBytes=4096
checkIntervalSeconds=0.01
cd "$1"
/usr/bin/stty raw -echo
: >received
: >ready

for ((batch = 0; ; batch++)); do
  file="output-$batch.bin"
  while [[ ! -f "$file" ]]; do
    keys=
    IFS= read -r -N "$inputChunkBytes" -t "$checkIntervalSeconds" keys || :
    if [[ -n "$keys" ]]; then
      printf '%s' "$keys" >>received
    fi
  done

  # Bash variables cannot hold NUL. Emit each delimiter before reading the rest.
  while IFS= read -r -d '' data; do
    printf '%s\0' "$data"
  done <"$file"
  printf '%s' "$data"
done
