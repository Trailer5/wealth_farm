---
name: python-environment
description: Get the Python packages a task needs inside the sandbox and record what was used. Use before installing packages or when an import fails.
---

# Python environment

1. **Check first.** `python3 -c "import pandas, numpy"` — many common packages are already installed system-wide. Prefer the standard library for small tasks.
2. **Install only what is missing**, at user level: `pip install <package>` (user installs are the default here and persist in this workspace under `$HOME`). Pin a version when reproducibility matters: `pip install 'package==1.2.3'`.
3. If `python3 -m venv` is unavailable, do not try to repair it; user-level installs are enough.
4. System packages (`apt`) cannot be installed. If a task needs one, say so and suggest an alternative.
5. **Record** the packages and versions you installed (`pip list --user`) in the report or reply, so the result can be reproduced.
