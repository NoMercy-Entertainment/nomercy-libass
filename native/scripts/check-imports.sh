#!/usr/bin/env bash
# Read library dependencies and imported symbols on stdin.
set -euo pipefail
export LC_ALL=C
member="${1:?missing member name}"

awk -v member="$member" '
    tolower($0) ~ /fontconfig|coretext|directwrite|(^|[^[:alnum:]])(lib)?dwrite/ ||
    /(^|[^[:alnum:]])(Fc[A-Z]|k?CT[A-Z])/ {
        print "FAIL native/no-system-provider-built-in " member ": " $0 > "/dev/stderr"
        failed = 1
    }
    END { exit failed }
'
echo "PASS native/no-system-provider-built-in $member"
