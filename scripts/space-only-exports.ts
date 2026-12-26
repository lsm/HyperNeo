import { join } from 'node:path';
import ts from 'typescript';

const sources = '{packages,scripts}/**/*.{ts,tsx}';
const excluded = /(^|\/)(node_modules|dist|tests|__tests__)\/|\.test\.ts$/;
const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;

export function spaceOnlyExports(root: string): string[] {
  const files = [...new Bun.Glob(sources).scanSync(root)]
    .filter((file) => !excluded.test(file))
    .map((file) => join(root, file));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    jsx: ts.JsxEmit.Preserve,
    types: ['bun'],
    typeRoots: [join(root, 'node_modules/@types')],
  });
  const checker = program.getTypeChecker();
  const own = new Set(files);
  const space = `${join(root, 'packages/space')}/`;
  const users = new Map<ts.Declaration, { space: boolean; other: boolean }>();

  const use = (symbol: ts.Symbol | undefined, file: string) => {
    if (!symbol) return;
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    for (const root of checker.getRootSymbols(target)) {
      for (const declaration of root.declarations ?? []) {
        const found = users.get(declaration) ?? { space: false, other: false };
        found[file.startsWith(space) ? 'space' : 'other'] = true;
        users.set(declaration, found);
      }
    }
  };

  const referenced = (node: ts.Identifier | ts.PrivateIdentifier): ts.Symbol | undefined => {
    const parent = node.parent;
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(parent);
    }
    if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)) {
      if ((parent.propertyName ?? parent.name) === node) {
        return checker.getTypeAtLocation(parent.parent).getProperty(node.text);
      }
    }
    const declares =
      (parent as ts.NamedDeclaration).name === node && !ts.isPropertyAccessExpression(parent);
    return declares ? undefined : checker.getSymbolAtLocation(node);
  };

  const walk = (node: ts.Node, file: string) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) use(referenced(node), file);
    ts.forEachChild(node, (child) => walk(child, file));
  };

  const checked = program.getSourceFiles().filter((file) => own.has(file.fileName));
  for (const file of checked) walk(file, file.fileName);

  const spaceOnly = (declaration: ts.Declaration) => {
    const found = users.get(declaration);
    return !!found && found.space && !found.other;
  };
  const daemon = `${join(root, 'packages/daemon/src')}/`;
  const result: string[] = [];
  for (const file of checked.filter((source) => source.fileName.startsWith(daemon))) {
    const module = checker.getSymbolAtLocation(file);
    if (!module) continue;
    const path = file.fileName.slice(root.length + 1);
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declarations = symbol.declarations ?? [];
      const [first] = declarations;
      if (first?.getSourceFile() !== file) continue;
      if (declarations.some(spaceOnly) && !declarations.some((item) => users.get(item)?.other)) {
        result.push(`${path} ${exported.name}`);
      }
      if (!ts.isClassDeclaration(first)) continue;
      for (const member of first.members) {
        if (!member.name || ts.getCombinedModifierFlags(member) & hidden) continue;
        if (spaceOnly(member)) result.push(`${path} ${exported.name}.${member.name.getText()}`);
      }
    }
  }
  return result.sort();
}
