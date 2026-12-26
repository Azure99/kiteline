#!/bin/sh
set -eu

if [ "$#" -ne 4 ] || [ "$1" != --version ] || [ "$2" != __KITELINE_VERSION__ ] || [ "$3" != --platform ]; then
    echo 'The server release changed. Obtain a new upgrade command from the web app.' >&2
    exit 1
fi
if [ ! -t 0 ]; then
    echo 'Run this command in an interactive terminal or SSH session on the target device' >&2
    exit 1
fi

kiteline_install=$(__KITELINE_CURL__ __KITELINE_INSTALL_URL__)
exec sh -c "$kiteline_install" -- --server __KITELINE_ORIGIN__ --version "$2" --platform "$4" --upgrade
