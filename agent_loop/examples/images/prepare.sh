#!/bin/sh
set -eu

if [ "$#" -ne 2 ] || [ "$(id -u)" -ne 0 ]; then
    echo 'Usage (root): prepare.sh /absolute/oci-layout:tag /absolute/new-image-directory' >&2
    exit 2
fi

case "$2" in
    /*) ;;
    *) exit 2 ;;
esac
umask 077
stage=$(mktemp -d "$2.new.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
umoci unpack --image "$1" "$stage/bundle"
root="$stage/bundle/rootfs"
chown -hR --from=0 65534 "$root"
chown -hR --from=:0 :65534 "$root"
mv -Tn -- "$stage" "$2"
test ! -e "$stage"
trap - EXIT