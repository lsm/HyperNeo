import { posix } from 'node:path';
import ts from 'typescript';

type SourceOf = (file: string) => string | undefined;
type ImportRef = { file: string; name: string };

export function valueImport(file: string, specifier: ts.ImportSpecifier): ImportRef | undefined {
  const clause = specifier.parent.parent;
  const { moduleSpecifier } = clause.parent;
  if (
    specifier.isTypeOnly ||
    clause.isTypeOnly ||
    !ts.isStringLiteral(moduleSpecifier) ||
    !/^\.\.?\/[^\\?#]+\.tsx?$/.test(moduleSpecifier.text)
  )
    return undefined;
  return {
    file: posix.normalize(posix.join(posix.dirname(file), moduleSpecifier.text)),
    name: (specifier.propertyName ?? specifier.name).text,
  };
}

const gatewayDirectory = 'packages/daemon/src/storage/db-gateway';
export const dbGatewayFile = `${gatewayDirectory}/db-gateway.ts`;

const registryFile = `${gatewayDirectory}/db-ops.ts`;
const workerFile = `${gatewayDirectory}/db-gateway-worker.ts`;

function importsModule(file: string, specifier: string, target: string): boolean {
  const daemon = 'packages/daemon/src/';
  const path = specifier.startsWith('.')
    ? posix.normalize(posix.join(posix.dirname(file), specifier))
    : specifier.startsWith('@hyperneo/daemon/')
      ? daemon + specifier.slice('@hyperneo/daemon/'.length)
      : file.startsWith(daemon) && specifier.startsWith('@/')
        ? daemon + specifier.slice(2)
        : undefined;
  if (!path) return false;
  return (
    path === target ||
    path === target.replace(/\.tsx?$/, '') ||
    path.replace(/\.jsx?$/, '.ts') === target
  );
}

function identifierUses(parsed: ts.SourceFile, name: string): ts.Identifier[] {
  const uses: ts.Identifier[] = [];
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === name) uses.push(node);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return uses;
}

function isRegistryLookup(parsed: ts.SourceFile, node: ts.Identifier, lazy: boolean): boolean {
  const access = node.parent;
  const call = access.parent;
  let value: ts.Node = call;
  if (lazy) {
    const load = call.parent;
    if (
      !ts.isCallExpression(load) ||
      load.expression !== call ||
      !load.questionDotToken ||
      load.arguments.length !== 0 ||
      !ts.isAwaitExpression(load.parent)
    )
      return false;
    value = load.parent;
    if (ts.isParenthesizedExpression(value.parent)) value = value.parent;
  }
  const fallback =
    ts.isBinaryExpression(value.parent) &&
    value.parent.left === value &&
    value.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
  const lookup = fallback ? value.parent : value;
  const binding = lookup.parent;
  if (
    !ts.isPropertyAccessExpression(access) ||
    access.expression !== node ||
    access.name.text !== 'get' ||
    !ts.isCallExpression(call) ||
    call.expression !== access ||
    !ts.isVariableDeclaration(binding) ||
    binding.initializer !== lookup ||
    !ts.isIdentifier(binding.name) ||
    (binding.parent.flags & ts.NodeFlags.Const) === 0
  )
    return false;
  let ran = false;
  const readsOnly = identifierUses(parsed, binding.name.text).every((use) => {
    const parent = use.parent;
    if (use === binding.name || (ts.isBindingElement(parent) && parent.propertyName === use))
      return true;
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken)
      return true;
    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== use) return false;
    const consumer = parent.parent;
    if (
      parent.name.text === 'run' &&
      ts.isCallExpression(consumer) &&
      consumer.expression === parent
    ) {
      ran = true;
      return true;
    }
    return (
      (parent.name.text === 'mode' || (lazy && parent.name.text === 'name')) &&
      ts.isBinaryExpression(consumer) &&
      consumer.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    );
  });
  return readsOnly && ran;
}

function ignoredImport(node: ts.Statement, file: string, target: ImportRef): boolean {
  if (
    !ts.isImportDeclaration(node) ||
    !ts.isStringLiteral(node.moduleSpecifier) ||
    !importsModule(file, node.moduleSpecifier.text, target.file)
  )
    return false;
  const clause = node.importClause;
  if (clause?.isTypeOnly) return true;
  const bindings = clause?.namedBindings;
  return (
    !clause?.name &&
    !!bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.every(
      (specifier) =>
        specifier.isTypeOnly || (specifier.propertyName ?? specifier.name).text !== target.name
    )
  );
}

export function confinedWorkerRegistration(
  sources: ReadonlyMap<string, string>,
  route: string,
  command: ImportRef
): boolean {
  const sourceOf = (file: string) => sources.get(file);
  const entry = parse(sourceOf, route);
  const definition = parse(sourceOf, command.file);
  const registrySource = parse(sourceOf, registryFile);
  if (!entry || !definition || !registrySource) return false;
  const lazy = isRegistrationList(namedConstant(registrySource, 'DB_OPS')) === undefined;
  const [binding, ...otherUses] = identifierUses(definition, command.name);
  if (
    !binding ||
    otherUses.length ||
    !ts.isVariableDeclaration(binding.parent) ||
    binding.parent.name !== binding
  )
    return false;

  function confinedImport(parsed: ts.SourceFile, target: ImportRef, lookup: boolean): boolean {
    const bindings = namedImports(parsed.fileName, parsed).filter(
      ([, ref]) => ref?.file === target.file && ref.name === target.name
    );
    if (bindings.length !== 1) return false;
    const [[local]] = bindings;
    const [imported, ...uses] = identifierUses(parsed, local);
    if (
      !imported ||
      !ts.isImportSpecifier(imported.parent) ||
      imported.parent.name !== imported ||
      !uses.length
    )
      return false;
    if (lookup) return uses.length === 1 && isRegistryLookup(parsed, uses[0], lazy);
    const gateways = namedImports(parsed.fileName, parsed).filter(
      ([, ref]) => ref?.file === dbGatewayFile && ref.name === 'gatewayFor'
    );
    if (gateways.length !== 1) return false;
    const gateway = gateways[0][0];
    const gatewayUses = identifierUses(parsed, gateway);
    if (
      gatewayUses.some((id) => {
        const parent = id.parent;
        return (
          !(ts.isImportSpecifier(parent) && parent.name === id) &&
          !(ts.isCallExpression(parent) && parent.expression === id)
        );
      })
    )
      return false;
    return uses.every((use) => {
      const call = use.parent;
      if (
        !ts.isCallExpression(call) ||
        call.arguments[0] !== use ||
        !ts.isPropertyAccessExpression(call.expression) ||
        !['call', 'run'].includes(call.expression.name.text)
      )
        return false;
      const receiver = call.expression.expression;
      return (
        ts.isCallExpression(receiver) &&
        ts.isIdentifier(receiver.expression) &&
        receiver.expression.text === gateway &&
        receiver.arguments.length === 1
      );
    });
  }

  if (!confinedImport(entry, command, false)) return false;
  const registry = { file: registryFile, name: 'DB_OPS' };
  const worker = parse(sourceOf, workerFile);
  if (!worker || !confinedImport(worker, registry, true)) return false;
  for (const [file, source] of sources) {
    const { importedFiles } = ts.preProcessFile(source, true, true);
    for (const [target, allowed] of [
      [registry, file === workerFile],
      [command, file === route || file === registryFile],
    ] as const) {
      if (lazy && file === registryFile && target === command) continue;
      const count = importedFiles.filter(({ fileName }) =>
        importsModule(file, fileName, target.file)
      ).length;
      if (count <= Number(allowed)) continue;
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const ignored = parsed.statements.filter((node) => ignoredImport(node, file, target)).length;
      if (count - ignored > Number(allowed)) return false;
    }
  }
  return true;
}

function namedConstant(source: ts.SourceFile, name: string) {
  const found = source.statements
    .filter(ts.isVariableStatement)
    .filter((node) => (node.declarationList.flags & ts.NodeFlags.Const) !== 0)
    .flatMap((node) => [...node.declarationList.declarations])
    .filter((node) => ts.isIdentifier(node.name) && node.name.text === name);
  if (found.length !== 1) return undefined;
  const [declaration] = found;
  const statement = declaration.parent.parent;
  return ts.isVariableStatement(statement) &&
    statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ? declaration.initializer
    : undefined;
}

function parse(sourceOf: SourceOf, file: string) {
  const source = sourceOf(file);
  return source === undefined
    ? undefined
    : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function namedImports(file: string, source: ts.SourceFile) {
  return source.statements
    .filter(ts.isImportDeclaration)
    .flatMap((node) => {
      const bindings = node.importClause?.namedBindings;
      return bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
    })
    .map((node) => [node.name.text, valueImport(file, node)] as const);
}

function isRegistrationList(expression: ts.Expression | undefined) {
  if (
    !expression ||
    !ts.isNewExpression(expression) ||
    !ts.isIdentifier(expression.expression) ||
    expression.expression.text !== 'Map' ||
    expression.arguments?.length !== 1
  )
    return undefined;
  const [map] = expression.arguments;
  if (
    !ts.isCallExpression(map) ||
    (map.flags & ts.NodeFlags.OptionalChain) !== 0 ||
    !ts.isPropertyAccessExpression(map.expression) ||
    map.expression.name.text !== 'map' ||
    !ts.isArrayLiteralExpression(map.expression.expression) ||
    map.arguments.length !== 1
  )
    return undefined;
  const [project] = map.arguments;
  if (
    !ts.isArrowFunction(project) ||
    project.parameters.length !== 1 ||
    !ts.isIdentifier(project.parameters[0].name) ||
    !ts.isArrayLiteralExpression(project.body) ||
    project.body.elements.length !== 2
  )
    return undefined;
  const parameter = project.parameters[0].name.text;
  const [key, value] = project.body.elements;
  if (
    !ts.isIdentifier(value) ||
    value.text !== parameter ||
    !ts.isPropertyAccessExpression(key) ||
    key.name.text !== 'name' ||
    !ts.isIdentifier(key.expression) ||
    key.expression.text !== parameter
  )
    return undefined;
  const { elements } = map.expression.expression;
  const identifiers = elements.filter(ts.isIdentifier);
  return identifiers.length === elements.length
    ? identifiers.map((element) => element.text)
    : undefined;
}

function lazyRegistrationList(expression: ts.Expression | undefined, file: string) {
  if (
    !expression ||
    !ts.isNewExpression(expression) ||
    !ts.isIdentifier(expression.expression) ||
    expression.expression.text !== 'Map' ||
    expression.arguments?.length !== 1 ||
    !ts.isArrayLiteralExpression(expression.arguments[0])
  )
    return undefined;

  const registrations = new Map<string, ImportRef>();
  for (const entry of expression.arguments[0].elements) {
    if (!ts.isArrayLiteralExpression(entry) || entry.elements.length !== 2) return undefined;
    const [key, loader] = entry.elements;
    if (
      !ts.isStringLiteral(key) ||
      registrations.has(key.text) ||
      !ts.isArrowFunction(loader) ||
      loader.parameters.length !== 0 ||
      !ts.isCallExpression(loader.body) ||
      loader.body.arguments.length !== 1
    )
      return undefined;
    const { expression: then } = loader.body;
    const [select] = loader.body.arguments;
    if (
      !ts.isPropertyAccessExpression(then) ||
      then.name.text !== 'then' ||
      !ts.isCallExpression(then.expression) ||
      then.expression.expression.kind !== ts.SyntaxKind.ImportKeyword ||
      then.expression.arguments.length !== 1 ||
      !ts.isArrowFunction(select) ||
      select.parameters.length !== 1 ||
      !ts.isIdentifier(select.parameters[0].name) ||
      !ts.isPropertyAccessExpression(select.body) ||
      !ts.isIdentifier(select.body.expression) ||
      select.body.expression.text !== select.parameters[0].name.text
    )
      return undefined;
    const [path] = then.expression.arguments;
    if (!ts.isStringLiteral(path) || !/^\.\.?\/[^\\?#]+\.tsx?$/.test(path.text)) return undefined;
    registrations.set(key.text, {
      file: posix.normalize(posix.join(posix.dirname(file), path.text)),
      name: select.body.name.text,
    });
  }
  return registrations;
}

function registeredCall(command: ImportRef, source: ts.SourceFile) {
  const registration = namedConstant(source, command.name);
  if (
    !registration ||
    !ts.isCallExpression(registration) ||
    (registration.flags & ts.NodeFlags.OptionalChain) !== 0 ||
    !ts.isIdentifier(registration.expression)
  )
    return undefined;
  const callee = registration.expression.text;
  const maker = namedImports(command.file, source).filter(([local]) => local === callee);
  return maker.length === 1 && maker[0][1]?.file === `${gatewayDirectory}/db-op.ts`
    ? { maker: maker[0][1].name, args: registration.arguments }
    : undefined;
}

function registrationKey(command: ImportRef, sourceOf: SourceOf) {
  const source = parse(sourceOf, command.file);
  const call = source && registeredCall(command, source);
  const argument = call?.args[0];
  if (!call || !argument) return undefined;
  if (call.maker === 'defineRepositoryOp' && ts.isStringLiteral(argument)) return argument.text;
  if (call.maker !== 'defineDbOp' || !ts.isObjectLiteralExpression(argument)) return undefined;
  if (
    argument.properties.some(
      (property) =>
        ts.isSpreadAssignment(property) ||
        (property.name && ts.isComputedPropertyName(property.name))
    )
  )
    return undefined;
  const keys = argument.properties.filter(
    ({ name }) =>
      name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'name'
  );
  const [key] = keys;
  return keys.length === 1 && ts.isPropertyAssignment(key) && ts.isStringLiteral(key.initializer)
    ? key.initializer.text
    : undefined;
}

function importsMap(statement: ts.ImportDeclaration): boolean {
  const clause = statement.importClause;
  const bindings = clause?.namedBindings;
  return (
    clause?.name?.text === 'Map' ||
    (bindings !== undefined &&
      (ts.isNamespaceImport(bindings)
        ? bindings.name.text === 'Map'
        : bindings.elements.some((element) => element.name.text === 'Map')))
  );
}

function verifiedRegistration(command: ImportRef, sourceOf: SourceOf) {
  const file = registryFile;
  const registry = parse(sourceOf, file);
  const source = parse(sourceOf, command.file);
  if (!registry || !source) return undefined;
  const table = namedConstant(registry, 'DB_OPS');
  const declaration = table?.parent.parent.parent;
  if (
    !declaration ||
    !ts.isVariableStatement(declaration) ||
    declaration.declarationList.declarations.length !== 1 ||
    !registry.statements.every(
      (statement) =>
        statement === declaration || (ts.isImportDeclaration(statement) && !importsMap(statement))
    )
  )
    return undefined;
  const registrations = isRegistrationList(table);
  if (!registrations) {
    const registration = registeredCall(command, source);
    const name = registrationKey(command, sourceOf);
    const lazy = lazyRegistrationList(table, file);
    const ref = name === undefined ? undefined : lazy?.get(name);
    return registration &&
      name !== undefined &&
      ref?.file === command.file &&
      ref.name === command.name
      ? { registration, name, source }
      : undefined;
  }
  const imports = namedImports(file, registry);
  const registered = imports.filter(
    ([local, ref]) =>
      ref?.file === command.file && ref.name === command.name && registrations.includes(local)
  );
  if (
    registered.length !== 1 ||
    registrations.filter((local) => local === registered[0][0]).length !== 1
  )
    return undefined;
  const registration = registeredCall(command, source);
  const name = registrationKey(command, sourceOf);
  if (!registration || name === undefined) return undefined;
  const later = registrations.slice(registrations.indexOf(registered[0][0]) + 1);
  const references = new Map(imports);
  if (
    later.some((local) => {
      const ref = references.get(local);
      const key = ref && registrationKey(ref, sourceOf);
      return key === undefined || key === name;
    })
  )
    return undefined;
  return { registration, name, source };
}

export function registeredDbOp(command: ImportRef, sourceOf: SourceOf) {
  const found = verifiedRegistration(command, sourceOf);
  return found?.registration.maker === 'defineDbOp' ? found.name : undefined;
}

export function registeredRepositoryMethod(command: ImportRef, method: string, sourceOf: SourceOf) {
  const found = verifiedRegistration(command, sourceOf);
  const registration = found?.registration;
  if (!found || registration?.maker !== 'defineRepositoryOp' || registration.args.length !== 4)
    return undefined;
  const [name, mode, repository, methods] = registration.args;
  if (
    !ts.isStringLiteral(name) ||
    !ts.isStringLiteral(mode) ||
    !['read', 'write'].includes(mode.text) ||
    !ts.isIdentifier(repository) ||
    !ts.isArrayLiteralExpression(methods)
  )
    return undefined;
  const literals = methods.elements.filter(ts.isStringLiteral);
  return literals.length === methods.elements.length &&
    literals.filter((element) => element.text === method).length === 1
    ? { name: repository.text, registrationOffset: repository.getStart(found.source) }
    : undefined;
}
