import { posix, resolve } from 'node:path';
import ts from 'typescript';
import { unwrapPipelineExpression as unwrap } from './pipeline-route-resolver.ts';

type FunctionBody = ts.SignatureDeclaration & { body: ts.ConciseBody };
type PureCall = { file: string; name: string; tests: string[] };
type Stage = { kind: 'pure' | 'effect'; functions: PureCall[] };

export function functionBody(node: ts.Node | undefined): FunctionBody | undefined {
  return node && ts.isFunctionLike(node) && 'body' in node && node.body
    ? (node as FunctionBody)
    : undefined;
}

export function pipelineSourceLabel(node: ts.Node): string {
  for (let owner: ts.Node | undefined = node; owner; owner = owner.parent) {
    if (ts.isSourceFile(owner)) return '<module>';
    if (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner)) {
      return owner.name.getText();
    }
    const fn = functionBody(owner);
    if (fn) return fn.name?.getText() ?? '<callback>';
  }
  return '<module>';
}

function visit(node: ts.Node, inspect: (node: ts.Node) => void) {
  inspect(node);
  ts.forEachChild(node, (child) => visit(child, inspect));
}

const intrinsicFunctions =
  /^(Boolean|Number|String|BigInt|parseInt|parseFloat|isNaN|isFinite|encodeURIComponent|decodeURIComponent)$/;
const intrinsicMethods =
  /^(at|charAt|concat|endsWith|every|filter|find|findIndex|flat|flatMap|includes|indexOf|join|lastIndexOf|map|match|reduce|repeat|replace|slice|some|split|startsWith|trim|trimEnd|trimStart|toLowerCase|toUpperCase)$/;
const callbackMethods = /^(every|filter|find|findIndex|flatMap|map|reduce|some)$/;
export const isTestSource = (file: string) => /\.(test|spec)\.tsx?$/.test(file);

export function createPipelineSourceReader(sources: ReadonlyMap<string, string>) {
  const path = (file: string) => posix.resolve('/', file);
  const zod = resolve('packages/daemon/node_modules/zod');
  const options: ts.CompilerOptions = {
    types: [],
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    preserveSymlinks: true,
    paths: {
      '@hyperneo/shared/*': ['/packages/shared/src/*'],
      zod: [`${zod}/index.d.ts`],
    },
  };
  const sourceNames = [...sources.keys()].map(path);
  const host = ts.createCompilerHost(options);
  const originalRead = host.readFile;
  const library = posix.dirname(host.getDefaultLibFileName(options));
  const isLibrary = (file: string) =>
    posix.dirname(file) === library && /^lib\..*\.d\.ts$/.test(posix.basename(file));
  host.getCurrentDirectory = () => '/';
  delete host.directoryExists;
  host.readFile = (file) =>
    sources.get(path(file).slice(1)) ??
    (isLibrary(file) || file.startsWith(`${zod}/`) ? originalRead(file) : undefined);
  host.fileExists = (file) => host.readFile(file) !== undefined;
  host.getSourceFile = (file, target) => {
    const source = host.readFile(file);
    return source === undefined ? undefined : ts.createSourceFile(file, source, target, true);
  };
  const program = ts.createProgram(sourceNames, options, host);
  const checker = program.getTypeChecker();

  function declaration(node: ts.Node, follow = true) {
    const symbol = checker.getSymbolAtLocation(node);
    return (
      symbol && follow && symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol
    )?.declarations?.[0];
  }

  function resolveFunction(expression: ts.Expression): FunctionBody | undefined {
    const value = unwrap(expression);
    return functionBody(value) ?? functionFromDeclaration(declaration(value));
  }

  function functionFromDeclaration(target: ts.Declaration | undefined): FunctionBody | undefined {
    return (
      functionBody(target) ??
      (target && ts.isVariableDeclaration(target) && target.parent.flags & ts.NodeFlags.Const
        ? functionBody(target.initializer)
        : undefined)
    );
  }

  function importFrom(node: ts.Node | undefined, name: string): boolean {
    for (let parent = node; parent; parent = parent.parent) {
      if (ts.isImportDeclaration(parent)) {
        return ts.isStringLiteral(parent.moduleSpecifier) && parent.moduleSpecifier.text === name;
      }
    }
    return false;
  }

  return {
    path,
    program,
    checker,
    declaration,
    resolveFunction,
    functionFromDeclaration,
    importFrom,
    isLibrary,
  };
}

export function describeSourceStages(
  sources: ReadonlyMap<string, string>,
  module: string,
  exported: string
): Stage[] {
  const {
    path,
    program,
    checker,
    declaration,
    resolveFunction,
    functionFromDeclaration,
    importFrom,
    isLibrary,
  } = createPipelineSourceReader(sources);

  function isSchema(expression: ts.Expression): boolean {
    const target = declaration(expression);
    if (!target || !ts.isVariableDeclaration(target) || !target.initializer) return false;
    let root = unwrap(target.initializer);
    while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)) {
      root = root.expression.expression;
    }
    return importFrom(declaration(root, false), 'zod');
  }

  function fromLibrary(node: ts.Node): boolean {
    const target = declaration(node);
    return !!target && isLibrary(target.getSourceFile().fileName);
  }

  function pureCall(call: ts.CallExpression, ancestors: Set<FunctionBody>): boolean {
    const callee = unwrap(call.expression);
    const fn = resolveFunction(callee);
    if (fn) return pure(fn, ancestors);
    if (ts.isIdentifier(callee)) return intrinsicFunctions.test(callee.text) && fromLibrary(callee);
    if (!ts.isPropertyAccessExpression(callee)) return false;
    const { expression: receiver, name } = callee;
    if (name.text === 'safeParse') return isSchema(receiver);
    if (!fromLibrary(callee)) return false;
    if (ts.isIdentifier(receiver) && receiver.text === 'Math') return name.text !== 'random';
    if (name.text === 'test')
      return ts.isRegularExpressionLiteral(receiver) && !/\/[a-z]*[gy][a-z]*$/.test(receiver.text);
    if (name.text === 'get' || name.text === 'set') {
      const binding = declaration(receiver);
      if (
        !binding ||
        !ts.isVariableDeclaration(binding) ||
        !binding.initializer ||
        !ts.isNewExpression(binding.initializer) ||
        !fromLibrary(binding.initializer.expression) ||
        binding.initializer.expression.getText() !== 'WeakMap' ||
        !ts.isVariableStatement(binding.parent.parent) ||
        ts.getCombinedModifierFlags(binding) & ts.ModifierFlags.Export
      )
        return false;
      let reads = name.text === 'get';
      if (!reads)
        visit([...ancestors].at(-1)!.body, (node) => {
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'get' &&
            declaration(node.expression.expression) === binding
          )
            reads = true;
        });
      return reads;
    }
    if (/^(push|unshift)$/.test(name.text) && ts.isIdentifier(receiver)) {
      const binding = declaration(receiver);
      if (!binding || !ts.isVariableDeclaration(binding) || !binding.initializer) return false;
      const initializer = unwrap(binding.initializer);
      return (
        localBinding(receiver, [...ancestors].at(-1)!) && ts.isArrayLiteralExpression(initializer)
      );
    }
    const callback = name.text === 'replace' ? call.arguments[1] : call.arguments[0];
    if (callback && (callbackMethods.test(name.text) || name.text === 'replace')) {
      if (
        name.text === 'replace' &&
        checker.getTypeAtLocation(callback).flags & ts.TypeFlags.StringLike
      )
        return true;
      const fn = resolveFunction(callback);
      return fn
        ? pure(fn, ancestors)
        : ts.isIdentifier(callback) &&
            intrinsicFunctions.test(callback.text) &&
            fromLibrary(callback);
    }
    return intrinsicMethods.test(name.text);
  }

  function localBinding(node: ts.Node, fn: FunctionBody): boolean {
    const binding = declaration(node);
    if (!binding || !ts.isVariableDeclaration(binding)) return false;
    let parent: ts.Node = binding.parent;
    while (parent && !ts.isFunctionLike(parent)) parent = parent.parent;
    return parent === fn;
  }

  const purity = new Map<FunctionBody, boolean>();
  function pure(fn: FunctionBody, ancestors = new Set<FunctionBody>()): boolean {
    const cached = purity.get(fn);
    if (cached !== undefined) return cached;
    if (ancestors.has(fn) || ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async) return false;
    const chain = new Set([...ancestors, fn]);
    function effect(node: ts.Node): true | undefined {
      if (ts.isCallExpression(node) && !pureCall(node, chain)) return true;
      if (
        ts.isAwaitExpression(node) ||
        ts.isNewExpression(node) ||
        ts.isDeleteExpression(node) ||
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          (!ts.isIdentifier(node.left) || !localBinding(node.left, fn))) ||
        ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken ||
            node.operator === ts.SyntaxKind.MinusMinusToken) &&
          (!ts.isIdentifier(node.operand) || !localBinding(node.operand, fn))) ||
        (ts.isIdentifier(node) &&
          /^(process|Bun|document|window|globalThis|localStorage|sessionStorage)$/.test(
            node.text
          ) &&
          (!declaration(node) || fromLibrary(node)))
      )
        return true;
      return ts.forEachChild(node, effect);
    }
    const result = !effect(fn.body);
    purity.set(fn, result);
    return result;
  }

  const file = program.getSourceFile(path(module));
  const symbol = file && checker.getSymbolAtLocation(file);
  const binding =
    symbol && checker.getExportsOfModule(symbol).find((entry) => entry.name === exported);
  const runner =
    binding &&
    (binding.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : binding)
      .valueDeclaration;
  if (!runner || !ts.isVariableDeclaration(runner) || !runner.initializer) return [];

  const stages: ts.Expression[] = [];
  let node = unwrap(runner.initializer);
  while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const stage = node.arguments[0];
    if (
      node.expression.name.text === 'pipe' &&
      stage &&
      !(ts.isStringLiteral(stage) && ['input', 'error'].includes(stage.text))
    ) {
      stages.unshift(stage);
    }
    node = unwrap(node.expression.expression);
  }
  if (
    !ts.isCallExpression(node) ||
    !ts.isCallExpression(node.expression) ||
    !importFrom(declaration(node.expression.expression, false), 'superpipe')
  )
    return [];

  const configuration = node.expression.arguments[0];
  const matched = new Map<FunctionBody, PureCall>();
  const rows = stages.map((stage) => {
    const property =
      ts.isStringLiteral(stage) && configuration && ts.isObjectLiteralExpression(configuration)
        ? configuration.properties.find(
            (item) => item.name?.getText() === stage.text.replace(/^[!?]/, '')
          )
        : undefined;
    const expression = property && ts.isPropertyAssignment(property) ? property.initializer : stage;
    const fn =
      property && ts.isShorthandPropertyAssignment(property)
        ? functionFromDeclaration(
            checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration
          )
        : resolveFunction(expression);
    const functions = new Map<FunctionBody, PureCall>();
    if (fn)
      visit(fn.body, (child) => {
        if (!ts.isCallExpression(child)) return;
        const target = resolveFunction(child.expression);
        if (!target || !pure(target)) return;
        const owner = ts.isVariableDeclaration(target.parent) ? target.parent : target;
        const name = owner.name;
        if (!name || !ts.isIdentifier(name)) return;
        const details = matched.get(target) ?? {
          file: target.getSourceFile().fileName.slice(1),
          name: name.text,
          tests: [],
        };
        matched.set(target, details);
        functions.set(target, details);
      });
    const kind: Stage['kind'] = fn && pure(fn) ? 'pure' : 'effect';
    return { kind, functions: [...functions.values()] };
  });
  if (matched.size)
    for (const test of [...program.getSourceFiles()].sort((a, b) =>
      a.fileName.localeCompare(b.fileName)
    )) {
      if (!isTestSource(test.fileName)) continue;
      visit(test, (node) => {
        if (!ts.isCallExpression(node)) return;
        const target = resolveFunction(node.expression);
        const details = target && matched.get(target);
        const path = test.fileName.slice(1);
        if (details && details.tests.at(-1) !== path) details.tests.push(path);
      });
    }
  return rows;
}
