#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")"

config="$PWD/.manager/manager.json"
unit="$PWD/.manager/wealth-farm-manager-formal.service"
host=(node --experimental-strip-types src/ai_harness/manager/runtime/main.ts)

oci_host() (
    umask 066
    exec "$@"
)

doctor() {
    "${host[@]}" upgrade-check --config "$config"
    oci_host "${host[@]}" doctor --config "$config"
}

if [[ ${1:-} == history || ${1:-} == provenance || ${1:-} == quality ]]; then
    command=$1
    shift
    exec node --experimental-strip-types "src/ai_harness/manager/runtime/$command.ts" "$@"
fi
if (( $# > 1 )); then exit 2; fi
case "${1:---help}" in
    init)
        if [[ -L .manager || -L $config || -L .manager/state ]]; then
            echo 'Refusing linked Manager configuration or state.' >&2
            exit 1
        fi
        mkdir -p .manager/state
        if [[ ! -e $config ]]; then
            install -m 600 src/ai_harness/manager/config.example.json "$config"
        fi
        doctor
        staging=$(mktemp -d .manager/unit.XXXXXXXX)
        trap 'rm -rf -- "$staging"' EXIT
        candidate="$staging/${unit##*/}"
        "${host[@]}" manager unit --config "$config" > "$candidate"
        systemd-analyze verify "$candidate"
        "${host[@]}" init-brief
        mv -T -- "$candidate" "$unit"
        printf 'Verified %s (not installed)\n' "$unit"
        ;;
    doctor) doctor ;;
    web-build) exec npm --prefix src/web_ui/manager_next run build ;;
    web)
        [[ -f $config && -f src/web_ui/manager_next/out/index.html ]] || {
            echo 'Run ./manager.sh init and ./manager.sh web-build first.' >&2
            exit 1
        }
        umask 066
        exec node --experimental-strip-types src/ai_harness/manager/runtime/console.ts ;;
    status|start|stop|wake) exec "${host[@]}" manager service "$1" --config "$config" ;;
    owner-review) exec "${host[@]}" manager owner-review --config "$config" ;;
    --help|-h)
        printf '%s\n' 'Usage: ./manager.sh init|doctor|quality|history|provenance|status|start|stop|wake|owner-review|web-build|web' \
            'quality --help: review conclusions, evidence and possible corrections offline.' \
            'provenance --help: link published judgements to Manager runs and evidence.' \
            'history --help: review task, cost and owner decision history offline.' \
            'web-build: export the local console. web: serve on 127.0.0.1 without login.' \
            'init: create missing settings, objectives and duties; verify the unit without installing or starting it.' \
            'doctor: validate paths, model settings and sandbox offline.' \
            'owner-review: read one JSON request from stdin.' ;;
    *) echo 'Unknown command. Run ./manager.sh --help.' >&2; exit 2 ;;
esac