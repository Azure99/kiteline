#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/bin
export LC_ALL=C.UTF-8
export CONFIG_SITE=/etc/config.site
export CFLAGS='-O2 -g0'
export LDFLAGS='-Wl,--no-insert-timestamp'
unset BASH_ENV ENV CDPATH
inputs=$(cygpath -u "$1")
output=$(cygpath -u "$2")
scratch=$(cygpath -u "$4")
mkdir -p "$scratch/source" "$output/terminfo"
cd "$scratch/source"
tar -xf "$inputs/tmux.tar.gz" --strip-components=1
while IFS= read -r file || [ -n "$file" ]; do
  patch --fuzz=0 -p1 -i "$inputs/native/tmux/$file"
done < "$inputs/native/tmux/series"
patch --fuzz=0 -p1 -i "$inputs/native/tmux/cygwin-outfd.patch"
./configure --disable-sixel --prefix=/usr/local
make -j2
cp tmux.exe "$output/tmux.exe"
gcc $CFLAGS $LDFLAGS "$inputs/native/terminal/pty-bridge.c" -lutil -o "$output/pty-bridge.exe"
cp COPYING "$output/tmux-LICENSE"
tic -x -o "$output/terminfo" "$inputs/native/tmux/tmux.terminfo"
./tmux.exe -V
bash "$inputs/scripts/build-windows-runtime.sh" "$1" "$2" "$3" "$4"
