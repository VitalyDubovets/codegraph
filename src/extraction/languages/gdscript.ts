import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Node } from '../../types';
import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

// Node names follow PrestonKnopp/tree-sitter-gdscript (ABI-15).
// GDScript is Python-like: indentation-based, optionally statically typed,
// with Godot-specific constructs (class_name, extends, preload, signals,
// @export).
//
// Every script IS a class: the file's `source` node becomes a `class` node
// named by its `class_name` (a global class) or, for a script without one, by
// its file name (`tool.gd` — how Godot itself labels an unnamed script). Its
// functions are methods, its `var`s properties and its `const`s constants, so
// members always have an owner to be looked up on.
//
// Member call sites carry their receiver's static type in the reference name
// (see `receiverType`) — a small expression language the GDScript resolver
// (src/resolution/gdscript.ts) evaluates against the graph:
//
//   name            a name looked up in the enclosing class scope (member,
//                   inner class, const alias, global class_name, autoload)
//   self / super    the enclosing class / its base
//   {T}             a declared type, as written (`{Wall}`, `{Array[Wall]}`),
//                   or a script path (`{res://core/wall.gd}`)
//   foo()           what the enclosing class's method `foo` returns
//   X.f / X.m()     field `f` of X / what method `m` of X returns
//   X[] / X[*]      element read by subscript / by iteration (`for w in X`)
//   ?               unknown (an untyped parameter or local)
//
// A call `model.add_wall(w)` is filed as `calls model.add_wall`, a local
// `var w := Wall.make(2.0)` turns `w.area()` into `calls Wall.make().area`.
// Properties and constants store the same expression in `returnType`;
// methods store their declared `-> T` there.

/** First descendant of a given type (breadth-first), or null. */
function findDescendant(node: SyntaxNode, type: string): SyntaxNode | null {
  const queue: SyntaxNode[] = [...node.namedChildren];
  while (queue.length) {
    const n = queue.shift()!;
    if (n.type === type) return n;
    queue.push(...n.namedChildren);
  }
  return null;
}

/** Extract string content from a string literal node, stripping quotes. */
function extractString(node: SyntaxNode, source: string): string | null {
  const content = findDescendant(node, 'string_content');
  if (content) return getNodeText(content, source).trim() || null;
  const text = getNodeText(node, source).trim();
  return text.replace(/^["']|["']$/g, '') || null;
}

/** A literal naming something: `"x"`, or the StringName `&"x"`, which names what its string does. */
function nameLiteral(node: SyntaxNode | null | undefined, source: string): string | null {
  if (node?.type === 'string') return extractString(node, source);
  return node?.type === 'string_name' ? getNodeText(node, source).trim().replace(/^&\s*["']|["']$/g, '') || null : null;
}

/** The path a `get_node(…)` call names: `"A/B"`, `&"A"` or the NodePath `^"A/B"`. */
function nodePathArgument(node: SyntaxNode, source: string): string | null {
  const arg = callArguments(node)[0];
  if (arg?.type === 'node_path') return getNodeText(arg, source).trim().replace(/^\^\s*["']|["']$/g, '') || null;
  return nameLiteral(arg, source) ?? firstStringArgument(node, source);
}

/** The callee of a GDScript `call` node — the grammar carries no `name` field. */
function calleeName(node: SyntaxNode, source: string): string {
  const callee = node.namedChildren.find((c) => c.type === 'identifier');
  return callee ? getNodeText(callee, source) : '';
}

/** Positional arguments of a call / attribute_call node. */
function callArguments(node: SyntaxNode): SyntaxNode[] {
  return getChildByField(node, 'arguments')?.namedChildren ?? [];
}

/** First string-literal argument of a call node, unquoted. */
function firstStringArgument(node: SyntaxNode, source: string): string | null {
  const args = getChildByField(node, 'arguments');
  const str = args ? findDescendant(args, 'string') : null;
  return str ? extractString(str, source) : null;
}

/** The node on top of the scope stack, when it is one this file created. */
function topNode(ctx: ExtractorContext): Node | undefined {
  const id = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (!id) return undefined;
  for (let i = ctx.nodes.length - 1; i >= 0; i--) {
    if (ctx.nodes[i]!.id === id) return ctx.nodes[i];
  }
  return undefined;
}

/**
 * The scope code on top of the stack runs in: the function, or the file for
 * declarations made at class level (a `const X = preload(…)` is the file's
 * dependency, as it was before scripts became classes).
 */
function codeScopeId(ctx: ExtractorContext): string | undefined {
  for (let i = ctx.nodeStack.length - 1; i >= 0; i--) {
    const id = ctx.nodeStack[i]!;
    const node = ctx.nodes.find((n) => n.id === id);
    if (!node || node.kind === 'file' || node.kind === 'function' || node.kind === 'method') return id;
  }
  return ctx.nodeStack[0];
}

function addReference(
  ctx: ExtractorContext,
  node: SyntaxNode,
  referenceName: string,
  referenceKind: 'calls' | 'references',
  fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1],
): void {
  if (!fromNodeId || !referenceName) return;
  ctx.addUnresolvedReference({
    fromNodeId,
    referenceName,
    referenceKind,
    line: node.startPosition.row + 1,
    column: node.startPosition.column,
  });
}

/**
 * `preload("res://…")` / `load("res://…")` → an import node plus an import
 * reference from the enclosing scope, so the target file shows up as a
 * dependent in impact queries.
 */
function claimImport(node: SyntaxNode, ctx: ExtractorContext): void {
  const path = firstStringArgument(node, ctx.source);
  if (!path) return;
  const parentId = codeScopeId(ctx);
  const imp = ctx.createNode('import', path, node, {
    signature: getNodeText(node, ctx.source).trim().slice(0, 100),
  });
  if (imp && parentId) {
    ctx.addUnresolvedReference({
      fromNodeId: parentId,
      referenceName: path,
      referenceKind: 'imports',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }
}

// ---------------------------------------------------------------------------
// Static types of expressions
// ---------------------------------------------------------------------------

/** A declared type as written, whitespace dropped (`Array[ Wall ]` → `Array[Wall]`). */
function typeText(typeNode: SyntaxNode | null, source: string): string | null {
  if (!typeNode || typeNode.type !== 'type') return null;
  const text = getNodeText(typeNode, source).replace(/\s+/g, '');
  return text && text !== 'void' && text !== 'Variant' ? text : null;
}

/** A local binding visible inside a function: a parameter, a `var`/`const`, a loop variable. */
interface LocalBinding {
  name: string;
  /** Where the binding takes effect: uses before it do not see it. */
  at: number;
  /** Where its scope ends (the block, loop or lambda it is declared in). */
  end: number;
  /** The receiver expression of its type, computed on first use. */
  type: () => string | null;
}

/**
 * Per file: the right-hand sides assigned to each plain name (`x = …` /
 * `self.x = …`). A variable declared without a type is static only while
 * every assignment agrees with its initializer — `var state = Idle.new()`
 * that later becomes `Run.new()` is a Variant.
 */
let assignmentsFile = '';
let assignmentsCache: Map<string, SyntaxNode[]> | null = null;

function assignmentsTo(name: string, from: SyntaxNode, ctx: ExtractorContext): SyntaxNode[] {
  if (assignmentsFile !== ctx.filePath || !assignmentsCache) {
    assignmentsFile = ctx.filePath;
    assignmentsCache = new Map();
    let root = from;
    while (root.parent) root = root.parent;
    const stack: SyntaxNode[] = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (n.type === 'assignment') {
        const left = getChildByField(n, 'left');
        const right = getChildByField(n, 'right');
        let target = '';
        if (left?.type === 'identifier') target = getNodeText(left, ctx.source);
        else if (left?.type === 'attribute' && left.namedChildren.length === 2 &&
          left.namedChildren[0]!.type === 'identifier' && getNodeText(left.namedChildren[0]!, ctx.source) === 'self' &&
          left.namedChildren[1]!.type === 'identifier') target = getNodeText(left.namedChildren[1]!, ctx.source);
        if (target && right) {
          const list = assignmentsCache.get(target) ?? [];
          list.push(right);
          assignmentsCache.set(target, list);
        }
      }
      for (const c of n.namedChildren) stack.push(c);
    }
  }
  return assignmentsCache.get(name) ?? [];
}

/**
 * The type a `var name = value` (no `:=`) keeps: its initializer's, unless an
 * assignment in [from, to) gives it something else (`?` then).
 */
function untypedType(name: string, value: SyntaxNode, ctx: ExtractorContext, from: number, to: number): string | null {
  const initial = expressionType(value, ctx);
  if (!initial || initial === '?') return initial;
  // `Wall.new()` and `{Wall}` (`x as Wall`) are the same type.
  const norm = (t: string | null) => t?.replace(/\.new\(\)$/, '').replace(/^\{([^}]*)\}$/, '$1');
  for (const rhs of assignmentsTo(name, value, ctx)) {
    if (rhs.startIndex < from || rhs.startIndex >= to) continue;
    if (rhs.type === 'null' || getNodeText(rhs, ctx.source) === 'null') continue;
    if (norm(expressionType(rhs, ctx)) !== norm(initial)) return '?';
  }
  return initial;
}

/**
 * The type a declaration without a written one gets from its initializer.
 * `:=` fixes it for good; a plain `=` leaves a Variant any assignment changes.
 */
function initializerType(decl: SyntaxNode, name: string, value: SyntaxNode, ctx: ExtractorContext, from: number, to: number): string | null {
  if (getChildByField(decl, 'type')?.type === 'inferred_type') return expressionType(value, ctx);
  return untypedType(name, value, ctx, from, to);
}

/** Per-file memo of each function's locals, keyed by the function's start offset. */
let localsFile = '';
let localsCache = new Map<number, LocalBinding[]>();

/** Nodes whose parameters and body hold locals: functions, lambdas, property accessors. */
const LOCAL_SCOPES = new Set(['function_definition', 'constructor_definition', 'lambda', 'set_body', 'get_body']);

/**
 * The outermost function-like node around `node` (within its class): its
 * walk also binds the locals of every block and lambda nested in it, each
 * with its own scope end. A lambda in a class-level initializer is its own root.
 */
function enclosingFunction(node: SyntaxNode): SyntaxNode | null {
  let root: SyntaxNode | null = null;
  for (let n = node.parent; n; n = n.parent) {
    if (LOCAL_SCOPES.has(n.type)) root = n;
    if (n.type === 'class_definition' || n.type === 'source') break;
  }
  return root;
}

function parameterList(fn: SyntaxNode): SyntaxNode | null {
  return getChildByField(fn, 'parameters') ?? fn.namedChildren.find((c) => c.type === 'parameters') ?? null;
}

/** Parameters, `var`/`const` statements and `for` variables of one function, in source order. */
function functionLocals(fn: SyntaxNode, ctx: ExtractorContext): LocalBinding[] {
  if (localsFile !== ctx.filePath) {
    localsFile = ctx.filePath;
    localsCache = new Map();
  }
  const cached = localsCache.get(fn.startIndex);
  if (cached) return cached;
  const source = ctx.source;
  const locals: LocalBinding[] = [];
  const once = (compute: () => string | null): (() => string | null) => {
    let done = false;
    let value: string | null = null;
    let busy = false;
    return () => {
      if (done) return value;
      if (busy) return null; // `var a = a.next()` — no type from itself
      busy = true;
      value = compute();
      busy = false;
      done = true;
      return value;
    };
  };
  // Parameters of `scope` (the function itself, or a lambda inside it).
  const bindParameters = (scope: SyntaxNode) => {
    for (const p of parameterList(scope)?.namedChildren ?? []) {
      const ident = p.type === 'identifier' ? p : p.namedChildren.find((c) => c.type === 'identifier');
      if (!ident) continue;
      const declared = typeText(getChildByField(p, 'type'), source);
      const value = getChildByField(p, 'value');
      const name = getNodeText(ident, source);
      locals.push({
        name,
        at: scope.startIndex,
        end: scope.endIndex,
        // An untyped `p = A.new()` reassigned in the body to another type is a Variant.
        type: once(() => (declared ? `{${declared}}` : value ? initializerType(p, name, value, ctx, scope.startIndex, scope.endIndex) : null) ?? '?'),
      });
    }
  };
  bindParameters(fn);
  const walk = (n: SyntaxNode) => {
    for (const child of n.namedChildren) {
      if (child.type === 'variable_statement' || child.type === 'const_statement') {
        const nameNode = getChildByField(child, 'name');
        if (nameNode) {
          const declared = typeText(getChildByField(child, 'type'), source);
          const value = getChildByField(child, 'value');
          const name = getNodeText(nameNode, source);
          const at = child.endIndex;
          const end = n.endIndex; // the rest of the enclosing block
          locals.push({
            name,
            at,
            end,
            type: once(() => (declared ? `{${declared}}` : value ? initializerType(child, name, value, ctx, at, end) : null) ?? '?'),
          });
        }
      } else if (child.type === 'for_statement') {
        const left = getChildByField(child, 'left');
        if (left?.type === 'identifier') {
          const declared = typeText(getChildByField(child, 'type'), source);
          const right = getChildByField(child, 'right');
          locals.push({
            name: getNodeText(left, source),
            at: left.startIndex,
            end: child.endIndex,
            type: once(() => {
              if (declared) return `{${declared}}`;
              const over = right ? expressionType(right, ctx) : null;
              return over ? `${over}[*]` : '?';
            }),
          });
        }
      } else if (child.type === 'lambda') {
        bindParameters(child);
      }
      walk(child);
    }
  };
  const body = getChildByField(fn, 'body');
  if (body) walk(body);
  localsCache.set(fn.startIndex, locals);
  return locals;
}

/** The receiver expression a bare identifier stands for at `node`. */
function identifierType(node: SyntaxNode, ctx: ExtractorContext): string {
  const name = getNodeText(node, ctx.source);
  if (name === 'self' || name === 'super') return name;
  const fn = enclosingFunction(node);
  if (fn) {
    const at = node.startIndex;
    let hit: LocalBinding | undefined;
    for (const local of functionLocals(fn, ctx)) {
      if (local.name === name && local.at <= at && at < local.end && (!hit || local.at >= hit.at)) hit = local;
    }
    if (hit) return hit.type() ?? '?';
  }
  return name;
}

/**
 * The receiver expression (see the header) for an expression node, or null
 * when the expression has no static type worth following (a literal, a
 * node path, an operator other than `as`).
 */
function expressionType(node: SyntaxNode, ctx: ExtractorContext, depth = 0): string | null {
  if (depth > 12) return null;
  const source = ctx.source;
  switch (node.type) {
    case 'identifier':
      return identifierType(node, ctx);
    case 'parenthesized_expression':
    case 'await_expression': {
      const inner = node.namedChildren[node.namedChildren.length - 1];
      return inner ? expressionType(inner, ctx, depth + 1) : null;
    }
    case 'binary_operator': {
      const op = getChildByField(node, 'op');
      const right = getChildByField(node, 'right');
      const opText = op ? getNodeText(op, source) : getNodeText(node, source).match(/\sas\s/) ? 'as' : '';
      if (opText === 'as' && right) return `{${getNodeText(right, source).replace(/\s+/g, '')}}`;
      return null;
    }
    case 'call': {
      const callee = calleeName(node, source);
      if (callee === 'preload' || callee === 'load') {
        const path = firstStringArgument(node, source);
        return path ? `{${path}}` : null;
      }
      return callee && callee !== 'super' ? `${callee}()` : null;
    }
    case 'subscript': {
      const base = node.namedChildren[0];
      const over = base ? expressionType(base, ctx, depth + 1) : null;
      return over ? `${over}[]` : null;
    }
    case 'attribute':
      return attributeChain(node, ctx, depth).type;
    default:
      return null;
  }
}

/**
 * Walk an `attribute` chain (`a.b().c[0].d`) left to right: the receiver
 * expression each segment is applied to, and the chain's own type.
 */
/** Links of one attribute chain whose receivers are typed. */
const MAX_CHAIN = 32;

function attributeChain(
  node: SyntaxNode,
  ctx: ExtractorContext,
  depth = 0,
  visit?: (segment: SyntaxNode, receiver: string | null, index: number) => void,
): { type: string | null } {
  const kids = node.namedChildren;
  const head = kids[0];
  let type = head ? expressionType(head, ctx, depth + 1) : null;
  for (let i = 1; i < kids.length; i++) {
    const seg = kids[i]!;
    if (i > MAX_CHAIN) type = null; // past this, receivers are not typed (each would be O(chain))
    visit?.(seg, type, i);
    const nameNode = seg.type === 'identifier' ? seg : seg.namedChildren.find((c) => c.type === 'identifier');
    const name = nameNode ? getNodeText(nameNode, ctx.source) : '';
    if (!type || !name) {
      type = null;
      continue;
    }
    if (seg.type === 'identifier') type = `${type}.${name}`;
    else if (seg.type === 'attribute_call') type = `${type}.${name}()`;
    else if (seg.type === 'attribute_subscript') type = `${type}.${name}[]`;
    else type = null;
  }
  return { type };
}

// ---------------------------------------------------------------------------
// Signals and handlers
// ---------------------------------------------------------------------------

/**
 * A callable argument (`_on_x`, `obj._on_x`, `_on_x.bind(1)`,
 * `Callable(obj, "_on_x")`) → the handler it names, as a receiver-qualified
 * reference name (`self._on_x`, `model._on_x`); null for a lambda or
 * anything else without a static target.
 */
function handlerName(arg: SyntaxNode, ctx: ExtractorContext): string | null {
  const source = ctx.source;
  if (arg.type === 'identifier') {
    const type = identifierType(arg, ctx);
    // A local holding a Callable has no static target.
    return type === getNodeText(arg, source) ? `self.${type}` : null;
  }
  if (arg.type === 'call' && calleeName(arg, source) === 'Callable') {
    const args = callArguments(arg);
    const target = args[0];
    const method = nameLiteral(args[1], source);
    const receiver = target ? expressionType(target, ctx) : null;
    return receiver && method ? `${receiver}.${method}` : null;
  }
  if (arg.type === 'attribute') {
    const kids = arg.namedChildren;
    const last = kids[kids.length - 1];
    // `_on_x.bind(…)` / `.unbind(n)` — the bound method is the handler.
    if (last?.type === 'attribute_call' && kids.length >= 2) {
      const methodNode = last.namedChildren.find((c) => c.type === 'identifier');
      const method = methodNode ? getNodeText(methodNode, source) : '';
      if (method !== 'bind' && method !== 'unbind') return null;
      if (kids.length === 2) return kids[0] ? handlerName(kids[0], ctx) : null;
      const prefix = kids.slice(0, -1);
      const owner = prefix.slice(0, -1);
      const handler = prefix[prefix.length - 1];
      if (handler?.type !== 'identifier') return null;
      const receiver = chainPrefixType(owner, ctx);
      return receiver ? `${receiver}.${getNodeText(handler, source)}` : null;
    }
    if (last?.type === 'identifier') {
      const receiver = chainPrefixType(kids.slice(0, -1), ctx);
      return receiver ? `${receiver}.${getNodeText(last, source)}` : null;
    }
  }
  return null;
}

/** The type of the first `segments` of an attribute chain. */
function chainPrefixType(segments: SyntaxNode[], ctx: ExtractorContext): string | null {
  const head = segments[0];
  if (!head) return null;
  let type = expressionType(head, ctx);
  for (const seg of segments.slice(1)) {
    if (!type) return null;
    const nameNode = seg.type === 'identifier' ? seg : seg.namedChildren.find((c) => c.type === 'identifier');
    const name = nameNode ? getNodeText(nameNode, ctx.source) : '';
    if (!name) return null;
    if (seg.type === 'identifier') type = `${type}.${name}`;
    else if (seg.type === 'attribute_call') type = `${type}.${name}()`;
    else type = `${type}.${name}[]`;
  }
  return type;
}

/**
 * `emit_signal("name", …)` / `connect("name", handler)` — the string forms on
 * the implicit `self`. Claimed either way so the generic walker doesn't file a
 * `calls emit_signal` reference that resolves to nothing. Whether `name` is a
 * project signal (declared here or in a base script) or an engine one is the
 * resolver's call: `self.name` resolves only onto a declaration.
 */
function claimStringSignalReference(node: SyntaxNode, ctx: ExtractorContext, receiver = 'self'): boolean {
  const args = callArguments(node);
  // Only a literal first argument names the signal: `emit_signal(sig_var, "payload")` names none.
  const signalName = nameLiteral(args[0], ctx.source);
  if (!signalName) return true;
  addReference(ctx, node, `${receiver}.${signalName}`, 'references');
  const method = node.type === 'attribute_call'
    ? getNodeText(node.namedChildren.find((c) => c.type === 'identifier') ?? node, ctx.source)
    : calleeName(node, ctx.source);
  if (method === 'connect') {
    const name = args[1] ? handlerName(args[1], ctx) : null;
    // Filed at the same position as the signal, which is how a connect site
    // pairs each handler with its own signal (gdscript-signal-synthesizer).
    if (name) addReference(ctx, node, name, 'references');
  }
  return true;
}

/** Signal methods called on a signal (`sig.emit()`, `obj.sig.connect(h)`). */
const SIGNAL_METHODS = new Set(['emit', 'connect', 'disconnect', 'is_connected']);
/** Object methods taking a signal's name as a string (`obj.connect("sig", h)`). */
const STRING_SIGNAL_METHODS = new Set(['connect', 'disconnect', 'emit_signal', 'is_connected']);

/** Callable methods that run the method before them (`_go.call_deferred()`). */
const CALLABLE_CALLS = new Set(['call', 'call_deferred']);

/** `call("go")` / `call_deferred(&"go", …)` on `receiver`: a call of the method it names. */
function claimNamedCall(node: SyntaxNode, ctx: ExtractorContext, receiver: string): void {
  const name = nameLiteral(callArguments(node)[0], ctx.source);
  if (name && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) addReference(ctx, node, `${receiver}.${name}`, 'calls');
}

/**
 * A member call chain inside a body: `model.add_wall(w)`,
 * `Wall.make(2.0).area()`, `self.model.total()`, `Bus.map_changed.connect(h)`.
 * Every `attribute_call` segment files a `calls` reference named
 * `<receiver type>.<method>`; `.new()` names the class (`X.new`), and a
 * signal's `emit`/`connect` file a `references` edge onto the signal (plus
 * one onto the connected handler).
 */
function claimAttribute(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const source = ctx.source;
  const kids = node.namedChildren;
  attributeChain(node, ctx, 0, (seg, receiver, index) => {
    if (seg.type !== 'attribute_call') return;
    const methodNode = seg.namedChildren.find((c) => c.type === 'identifier');
    const method = methodNode ? getNodeText(methodNode, source) : '';
    if (!method) return;
    const typed = !!receiver && !receiver.startsWith('?'); // not an untyped (Variant) receiver
    const firstArg = callArguments(seg)[0];
    // `obj.connect("sig", handler)` / `obj.emit_signal("sig")` — on `obj`.
    if (STRING_SIGNAL_METHODS.has(method) && nameLiteral(firstArg, source)) {
      if (typed) claimStringSignalReference(seg, ctx, receiver!);
      return;
    }
    // `sig.emit(…)` / `obj.sig.connect(handler)` — the segment before names a
    // signal on the receiver before it (`self` for a bare one).
    const prev = kids[index - 1];
    // `obj.call_deferred("go")` is Object's own and runs `obj.go`. The string
    // may as well be an argument of a Callable's (`go.call("x")`): each is
    // filed, and only the one that is a method resolves.
    if (CALLABLE_CALLS.has(method) && typed) claimNamedCall(seg, ctx, receiver!);
    // `_go.call_deferred()` / `obj.go.call(…)` runs `go`.
    if (CALLABLE_CALLS.has(method) && prev?.type === 'identifier') {
      const callee = getNodeText(prev, source);
      if (index > 1) {
        const owner = chainPrefixType(kids.slice(0, index - 1), ctx);
        if (owner && !owner.startsWith('?')) addReference(ctx, seg, `${owner}.${callee}`, 'calls');
      } else if (receiver === callee && callee !== 'self' && callee !== 'super') {
        addReference(ctx, seg, callee, 'calls'); // not a local holding a Callable
      }
      return;
    }
    if (SIGNAL_METHODS.has(method) && prev?.type === 'identifier') {
      const owner = index === 1 ? 'self' : chainPrefixType(kids.slice(0, index - 1), ctx);
      if (owner && !owner.startsWith('?')) {
        addReference(ctx, seg, `${owner}.${getNodeText(prev, source)}`, 'references');
        const handler = method === 'connect' && firstArg ? handlerName(firstArg, ctx) : null;
        if (handler) addReference(ctx, seg, handler, 'references');
      }
      // Also filed as a call: a project method named `emit` (`out.emit(v)`
      // on a typed `out`) is one; on a signal it resolves to nothing.
    }
    if (!typed) return;
    addReference(ctx, seg, `${receiver}.${method}`, 'calls');
  });
  return true;
}

/**
 * A node-path reference from inside a script (`$Foo/Bar`,
 * `%Unique`, `get_node("…")`) — resolved onto the scene node the path names
 * (GDScript and Godot resources share a language family for exactly this).
 */
function addNodePathReference(ctx: ExtractorContext, node: SyntaxNode, path: string): void {
  const normalized = path.replace(/^\.?\/*/, '');
  if (!normalized) return;
  addReference(ctx, node, normalized, 'references');
}

/** `$Foo/Bar` / `%Unique` — the grammar's dedicated `get_node` node. Its path
 * segments are anonymous tokens (no named children), so take the node text:
 * `$Name`, `$/Root/Name`, `$%Unique`, `%Name`, quoted segments included. */
function claimShorthandNodePath(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const path = getNodeText(node, ctx.source)
    .trim()
    .replace(/^[%$]+/, '')
    .replace(/"([^"]*)"/g, '$1');
  if (!path) return false;
  addNodePathReference(ctx, node, path);
  return true;
}

/** preload/load, emit_signal/connect, get_node and `super(…)` — shared by both walkers. */
function claimGdscriptCall(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const callee = calleeName(node, ctx.source);
  if (callee === 'preload' || callee === 'load') {
    claimImport(node, ctx);
    return true;
  }
  if (callee === 'emit_signal' || callee === 'connect') {
    return claimStringSignalReference(node, ctx);
  }
  if (CALLABLE_CALLS.has(callee)) {
    claimNamedCall(node, ctx, 'self');
    return true;
  }
  if (callee === 'get_node' || callee === 'get_node_or_null' || callee === 'has_node') {
    const path = nodePathArgument(node, ctx.source);
    if (path) addNodePathReference(ctx, node, path);
    return true; // claimed either way: no bare `get_node` call ref
  }
  if (callee === 'super') {
    // `super(…)` runs the base's version of the method it is written in
    // (`_init` for a constructor).
    let fn: SyntaxNode | null = node.parent;
    while (fn && fn.type !== 'function_definition' && fn.type !== 'constructor_definition' && fn.type !== 'source') fn = fn.parent;
    const nameNode = fn?.type === 'function_definition' ? getChildByField(fn, 'name') : null;
    const method = fn?.type === 'constructor_definition' ? '_init' : nameNode ? getNodeText(nameNode, ctx.source) : '';
    if (method) addReference(ctx, node, `super.${method}`, 'calls');
    return true;
  }
  if (callee === 'Callable') {
    const name = handlerName(node, ctx);
    if (name) addReference(ctx, node, name, 'references');
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Classes and members
// ---------------------------------------------------------------------------

/** The base a script or inner class extends, as written: `Shape`, `Outer.Inner` or `res://x.gd`. */
function extendsTarget(stmt: SyntaxNode | null | undefined, source: string): string | null {
  if (!stmt) return null;
  // `extends "res://outer.gd".Inner` — a class inside the script at a path,
  // kept quoted so the path's own dots stay apart from the member names.
  const pathMember = findDescendant(stmt, 'attribute');
  if (pathMember?.namedChildren[0]?.type === 'string') {
    const [head, ...rest] = pathMember.namedChildren;
    const written = extractString(head!, source);
    const names = rest.map((c) => getNodeText(c, source));
    if (written && names.every((n) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(n))) return `"${written}".${names.join('.')}`;
  }
  const str = findDescendant(stmt, 'string') ?? (stmt.namedChildren.find((c) => c.type === 'string') || null);
  if (str) return extractString(str, source);
  const type = stmt.namedChildren.find((c) => c.type === 'type') ?? getChildByField(stmt, 'type');
  const text = type ? getNodeText(type, source).replace(/\s+/g, '') : '';
  return text || null;
}

/** Create a class node for a script or an inner class, wire its `extends`, and walk its body. */
function extractClassScope(
  ctx: ExtractorContext,
  node: SyntaxNode,
  name: string,
  base: string | null,
  members: SyntaxNode[],
  extra: Partial<Node> = {},
): void {
  const cls = ctx.createNode('class', name, node, {
    ...extra,
    ...(base ? { signature: `extends ${base}` } : {}),
  });
  if (!cls) {
    for (const child of members) ctx.visitNode(child);
    return;
  }
  if (base) {
    ctx.addUnresolvedReference({
      fromNodeId: cls.id,
      referenceName: base,
      referenceKind: 'extends',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }
  ctx.pushScope(cls.id);
  for (const child of members) ctx.visitNode(child);
  ctx.popScope();
}

/** `var x: T` / `const X = preload(…)` declared on a class — a property / constant node. */
function extractMember(node: SyntaxNode, ctx: ExtractorContext): void {
  const source = ctx.source;
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return;
  const declared = typeText(getChildByField(node, 'type'), source);
  const value = getChildByField(node, 'value');
  // An untyped member reassigned elsewhere in the script to another type is a Variant.
  const type = declared
    ? `{${declared}}`
    : value
      ? node.type === 'const_statement'
        ? expressionType(value, ctx)
        : initializerType(node, getNodeText(nameNode, source), value, ctx, 0, Number.MAX_SAFE_INTEGER)
      : null;
  const annotations = node.namedChildren
    .filter((c) => c.type === 'annotations')
    .flatMap((a) => a.namedChildren)
    .map((a) => getNodeText(a, source).trim().split('(')[0]!)
    .filter(Boolean);
  const isStatic = node.namedChildren.some((c) => c.type === 'static_keyword');
  const header = getNodeText(node, source).split('\n')[0]!.trim();
  const member = ctx.createNode(node.type === 'const_statement' ? 'constant' : 'property', getNodeText(nameNode, source), node, {
    signature: header.slice(0, 120),
    ...(type && type !== '?' ? { returnType: type } : {}),
    ...(isStatic ? { isStatic } : {}),
    ...(annotations.length ? { decorators: annotations } : {}),
  });
  // The initializer runs as the member's code (`var x := Foo.make()` →
  // the property calls make); setter/getter bodies too.
  if (member) ctx.pushScope(member.id);
  for (const child of node.namedChildren) {
    if (child === nameNode || child.type === 'type' || child.type === 'annotations') continue;
    ctx.walkInitializer(child);
  }
  if (member) ctx.popScope();
}

export const gdscriptExtractor: LanguageExtractor = {
  // GDScript functions: `func name(...)` — always members of the script
  // class (or an inner class), so they are extracted as methods.
  functionTypes: ['function_definition', 'constructor_definition'],
  classTypes: [],
  methodTypes: ['function_definition', 'constructor_definition'],
  interfaceTypes: [],
  structTypes: [],
  // enum blocks: `enum { A, B }` or `enum Name { A, B }`
  enumTypes: ['enum_definition'],
  typeAliasTypes: [],
  importTypes: [], // preload/load are function calls — handled in visitNode
  callTypes: ['call'],
  variableTypes: [], // class-level var/const are claimed in visitNode
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',

  // `func _init(…)` parses as a nameless constructor_definition.
  resolveName: (node: SyntaxNode) => (node.type === 'constructor_definition' ? '_init' : undefined),

  getSignature: (node: SyntaxNode, source: string) => {
    const params = getChildByField(node, 'parameters');
    return params ? getNodeText(params, source) : undefined;
  },

  // `-> T` as written (`Wall`, `Array[Wall]`); `void` / no annotation → none.
  getReturnType: (node: SyntaxNode, source: string) =>
    typeText(getChildByField(node, 'return_type'), source) ?? undefined,

  isStatic: (node: SyntaxNode) => node.namedChildren.some((c) => c.type === 'static_keyword'),

  // For function_definition inside a class, the class name is the receiver.
  // This is handled by the extraction framework via nodeStack context.
  getReceiverType: () => undefined,

  visitNode: (node: SyntaxNode, ctx) => {
    const source = ctx.source;

    // The script itself: one class spanning the file.
    if (node.type === 'source') {
      localsFile = '';
      assignmentsFile = '';
      const classNameStmt = node.namedChildren.find((c) => c.type === 'class_name_statement');
      const nameNode = classNameStmt ? getChildByField(classNameStmt, 'name') : null;
      const globalName = nameNode ? getNodeText(nameNode, source) : '';
      const extendsStmt = (classNameStmt && getChildByField(classNameStmt, 'extends')) ??
        node.namedChildren.find((c) => c.type === 'extends_statement');
      extractClassScope(
        ctx,
        node,
        globalName || ctx.filePath.split('/').pop()!,
        extendsTarget(extendsStmt, source),
        node.namedChildren,
        { isExported: !!globalName },
      );
      return true;
    }

    // Consumed by the script class above.
    if (node.type === 'class_name_statement' || node.type === 'extends_statement') return true;

    // `class Inner extends Base:` — a nested class with its own members.
    if (node.type === 'class_definition') {
      const nameNode = getChildByField(node, 'name');
      if (!nameNode) return false;
      const body = getChildByField(node, 'body');
      extractClassScope(
        ctx,
        node,
        getNodeText(nameNode, source),
        extendsTarget(getChildByField(node, 'extends'), source),
        body?.namedChildren ?? [],
      );
      return true;
    }

    // Signal declarations: `signal name(params)`. Indexed as a field so
    // emitters and subscribers have a findable declaration (the same choice
    // VB.NET events made).
    if (node.type === 'signal_statement') {
      const signalName = getChildByField(node, 'name');
      if (signalName) {
        const params = getChildByField(node, 'parameters');
        ctx.createNode('field', getNodeText(signalName, source), node, {
          signature: params ? getNodeText(params, source) : undefined,
        });
      }
      return true;
    }

    // Class-level `var` / `const`.
    if ((node.type === 'variable_statement' || node.type === 'const_statement') && topNode(ctx)?.kind === 'class') {
      extractMember(node, ctx);
      return true;
    }

    // `$Foo/Bar` / `%Unique` — the grammar parses the shorthand as a dedicated
    // `get_node` node; file the scene-node reference it names.
    if (node.type === 'get_node') {
      return claimShorthandNodePath(node, ctx);
    }

    if (node.type === 'call') {
      return claimGdscriptCall(node, ctx);
    }

    return false;
  },

  // Function bodies are walked by a separate walker that never reaches
  // visitNode — member calls, signal emit/connect and preload call sites
  // inside functions are claimed here.
  visitBodyNode: (node: SyntaxNode, ctx) => {
    if (node.type === 'call') {
      return claimGdscriptCall(node, ctx);
    }
    if (node.type === 'get_node') {
      return claimShorthandNodePath(node, ctx);
    }
    if (node.type === 'attribute') {
      return claimAttribute(node, ctx);
    }
    return false;
  },
};
