/**
 * A static check for route files: do they reach tenant data through the process-global database handle?
 *
 * `getDatabase()` returns the provider. Tenant data may only be read through it inside an explicit
 * `runWithTenantScope(tenantDbName, (db) => ...)` callback (the scope binds the tenant for the whole call); the
 * handle from `getDatabase()` itself is for the control plane only (finding the tenant a request names). The older
 * `switchToTenant` binding is process-global: a concurrent request for another tenant can overwrite it, so a route
 * file must never call it.
 *
 * `findUnscopedTenantAccess(source)` reads one source file and reports:
 *  - every `.switchToTenant` reference;
 *  - every use of a handle taken from `getDatabase()` other than a call of one of the CONTROL_PLANE_METHODS (a data
 *    call on it, or the handle passed on to a helper, which could read tenant data with it);
 *  - every `getDatabase()` call whose result is used in any other way than being bound to a name or used for one of
 *    those calls.
 * Scopes are followed: a callback parameter, a local variable or a function with the same name as the handle is a
 * different binding (the usual `runWithTenantScope(name, (db) => db.find...)`) and is not flagged.
 */
import ts from 'typescript';

/** Provider methods that do not read tenant data: they look at the shared (main) database or at the scope itself. */
export const CONTROL_PLANE_METHODS: ReadonlySet<string> = new Set([
  'findTenantById',
  'findTenantBySlug',
  'listTenants',
  'isValidId',
  'getCurrentTenantDbName',
  'assertTenantContext',
]);

export interface TenantScopeScan {
  /** One line per finding: `line N: ...`. Empty: the file is clean. */
  violations: string[];
  /** The control-plane calls found on a `getDatabase()` handle (`db.findTenantById`), so a caller can tell the scan saw them. */
  controlPlaneCalls: string[];
}

type Binding = 'handle' | 'other';

const isFunctionLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

/** The call inside `await (...)` / parentheses, or the node itself. */
function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** `await (...)` / parentheses around a node, outward: the expression whose value is what the call returned. */
function outerExpression(node: ts.Node): ts.Node {
  let current: ts.Node = node;
  while (current.parent && (ts.isAwaitExpression(current.parent) || ts.isParenthesizedExpression(current.parent))) current = current.parent;
  return current;
}

function bindingNames(name: ts.BindingName, out: string[] = []): string[] {
  if (ts.isIdentifier(name)) out.push(name.text);
  else for (const element of name.elements) if (ts.isBindingElement(element)) bindingNames(element.name, out);
  return out;
}

export function findUnscopedTenantAccess(source: string, fileName = 'route.ts'): TenantScopeScan {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const controlPlaneCalls: string[] = [];
  const report = (node: ts.Node, message: string) =>
    violations.push(`line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${message}`);

  // The local names `getDatabase` is imported under.
  const factories = new Set<string>(['getDatabase']);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause?.namedBindings || !ts.isNamedImports(statement.importClause.namedBindings)) continue;
    for (const element of statement.importClause.namedBindings.elements) {
      if ((element.propertyName ?? element.name).text === 'getDatabase') factories.add(element.name.text);
    }
  }
  const isFactoryCall = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && factories.has(node.expression.text);

  // Lexical scopes: a name is the handle, or something else that hides it.
  const scopes: Array<Map<string, Binding>> = [new Map()];
  const declare = (name: string, binding: Binding) => scopes[scopes.length - 1]!.set(name, binding);
  const lookup = (name: string): Binding | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const found = scopes[i]!.get(name);
      if (found) return found;
    }
    return undefined;
  };
  const declareVariable = (declaration: ts.VariableDeclaration) => {
    if (ts.isIdentifier(declaration.name)) {
      const init = declaration.initializer;
      declare(declaration.name.text, init && isFactoryCall(unwrap(init)) ? 'handle' : 'other');
    } else {
      for (const name of bindingNames(declaration.name)) declare(name, 'other');
    }
  };
  /** Names declared directly in a block, before it is walked, so a closure above its declaration still sees them. */
  const declareStatements = (statements: readonly ts.Statement[]) => {
    for (const statement of statements) {
      if (ts.isVariableStatement(statement)) statement.declarationList.declarations.forEach(declareVariable);
      else if (ts.isFunctionDeclaration(statement) && statement.name) declare(statement.name.text, 'other');
    }
  };

  const isReference = (identifier: ts.Identifier): boolean => {
    const parent = identifier.parent;
    if (!parent) return false;
    if (ts.isVariableDeclaration(parent) && parent.name === identifier) return false;
    if (ts.isParameter(parent) && parent.name === identifier) return false;
    if (ts.isFunctionDeclaration(parent) && parent.name === identifier) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === identifier) return false;
    if (ts.isBindingElement(parent) && (parent.name === identifier || parent.propertyName === identifier)) return false;
    return true;
  };

  function visit(node: ts.Node): void {
    if (ts.isSourceFile(node)) {
      declareStatements(node.statements);
    } else if (isFunctionLike(node)) {
      scopes.push(new Map());
      for (const parameter of node.parameters) for (const name of bindingNames(parameter.name)) declare(name, 'other');
      ts.forEachChild(node, visit);
      scopes.pop();
      return;
    } else if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      scopes.push(new Map());
      declareStatements(node.statements);
      ts.forEachChild(node, visit);
      scopes.pop();
      return;
    } else if (ts.isCaseBlock(node)) {
      scopes.push(new Map());
      for (const clause of node.clauses) declareStatements(clause.statements);
      ts.forEachChild(node, visit);
      scopes.pop();
      return;
    } else if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node)) {
      scopes.push(new Map());
      if (ts.isCatchClause(node) && node.variableDeclaration) declareVariable(node.variableDeclaration);
      ts.forEachChild(node, visit);
      scopes.pop();
      return;
    } else if (ts.isVariableDeclaration(node)) {
      // for-loop and catch declarations are not seen by declareStatements
      declareVariable(node);
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'switchToTenant') {
      report(node, 'switchToTenant binds the tenant process-wide; open a runWithTenantScope instead');
    }

    // getDatabase() used for something other than a binding or a control-plane call
    if (isFactoryCall(node)) {
      const outer = outerExpression(node);
      const parent = outer.parent;
      const bound = !!parent && ts.isVariableDeclaration(parent) && parent.initializer === outer && ts.isIdentifier(parent.name);
      if (!bound) {
        const call = parent && ts.isPropertyAccessExpression(parent) && parent.expression === outer
          && parent.parent && ts.isCallExpression(parent.parent) && parent.parent.expression === parent
          ? parent
          : undefined;
        if (call && CONTROL_PLANE_METHODS.has(call.name.text)) controlPlaneCalls.push(`getDatabase().${call.name.text}`);
        else report(node, 'the result of getDatabase() is used for something other than a control-plane call');
      }
    }

    // db.something(...), db passed on, db used any other way
    if (ts.isIdentifier(node) && isReference(node) && lookup(node.text) === 'handle') {
      const parent = node.parent;
      const call = ts.isPropertyAccessExpression(parent) && parent.expression === node
        && parent.parent && ts.isCallExpression(parent.parent) && parent.parent.expression === parent
        ? parent
        : undefined;
      if (call && CONTROL_PLANE_METHODS.has(call.name.text)) controlPlaneCalls.push(`${node.text}.${call.name.text}`);
      else if (call) report(node, `${node.text}.${call.name.text}() reads tenant data through the process-global handle; use runWithTenantScope`);
      else report(node, `${node.text} (from getDatabase()) is used outside a control-plane call`);
    }

    ts.forEachChild(node, visit);
  }

  visit(file);
  return { violations, controlPlaneCalls };
}
