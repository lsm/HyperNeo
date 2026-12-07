import subprocess
import sys
import tempfile
from pathlib import Path


checker = Path(__file__).with_name('legacy-card-blockers.py').resolve()
with tempfile.TemporaryDirectory() as directory:
    packages = Path(directory) / 'packages/daemon/src'
    lib = packages / 'lib'
    schema = packages / 'storage/schema'
    lib.mkdir(parents=True)
    schema.mkdir(parents=True)
    writes = '''
store.exec("UPDATE neo_todos SET blocked_by = 'question'");
store.exec("SELECT id FROM neo_todos WHERE blocked_by <> 'needs-human'");
'''
    (schema / 'historical.ts').write_text(writes)
    (lib / 'report.ts').write_text("const parsed = { kind: 'needs-human' };\n")
    command = [sys.executable, str(checker)]
    clean = subprocess.run(command, cwd=directory, text=True, capture_output=True)
    assert clean.returncode == 0, clean.stdout + clean.stderr
    (lib / 'queries.ts').write_text(writes)
    violations = subprocess.run(command, cwd=directory, text=True, capture_output=True)
    assert violations.returncode == 1, violations.stdout + violations.stderr
    assert 'Legacy stored blocker references: 2' in violations.stdout, violations.stdout
    print(violations.stdout, end='')
