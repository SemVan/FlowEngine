"""Build the FlowEngine desktop bundle for the current platform."""

from __future__ import annotations

import argparse
import subprocess
import sys
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parent.parent
APP_NAME = "FlowEngine"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist" / APP_NAME,
                        help="new directory for the built application")
    args = parser.parse_args()
    output = args.output_dir.expanduser().resolve()
    if output.exists():
        parser.error(f"Output directory already exists: {output}")
    if (find_spec("PyInstaller") is None or find_spec("PySide6") is None
            or find_spec("PySide6.QtWebEngineWidgets") is None):
        parser.error('Install the desktop and build dependencies with: python -m pip install -e ".[desktop]" PyInstaller')

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".flowengine-build-", dir=output.parent) as temp:
        work = Path(temp)
        dist = work / "dist"
        command = [
            sys.executable, "-m", "PyInstaller", "--onedir", "--name", APP_NAME,
            "--paths", str(ROOT), "--distpath", str(dist), "--workpath", str(work / "work"),
            "--specpath", str(work), "--collect-submodules", "uvicorn",
            "--add-data", f"{ROOT / 'config'}:config", "--add-data", f"{ROOT / 'web'}:web",
            "--exclude-module", "IPython", "--exclude-module", "matplotlib", "--exclude-module", "tkinter",
        ]
        if sys.platform == "win32":
            command.append("--windowed")
        command.append(str(ROOT / "flowengine" / "desktop.py"))
        subprocess.run(command, cwd=ROOT, check=True)
        (dist / APP_NAME).rename(output)

    executable = output / (f"{APP_NAME}.exe" if sys.platform == "win32" else APP_NAME)
    print(executable)


if __name__ == "__main__":
    main()
