import re
from pathlib import Path


legacy = r"['\"`](?:question|needs-human)['\"`]"
field = r"\b(?:blockedBy|blocked_by)\b['\"`\]]*"
stored_blocker = re.compile(
    rf"{field}\s*(?:={{1,3}}|!==?|<>|:|\?\?=|\|\|=)\s*{legacy}"
    rf"|{legacy}\s*(?:={{1,3}}|!==?|<>)\s*(?:\w+\??\.)*{field}"
    rf"|{field}\s+(?i:IN|NOT IN)\s*\([^)]*{legacy}"
    rf"|\btype\s+NeoTodoBlocker\s*=\s*[\s|]*{legacy}"
    rf"|\btype\s+NeoTodoBlocker\s*=\s*(?:\s*\|?\s*['\"][\w-]+['\"])+\s*\|\s*{legacy}"
    rf"|{field}\s*:\s*z\s*\.\s*enum\s*\(\s*\[[^\]]*{legacy}"
)
schema = Path('packages/daemon/src/storage/schema')
count = 0
for source in sorted(Path('packages').glob('*/src/**/*')):
    if (
        source.suffix not in {'.ts', '.tsx', '.js', '.jsx', '.sql'}
        or source.is_relative_to(schema)
        or {'__tests__', 'tests', '__fixtures__'}.intersection(source.parts)
        or re.search(r'\.(test|spec)\.', source.name)
    ):
        continue
    content = source.read_text()
    for match in stored_blocker.finditer(content):
        line = content.count('\n', 0, match.start()) + 1
        print(f'{source}:{line}: {match.group().splitlines()[0]}')
        count += 1

print(f'Legacy stored blocker references: {count}')
raise SystemExit(int(count != 0))
