#!/usr/bin/env bash
IFS= read -r value < "/proc/$1/winpid" || exit 2
printf '%s' "$value"
