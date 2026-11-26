"""Profile a CSV file: rows, columns, inferred types, empty values and samples (standard library only).

Usage: python3 profile_csv.py FILE [--delimiter ,] [--samples 3]
"""

import argparse
import csv
import sys


def infer(values):
    kinds = set()
    for value in values:
        try:
            int(value)
            kinds.add("integer")
            continue
        except ValueError:
            pass
        try:
            float(value)
            kinds.add("number")
            continue
        except ValueError:
            pass
        kinds.add("text")
    if not kinds:
        return "empty"
    if kinds <= {"integer"}:
        return "integer"
    if kinds <= {"integer", "number"}:
        return "number"
    return "text"


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("file")
    parser.add_argument("--delimiter", default=None)
    parser.add_argument("--samples", type=int, default=3)
    args = parser.parse_args()
    with open(args.file, newline="", encoding="utf-8", errors="replace") as handle:
        head = handle.read(65536)
        handle.seek(0)
        delimiter = args.delimiter or (csv.Sniffer().sniff(head, delimiters=",;\t|").delimiter if head else ",")
        rows = list(csv.reader(handle, delimiter=delimiter))
    if not rows:
        print("empty file")
        return 0
    header, body = rows[0], rows[1:]
    print(f"rows: {len(body)} (plus header), columns: {len(header)}, delimiter: {delimiter!r}")
    ragged = sum(1 for row in body if len(row) != len(header))
    if ragged:
        print(f"warning: {ragged} rows have a different number of fields than the header")
    for index, name in enumerate(header):
        column = [row[index].strip() for row in body if index < len(row)]
        present = [value for value in column if value != ""]
        distinct = len(set(present))
        samples = ", ".join(repr(value) for value in list(dict.fromkeys(present))[: args.samples])
        print(f"- {name or f'column {index + 1}'}: {infer(present)}, empty {len(column) - len(present)}, distinct {distinct}, e.g. {samples}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
