#!/bin/sh
# bitdiff.sh — compare two hex values and report the exact bit differences.
# Use this to VERIFY any "single-bit flip" / bit-position claim instead of
# eyeballing hex (which is error-prone).
#
# Usage:
#   sh bitdiff.sh <hexA> <hexB>
#   sh bitdiff.sh 0xffff8805bb5204d8 0xffff8885bb5204dc
#
# Prints: XOR (hex), popcount (number of differing bits), and the index of
# each differing bit (0 = LSB, bit N has value 2^N). A single-bit flip is
# popcount == 1.
#
# Bit numbering: the nibble at hex digit D (counting from the RIGHT, 0-based)
# covers bits [4*D .. 4*D+3].
#
# IMPORTANT: this works per-nibble on the hex strings and NEVER converts the
# whole value to a number, so it is exact for full 64-bit (and wider) addresses.
# Converting the whole value via awk/double would silently drop low bits above
# 2^53 — do not do that. Pure POSIX sh + awk (small-integer only); no bashisms.

set -eu

A="${1:?usage: bitdiff.sh <hexA> <hexB>}"
B="${2:?usage: bitdiff.sh <hexA> <hexB>}"

# Strip optional 0x/0X prefixes and lowercase.
A=$(printf '%s' "$A" | sed -E 's/^0[xX]//' | tr 'A-F' 'a-f')
B=$(printf '%s' "$B" | sed -E 's/^0[xX]//' | tr 'A-F' 'a-f')

awk -v a="$A" -v b="$B" '
function hexval(c) {
    if (c >= "0" && c <= "9") return c + 0
    if (c >= "a" && c <= "f") return index("abcdef", c) + 9
    print "bad hex digit: " c > "/dev/stderr"; exit 2
}
BEGIN {
    la = length(a); lb = length(b)
    n = (la > lb) ? la : lb           # right-align by padding shorter with 0
    pc = 0; bits = ""; xhex = ""
    for (d = 0; d < n; d++) {          # d = digit index from the RIGHT
        ca = (d < la) ? substr(a, la - d, 1) : "0"
        cb = (d < lb) ? substr(b, lb - d, 1) : "0"
        va = hexval(ca); vb = hexval(cb)
        # xor the two nibble values (0..15) bit by bit
        xv = 0
        for (k = 0; k < 4; k++) {
            ba = int(va / (2 ^ k)) % 2
            bb = int(vb / (2 ^ k)) % 2
            if (ba != bb) {
                pc++
                idx = 4 * d + k
                bits = (bits == "") ? idx : idx " " bits   # ascending order
                xv += 2 ^ k
            }
        }
        # build XOR hex string (most-significant digit first)
        xhex = sprintf("%x", xv) xhex
    }
    sub(/^0+/, "", xhex); if (xhex == "") xhex = "0"
    printf "A        = 0x%s\n", a
    printf "B        = 0x%s\n", b
    printf "XOR      = 0x%s\n", xhex
    printf "popcount = %d differing bit(s)\n", pc
    if (pc == 0)      printf "result   = identical\n"
    else if (pc == 1) printf "result   = SINGLE-BIT flip at bit %s (value 2^%s)\n", bits, bits
    else              printf "result   = differing bits: %s\n", bits
}
'
