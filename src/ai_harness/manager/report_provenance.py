"""Read one Owner report projection request from the Manager host."""

import json
import sys
from pathlib import Path

from src.research_orchestration.report_provenance import report_judgements


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(report_judgements(Path(request["database"]), request["user"], request["report"])))