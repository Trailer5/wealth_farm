#!/bin/sh
# extract_traces.sh — portable (POSIX sh) kernel-log triage extractor.
#
# Usage:
#   sh extract_traces.sh <logfile>
#   cat <logfile> | sh extract_traces.sh -
#
# Prints, per failure class, the matching lines with line numbers so an LLM (or
# human) can jump to the relevant block. Uses only grep/sed/awk — no bashisms,
# no Python — so it runs anywhere and ports across platforms.
#
# The patterns below are the single source of truth for triage. If you have to
# classify by hand (no shell available), apply these same regexes.

set -eu

IN="${1:-/dev/stdin}"
[ "$IN" = "-" ] && IN=/dev/stdin

emit() {
    # $1 = label, $2 = extended-regex
    hits=$(grep -nE "$2" "$IN" 2>/dev/null || true)
    if [ -n "$hits" ]; then
        printf '\n=== %s ===\n' "$1"
        printf '%s\n' "$hits"
    fi
}

printf '### kernel-issue-debug triage: %s ###\n' "$IN"

# --- Panic / Oops / BUG / fault ---------------------------------------------
emit "PANIC / OOPS / BUG / FAULT" \
'Kernel panic|Oops:|BUG:|general protection fault|unable to handle (kernel )?(NULL pointer|page fault)|stack protector|kernel BUG at'

# --- WARNING (WARN_ON) ------------------------------------------------------
emit "WARNING" \
'WARNING: CPU:|WARN_ON|------------\[ cut here \]------------'

# --- Faulting IP / registers ------------------------------------------------
emit "RIP / FAULT IP / CODE" \
'RIP:|^Code:|^PC is at|pc :|epc :'

# --- Call trace frames ------------------------------------------------------
emit "CALL TRACE" \
'Call Trace:|<IRQ>|<NMI>|<TASK>|^ \?? [a-zA-Z_][a-zA-Z0-9_]*\+0x'

# --- Soft / hard lockup -----------------------------------------------------
emit "LOCKUP (soft/hard) / watchdog" \
'soft lockup|hard LOCKUP|watchdog: BUG|NMI watchdog'

# --- RCU stall --------------------------------------------------------------
emit "RCU STALL" \
'rcu.*stall|rcu_sched|rcu_preempt.*detected|self-detected stall'

# --- Hung task --------------------------------------------------------------
emit "HUNG TASK (D state)" \
'hung_task|blocked for more than|task.*state:D'

# --- Lockdep ----------------------------------------------------------------
emit "LOCKDEP (deadlock)" \
'possible circular locking dependency|inconsistent .* usage|possible recursive locking|lockdep'

# --- OOM --------------------------------------------------------------------
emit "OUT OF MEMORY" \
'invoked oom-killer|Out of memory|oom-kill|Killed process|Mem-Info|memory cgroup out of memory'

# --- Hardware / MCE / EDAC --------------------------------------------------
emit "HARDWARE / MCE / EDAC" \
'Hardware Error|Machine [Cc]heck|mce:|MCE|EDAC|CE memory|UE memory|SMCA|IPID'

# --- BERT / APEI / GHES (firmware-first error records) ----------------------
# BERT = ACPI Boot Error Record Table (errors from the *previous* boot/crash).
# GHES = Generic Hardware Error Source (runtime firmware-first reports).
# These carry CPER sections (processor / memory / PCIe) parsed below.
emit "BERT / APEI / GHES (firmware error records)" \
'BERT:|Boot Error Record Table|Error records from previous boot|APEI|GHES|Generic Hardware Error Source|section_type:|section type:|error_type:|physical_address:|requestor_id:|aer_(uncor|cor)_status|synd:|fru_(text|id):|Generic Error Status Block'

# --- Kernel version / taint -------------------------------------------------
emit "KERNEL VERSION / TAINT" \
'Linux version|Tainted:|tainted'

printf '\n### end triage ###\n'
