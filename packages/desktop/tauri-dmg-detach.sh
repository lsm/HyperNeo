#!/bin/bash

hdiutil() {
    local image="${DMG_TEMP_NAME:-}"
    # Tauri sets DEV_NAME from the attach of this process's writable image.
    if [[ "${0##*/}" != bundle_dmg.sh || $# != 2 || "$1" != detach ||
          "$2" != "${DEV_NAME:-}" || "${image##*/}" != "rw.$$".*.dmg || ! -f "$image" ]]; then
        if [[ "${1:-}" == detach ]]; then
            printf 'Skipping detach retries: request does not match the Tauri temporary image\n' >&2
        fi
        command hdiutil "$@"
        return
    fi

    local delay status
    for delay in 0 2 4; do
        if (( delay > 0 )); then
            sleep "$delay"
        fi
        if command hdiutil detach "$2"; then
            return 0
        else
            status=$?
        fi
        if (( status != 16 )); then
            return "$status"
        fi
    done

    printf 'Temporary disk image still busy; forcing detach of %s\n' "$2" >&2
    command hdiutil detach -force "$2"
}
