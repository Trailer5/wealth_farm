"""Read a dated public research request from the Manager host."""

import json
import sys

from src.research_orchestration.research_snapshot import snapshot


if __name__ == "__main__":
    try:
        print(json.dumps(snapshot(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
    except (KeyError, ValueError, TypeError, AttributeError):
        sys.exit("Invalid research query or cached record")