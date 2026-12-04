import ts from 'typescript';
import { unwrapPipelineExpression as unwrap } from './pipeline-route-resolver.ts';
import {
  createPipelineSourceReader,
  functionBody,
  pipelineSourceLabel,
} from './pipeline-source-map.ts';

export const effectKeys = ['outside', 'shell', 'web'] as const;
type Group = (typeof effectKeys)[number] | 'webCovered';
type Scope = ts.SourceFile | NonNullable<ReturnType<typeof functionBody>>;

function nameOf(node: ts.Node | undefined): string | undefined {
  if (node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) return node.text;
  if (node && ts.isPropertyAccessExpression(node)) return node.name.text;
}

const fileWrites =
  /^(?:(?:write|writev|writeFile|appendFile|rename|copyFile|cp|[f]?truncate|unlink|mkdir|mkdtemp|rmdir|rm|symlink|link|[fl]?chmod|[fl]?chown|[fl]?utimes)(?:Sync)?|createWriteStream)$/;
const handleWrites =
  /^(write|writev|writeFile|appendFile|truncate|chmod|chown|utimes|createWriteStream)$/;
const fsModules = ['node:fs', 'node:fs/promises', 'fs', 'fs/promises'];
const request =
  /^(request|callIfConnected|invokeOperation|sendRequest|sendNotification|sendMessage|sendUserMessage|sendToSession|sendToDriver|sendToRef|enqueueDelivery)$/;
const sqlWrite = /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM)$/;

function isSqlWrite(sql: string): boolean {
  const tokens =
    /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[a-z_][\w$]*|[();,]/gi;
  let depth = 0;
  let command = '';
  let previous = '';
  for (const [raw] of sql.matchAll(tokens)) {
    if (raw.startsWith('--') || raw.startsWith('/*')) continue;
    if (raw === '(') depth++;
    if (raw === ')') depth--;
    if (depth !== 0) continue;
    const token = raw.toUpperCase();
    if (token === ';') command = '';
    else if (!command || (command === 'WITH' && previous === ')')) {
      if (sqlWrite.test(token)) return true;
      if (!command || token === 'SELECT' || token === 'VALUES') command = token;
    }
    previous = token;
  }
  return false;
}

export function reportPipelineEffects(sources: ReadonlyMap<string, string>) {
  const {
    program,
    checker,
    declaration,
    resolveFunction,
    functionFromDeclaration,
    importFrom,
    isLibrary,
  } = createPipelineSourceReader(sources);
  const entries: Record<Group, Map<ts.Node | string, string>> = {
    outside: new Map(),
    shell: new Map(),
    web: new Map(),
    webCovered: new Map(),
  };
  const links = new Map<Scope, Set<Scope>>();
  const stages = new Set<Scope>();
  const called = new Set<Scope>();
  const effects = new Set<Scope>();
  const calls = new Map<ts.CallExpression, Scope>();
  const factories = new Map<Scope, { nameSlot: number; slots: number[] }>();
  const stageCalls = new Set<ts.CallExpression>();
  const webRunners = new Set<ts.CallExpression>();
  const webWrappers = new Set<Scope>();
  const fileOf = (node: ts.Node) => node.getSourceFile().fileName.slice(1);
  const web = (node: ts.Node) => fileOf(node).startsWith('packages/web/src/');
  function record(group: Group, node: ts.Node, name?: string) {
    const parent = node.parent;
    const binding =
      parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
        ? nameOf(parent.name)
        : undefined;
    const label =
      binding ??
      nameOf(functionBody(node)?.name) ??
      (ts.isSourceFile(node) ? '<module>' : '<callback>');
    const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
    const location = `:${line + 1}:${character + 1}`;
    const entry =
      group === 'shell'
        ? `${name} ${pipelineSourceLabel(node)}${location}`
        : (name ?? `${label}${location}`);
    const display = `${fileOf(node)} ${entry}`;
    entries[group].set(group === 'webCovered' && name !== undefined ? display : node, display);
  }

  function value(expression: ts.Expression | undefined) {
    if (!expression) return;
    const node = unwrap(expression);
    const target = ts.isIdentifier(node) && declaration(node);
    return target &&
      ts.isVariableDeclaration(target) &&
      target.parent.flags & ts.NodeFlags.Const &&
      target.initializer
      ? unwrap(target.initializer)
      : node;
  }

  function writesSql(expression: ts.Expression | undefined) {
    const node = value(expression);
    if (node && ts.isTemplateExpression(node))
      return isSqlWrite(
        [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('?')
      );
    return !!node && ts.isStringLiteralLike(node) && isSqlWrite(node.text);
  }

  function callTarget(expression: ts.Expression) {
    const callee = unwrap(expression);
    const member = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
    const binding = ts.isIdentifier(callee) ? declaration(callee, false) : undefined;
    const name =
      nameOf(
        binding && ts.isImportSpecifier(binding) ? (binding.propertyName ?? binding.name) : callee
      ) ?? '';
    return { member, binding, name };
  }

  function fromFs({ member, binding }: ReturnType<typeof callTarget>) {
    const owner =
      member && ts.isPropertyAccessExpression(member) && member.name.text === 'promises'
        ? member.expression
        : member;
    return fsModules.some((module) =>
      importFrom(binding ?? (owner && declaration(owner, false)), module)
    );
  }

  function isEffect(call: ts.CallExpression) {
    const target = callTarget(call.expression);
    const { member, binding, name } = target;
    if (fileWrites.test(name) && fromFs(target)) return true;
    if (/^open(?:Sync)?$/.test(name) && fromFs(target)) {
      const flags = value(call.arguments[1]);
      if (flags && ts.isStringLiteralLike(flags) && /^(?:[aw]|rs?\+|sr\+)/.test(flags.text))
        return true;
    }
    if (member && handleWrites.test(name)) {
      const handle = value(member);
      const opened = handle && ts.isAwaitExpression(handle) ? unwrap(handle.expression) : handle;
      if (opened && ts.isCallExpression(opened)) {
        const method = callTarget(opened.expression);
        if (method.name === 'open' && fromFs(method)) return true;
      }
    }
    if (name === 'fetch')
      return member
        ? /^(window|globalThis)$/.test(nameOf(member) ?? '')
        : !binding || isLibrary(binding.getSourceFile().fileName);
    if (request.test(name) && (member || !binding || ts.isImportSpecifier(binding))) return true;
    if (
      /^(send|submit|steer)$/.test(name) &&
      member &&
      /driver|session|transport/i.test(member.getText())
    )
      return true;
    if (name === 'write' && nameOf(member) === 'Bun') return true;
    if (/^(exec|execute|run)$/.test(name) && writesSql(call.arguments[0])) return true;
    if (!/^(run|get|all|iterate|values)$/.test(name)) return false;
    const statement = value(member);
    return (
      statement &&
      ts.isCallExpression(statement) &&
      /^(prepare|query)$/.test(nameOf(statement.expression) ?? '') &&
      writesSql(statement.arguments[0])
    );
  }

  function readPipeline(terminal: ts.CallExpression, scope: Scope) {
    if (!/^(end|endAsync)$/.test(nameOf(terminal.expression) ?? '')) return;
    const pipes: ts.CallExpression[] = [];
    let root: ts.Expression = terminal;
    while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)) {
      if (root.expression.name.text === 'pipe' && root.arguments[0]) pipes.unshift(root);
      root = unwrap(root.expression.expression);
    }
    if (!ts.isCallExpression(root) || !root.arguments[0]) return;
    const builder = unwrap(root.expression);
    if (
      !ts.isCallExpression(builder) ||
      !importFrom(declaration(builder.expression, false), 'superpipe')
    )
      return;
    const configuration = builder.arguments[0];
    const slots: number[] = [];
    const name = root.arguments[0];
    const shell = pipes.length === 2 && (nameOf(pipes[0].arguments[2]) ?? '').startsWith('result:');
    for (const pipe of pipes) {
      stageCalls.add(pipe);
      const stage = unwrap(pipe.arguments[0]);
      const property =
        ts.isStringLiteral(stage) && configuration && ts.isObjectLiteralExpression(configuration)
          ? configuration.properties.find(
              (item) => nameOf(item.name) === stage.text.replace(/^[!?]/, '')
            )
          : undefined;
      const fn =
        property && ts.isShorthandPropertyAssignment(property)
          ? functionFromDeclaration(
              checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration
            )
          : resolveFunction(
              property && ts.isPropertyAssignment(property) ? property.initializer : stage
            );
      if (fn) stages.add(fn);
      const parameter = declaration(stage);
      if (
        !ts.isSourceFile(scope) &&
        parameter &&
        ts.isParameter(parameter) &&
        parameter.parent === scope
      )
        slots.push(scope.parameters.indexOf(parameter));
    }
    if (ts.isStringLiteralLike(name)) {
      let owner: ts.Node = terminal;
      while (ts.isExpression(owner.parent) && !ts.isCallExpression(owner.parent))
        owner = owner.parent;
      if (web(terminal)) {
        webRunners.add(terminal);
        record(
          'webCovered',
          owner,
          nameOf(ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined) ??
            name.text
        );
      }
      if (shell) record('shell', terminal, name.text);
    }
    if (!ts.isSourceFile(scope)) {
      const nameSlot = shell
        ? scope.parameters.indexOf(declaration(name) as ts.ParameterDeclaration)
        : -1;
      if (slots.length || nameSlot >= 0) factories.set(scope, { nameSlot, slots });
    }
  }

  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile) continue;
    function scan(node: ts.Node, enclosing: Scope) {
      const scope = functionBody(node) ?? enclosing;
      if (!links.has(scope)) links.set(scope, new Set());
      if (ts.isCallExpression(node)) {
        calls.set(node, scope);
        readPipeline(node, scope);
      }
      ts.forEachChild(node, (child) => scan(child, scope));
    }
    scan(file, file);
  }

  function directlyRunsWebPipeline(call: ts.CallExpression, scope: Scope) {
    if (ts.isSourceFile(scope) || !web(scope) || call.flags & ts.NodeFlags.OptionalChain)
      return false;
    let returned: ts.Expression | undefined;
    if (ts.isBlock(scope.body)) {
      const [statement] = scope.body.statements;
      if (scope.body.statements.length === 1 && ts.isReturnStatement(statement))
        returned = statement.expression;
    } else returned = scope.body;
    if (!returned) return false;
    const expression = unwrap(returned);
    const result = ts.isAwaitExpression(expression) ? unwrap(expression.expression) : expression;
    if (result !== call) return false;
    const runner = value(call.expression);
    return runner && ts.isCallExpression(runner) && webRunners.has(runner);
  }

  for (const [call, scope] of calls) {
    if (isEffect(call)) effects.add(scope);
    if (directlyRunsWebPipeline(call, scope)) webWrappers.add(scope);
    if (stageCalls.has(call)) continue;
    const callee = resolveFunction(call.expression);
    const factory = callee && factories.get(callee);
    if (factory && factory.nameSlot >= 0) {
      const name = value(call.arguments[factory.nameSlot]);
      if (name && ts.isStringLiteralLike(name)) record('shell', call, name.text);
    }
    const aim = (target: Scope | undefined) => {
      if (!target) return;
      links.get(scope)?.add(target);
      called.add(target);
    };
    aim(callee);
    call.arguments.forEach((argument, index) => {
      const fn = resolveFunction(argument);
      if (fn && factory?.slots.includes(index)) stages.add(fn);
      else aim(fn);
    });
  }

  function reachable(roots: Iterable<Scope>) {
    const seen = new Set<Scope>();
    const pending = [...roots];
    while (pending.length) {
      const scope = pending.pop()!;
      if (seen.has(scope)) continue;
      seen.add(scope);
      for (const callee of links.get(scope) ?? []) pending.push(callee);
    }
    return seen;
  }
  const inside = reachable(stages);
  const outside = reachable(
    [...links.keys()].filter((scope) => !called.has(scope) && !stages.has(scope))
  );
  for (const scope of effects) {
    if (inside.has(scope) && web(scope)) record('webCovered', scope);
    if (!inside.has(scope) || outside.has(scope)) record(web(scope) ? 'web' : 'outside', scope);
  }
  for (const scope of webWrappers) {
    if (!effects.has(scope)) record('webCovered', scope);
  }
  return Object.fromEntries(
    Object.entries(entries).map(([key, rows]) => [key, [...rows.values()].sort()])
  ) as Record<Group, string[]>;
}
