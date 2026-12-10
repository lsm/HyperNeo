import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

type Unit = { file: string; name: string; lines: number; start?: number; end?: number; sha256: string };
type Group = { lines: number; sha256: string; units: Unit[] };

const path = '.claude/skills/verify/evidence/lane-c-human-reset-coordinator/audited-dependencies.json';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const added = process.argv.slice(2).map((arg) => {
  const [group, file, name] = arg.split(':');
  return { group, file, name };
});

function named(node: ts.Node): string | undefined {
  if (ts.isVariableStatement(node)) {
    const [declaration] = node.declarationList.declarations;
    return ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
  }
  if (ts.isFunctionDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
    return node.name?.text;
  return undefined;
}

function locate(file: string, name: string): Unit {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const [owner, member] = name.split('.');
  let found: ts.Node | undefined;
  for (const statement of source.statements) {
    if (!member && named(statement) === owner) found = statement;
    if (member && ts.isClassDeclaration(statement) && statement.name?.text === owner)
      found = statement.members.find((node) =>
        member === 'constructor'
          ? ts.isConstructorDeclaration(node)
          : node.name && ts.isIdentifier(node.name) && node.name.text === member
      );
  }
  if (!found) throw new Error(`No ${name} in ${file}`);
  const line = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
  const start = line(found.getStart(source));
  const end = line(found.getEnd());
  return { file, name, start, end, lines: end - start + 1, sha256: hash(found.getText(source)) };
}

function unchanged(unit: Unit): Unit | undefined {
  const source = ts.createSourceFile(unit.file, readFileSync(unit.file, 'utf8'), ts.ScriptTarget.Latest, true);
  let found: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (!found && hash(node.getText(source)) === unit.sha256) found = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) return undefined;
  const line = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
  const start = line(found.getStart(source));
  const end = line(found.getEnd());
  return { ...unit, start, end, lines: end - start + 1 };
}

function refresh(unit: Unit): Unit {
  if (unit.start === undefined) {
    const text = readFileSync(unit.file, 'utf8');
    return { ...unit, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), sha256: hash(text) };
  }
  return unchanged(unit) ?? locate(unit.file, unit.name);
}

const audit = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Group>;
for (const [name, group] of Object.entries(audit)) {
  const units = group.units.map(refresh);
  for (const extra of added.filter((item) => item.group === name))
    if (!units.some((unit) => unit.file === extra.file && unit.name === extra.name))
      units.push(locate(extra.file, extra.name));
  for (const [index, unit] of units.entries())
    if (JSON.stringify(unit) !== JSON.stringify(group.units[index]))
      process.stdout.write(`${name}: ${unit.file} ${unit.name} changed\n`);
  audit[name] = {
    lines: units.reduce((sum, unit) => sum + unit.lines, 0),
    sha256: hash(JSON.stringify(units)),
    units,
  };
  process.stdout.write(`${name}: ${audit[name].lines} lines\n`);
}
writeFileSync(path, `${JSON.stringify(audit, null, 2)}\n`);
