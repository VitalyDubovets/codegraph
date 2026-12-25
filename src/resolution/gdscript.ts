/**
 * GDScript receiver-type resolution.
 *
 * The GDScript extractor (src/extraction/languages/gdscript.ts) turns every
 * script into a class and files each member call with its receiver's static
 * type spelled as a small expression (`model.add_wall`, `Wall.make().area`,
 * `walls[*].area`, `{res://core/map_model.gd}.new`). This module evaluates
 * those expressions against the graph — the class a script declares with
 * `class_name`, a script reached by path (`preload`, `extends "res://…"`),
 * an autoload singleton from `project.godot`, an inner class, a typed member
 * (`var model: MapModel`), a method's declared `-> T`, an `Array[T]`'s
 * element — and looks the member up on that class and its `extends` chain.
 *
 * A receiver whose type is known decides the reference outright: a member the
 * project declares, or nothing (an engine method on an engine type, a typo).
 * Untyped (Variant) code is not inferred; its calls are not filed at all.
 */
import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/** The static type of a GDScript expression, as far as the graph knows it. */
type GdType =
  /** A project script or inner class. */
  | { k: 'class'; node: Node }
  /** `Array[T]`: T is evaluated where the annotation was written. */
  | { k: 'array'; elem: string; scope: Scope }
  /** `Dictionary[K, V]`. */
  | { k: 'dict'; key: string; value: string; scope: Scope }
  /** A packed scene (`preload("res://x.tscn")`): `instantiate()` gives its root script's class. */
  | { k: 'scene'; root: Node | null }
  /**
   * A type the project does not declare: an engine class or builtin. `name`
   * is set when the code declared it by name (`var t: Timer`), unset for an
   * engine call's result or an engine member.
   */
  | { k: 'engine'; name?: string }
  /** Unknown — no static type. */
  | null;

/** Where names in an expression are looked up: a class's scope, in a file. */
interface Scope {
  cls: Node | null;
  file: string;
}

type Step = { op: 'field'; name: string } | { op: 'call'; name: string } | { op: 'index' } | { op: 'iter' };

interface Expr {
  atom: { kind: 'name' | 'call' | 'type' | 'unknown'; text: string };
  steps: Step[];
}

const ENGINE: GdType = { k: 'engine' };
/** A GDScript identifier (Unicode letters allowed), at the start of a string / as a whole string. */
const IDENT = /^[\p{L}_][\p{L}\p{N}_]*/u;
const IDENT_ONLY = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const engineType = (name: string): GdType => ({ k: 'engine', name });

/**
 * Engine classes a script commonly extends, so a value declared as one may
 * well be a project script carrying the signal (`other: Node` →
 * `other.data_loaded`). A more specific engine type (`Timer`, `Tween`)
 * holds the engine's own signals.
 */
const GENERIC_BASES = new Set(['Object', 'Node', 'RefCounted']);
/** Engine roots a `Node`-typed value can never hold. */
const NON_NODE_ROOTS = new Set(['Object', 'RefCounted', 'Resource']);
const MAX_DEPTH = 24;

/** Array methods returning an element / the same array. */
const ARRAY_ELEMENT_METHODS = new Set(['front', 'back', 'pop_back', 'pop_front', 'pop_at', 'pick_random', 'get', 'max', 'min']);
const ARRAY_SELF_METHODS = new Set(['duplicate', 'filter', 'slice']);

// ---------------------------------------------------------------------------
// Per-context memos
// ---------------------------------------------------------------------------

interface Memo {
  globalClasses: Map<string, Node | null>;
  allGlobalClasses: Map<string, Node[]>;
  bases: Map<string, GdType>;
  memberTypes: Map<string, GdType>;
  godotRoots: Map<string, string>;
  autoloads: Map<string, Map<string, string>>;
  sceneScripts: Map<string, string | null>;
  fileClasses: Map<string, Node[]>;
  members: Map<string, Node | null>;
  busy: Set<string>;
}

const MEMOS = new WeakMap<ResolutionContext, Memo>();

function memo(context: ResolutionContext): Memo {
  let m = MEMOS.get(context);
  if (!m) {
    m = {
      globalClasses: new Map(),
      allGlobalClasses: new Map(),
      bases: new Map(),
      memberTypes: new Map(),
      godotRoots: new Map(),
      autoloads: new Map(),
      sceneScripts: new Map(),
      fileClasses: new Map(),
      members: new Map(),
      busy: new Set(),
    };
    MEMOS.set(context, m);
  }
  return m;
}

export function clearGdscriptMemos(context: ResolutionContext): void {
  MEMOS.delete(context);
}

// ---------------------------------------------------------------------------
// Expression parsing
// ---------------------------------------------------------------------------

/** Parse a receiver expression (see the extractor's header for the grammar). */
export function parseGdExpr(text: string): Expr | null {
  let i = 0;
  let atom: Expr['atom'];
  if (text.startsWith('{')) {
    const end = text.indexOf('}');
    if (end < 0) return null;
    atom = { kind: 'type', text: text.slice(1, end) };
    i = end + 1;
  } else if (text.startsWith('?')) {
    atom = { kind: 'unknown', text: '?' };
    i = 1;
  } else {
    const m = IDENT.exec(text);
    if (!m) return null;
    i = m[0].length;
    if (text.startsWith('()', i)) {
      atom = { kind: 'call', text: m[0] };
      i += 2;
    } else {
      atom = { kind: 'name', text: m[0] };
    }
  }
  const steps: Step[] = [];
  while (i < text.length) {
    if (text.startsWith('[*]', i)) {
      steps.push({ op: 'iter' });
      i += 3;
    } else if (text.startsWith('[]', i)) {
      steps.push({ op: 'index' });
      i += 2;
    } else if (text[i] === '.') {
      const m = IDENT.exec(text.slice(i + 1));
      if (!m) return null;
      i += 1 + m[0].length;
      if (text.startsWith('()', i)) {
        steps.push({ op: 'call', name: m[0] });
        i += 2;
      } else {
        steps.push({ op: 'field', name: m[0] });
      }
    } else {
      return null;
    }
  }
  return { atom, steps };
}

// ---------------------------------------------------------------------------
// Classes, paths and project settings
// ---------------------------------------------------------------------------

function isGdClass(n: Node): boolean {
  return n.kind === 'class' && n.language === 'gdscript';
}

/** A script's own class (not an inner one): its qualified name has no scope. */
function isScriptClass(n: Node): boolean {
  return isGdClass(n) && !n.qualifiedName.includes('::');
}

/** The GDScript classes a file declares (its script class and inner classes). */
function classesInFile(filePath: string, context: ResolutionContext): Node[] {
  const m = memo(context);
  let classes = m.fileClasses.get(filePath);
  if (!classes) {
    classes = context.getNodesInFile(filePath).filter(isGdClass);
    m.fileClasses.set(filePath, classes);
  }
  return classes;
}

function scriptClassOfFile(filePath: string, context: ResolutionContext): Node | null {
  return classesInFile(filePath, context).find(isScriptClass) ?? null;
}

/** The class an inner class is declared in. */
function outerClass(cls: Node, context: ResolutionContext): Node | null {
  const sep = cls.qualifiedName.lastIndexOf('::');
  if (sep < 0) return null;
  const outer = cls.qualifiedName.slice(0, sep);
  return classesInFile(cls.filePath, context).find((n) => n.qualifiedName === outer) ?? null;
}

/** The innermost class whose range holds `line` in `filePath`. */
function classAt(filePath: string, line: number, context: ResolutionContext): Node | null {
  let best: Node | null = null;
  for (const n of classesInFile(filePath, context)) {
    if (n.startLine > line || n.endLine < line) continue;
    if (!best || n.endLine - n.startLine < best.endLine - best.startLine) best = n;
  }
  return best;
}

/**
 * The global class with this `class_name` in the Godot project `fromFile`
 * belongs to (a repository may hold several), if exactly one script there
 * declares it.
 */
function globalClass(name: string, fromFile: string, context: ResolutionContext): Node | null {
  const m = memo(context);
  const root = godotRoot(fromFile, context);
  const key = `${root}|${name}`;
  if (m.globalClasses.has(key)) return m.globalClasses.get(key)!;
  let all = m.allGlobalClasses.get(name);
  if (!all) {
    all = context.getNodesByName(name).filter((n) => isScriptClass(n) && n.isExported);
    m.allGlobalClasses.set(name, all);
  }
  const hits = all.filter((n) => godotRoot(n.filePath, context) === root);
  const found = hits.length === 1 ? hits[0]! : null;
  m.globalClasses.set(key, found);
  return found;
}

/** The directory holding the `project.godot` above `filePath` ('' for the index root). */
function godotRoot(filePath: string, context: ResolutionContext): string {
  const m = memo(context);
  let dir = path.posix.dirname(filePath);
  const seen: string[] = [];
  let root = '';
  for (;;) {
    const cached = m.godotRoots.get(dir);
    if (cached !== undefined) {
      root = cached;
      break;
    }
    seen.push(dir);
    const candidate = dir === '.' || dir === '' ? 'project.godot' : `${dir}/project.godot`;
    if (context.fileExists(candidate)) {
      root = dir === '.' ? '' : dir;
      break;
    }
    if (dir === '.' || dir === '' || dir === '/') break;
    dir = path.posix.dirname(dir);
  }
  for (const d of seen) m.godotRoots.set(d, root);
  return root;
}

/** A script path as written (`res://a/b.gd`, `b.gd`) → its project-relative path. */
function projectPath(written: string, fromFile: string, context: ResolutionContext): string | null {
  if (written.startsWith('uid://')) return null;
  if (written.startsWith('res://')) {
    const root = godotRoot(fromFile, context);
    const rest = written.slice('res://'.length);
    return path.posix.normalize(root ? `${root}/${rest}` : rest);
  }
  if (written.includes('://')) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), written));
}

/** The script a scene's root node runs, from the `.tscn` text: its own, or that of the scene it instances. */
function sceneRootScript(scenePath: string, context: ResolutionContext): string | null {
  const m = memo(context);
  if (m.sceneScripts.has(scenePath)) return m.sceneScripts.get(scenePath)!;
  m.sceneScripts.set(scenePath, null); // cycle guard
  let result: string | null = null;
  const text = context.readFile(scenePath);
  if (text) {
    const resources = new Map<string, string>();
    for (const r of text.matchAll(/^\[ext_resource\b([^\]]*)\]/gm)) {
      const attrs = r[1]!;
      const p = /\bpath="([^"]+)"/.exec(attrs)?.[1];
      const id = /\bid="?([^"\s\]]+)"?/.exec(attrs)?.[1];
      if (p && id) resources.set(id, p);
    }
    const root = /^(\[node\b(?!.*\bparent=).*\])[ \t]*\r?$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text);
    const own = root && /^\s*script\s*=(.*)$/m.exec(root[2]!)?.[1];
    const from = own ?? (root && /\binstance=(.*)/.exec(root[1]!)?.[1]);
    const id = from && /^\s*ExtResource\(\s*"?([^")\s]+)"?\s*\)/.exec(from)?.[1];
    const written = id ? resources.get(id) : undefined;
    const file = written ? projectPath(written, scenePath, context) : null;
    result = file?.endsWith('.tscn') ? sceneRootScript(file, context) : file;
  }
  m.sceneScripts.set(scenePath, result);
  return result;
}

/** The class of the script at a written path (a scene stands for its root's script). */
function scriptAt(written: string, fromFile: string, context: ResolutionContext): Node | null {
  let file = projectPath(written, fromFile, context);
  if (!file) return null;
  if (file.endsWith('.tscn')) file = sceneRootScript(file, context);
  return file ? scriptClassOfFile(file, context) : null;
}

/** `[autoload]` singletons of the Godot project `fromFile` belongs to: name → written path. */
function autoloads(fromFile: string, context: ResolutionContext): Map<string, string> {
  const root = godotRoot(fromFile, context);
  const m = memo(context);
  let map = m.autoloads.get(root);
  if (map) return map;
  map = new Map();
  const text = context.readFile(root ? `${root}/project.godot` : 'project.godot');
  if (text) {
    let inAutoload = false;
    for (const line of text.split(/\r?\n/)) {
      const section = /^\s*\[([^\]]+)\]/.exec(line);
      if (section) {
        inAutoload = section[1]!.trim() === 'autoload';
        continue;
      }
      if (!inAutoload) continue;
      // `Name="*res://…"` — the `*` makes it a global singleton; without it the
      // node is loaded but not reachable by name.
      const entry = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=\s*"\*([^"]+)"/u.exec(line);
      if (entry) map.set(entry[1]!, entry[2]!);
    }
  }
  m.autoloads.set(root, map);
  return map;
}

function autoloadClass(name: string, fromFile: string, context: ResolutionContext): Node | null {
  const written = autoloads(fromFile, context).get(name);
  return written ? scriptAt(written, path.posix.join(godotRoot(fromFile, context) || '.', 'project.godot'), context) : null;
}

// ---------------------------------------------------------------------------
// Members and the extends chain
// ---------------------------------------------------------------------------

/** What a class extends: a project class, or ENGINE (an engine class / nothing found). */
function baseOf(cls: Node, context: ResolutionContext): GdType {
  const m = memo(context);
  if (m.bases.has(cls.id)) return m.bases.get(cls.id)!;
  m.bases.set(cls.id, ENGINE); // cycle guard
  const written = /^extends\s+(.+)$/.exec(cls.signature ?? '')?.[1]?.trim();
  let base: GdType = ENGINE;
  if (written) {
    const t = typeNamed(written, { cls: outerClass(cls, context), file: cls.filePath }, context, 0);
    if (t?.k === 'class' && t.node.id !== cls.id) base = t;
  }
  m.bases.set(cls.id, base);
  return base;
}

/** `cls`, then each class it extends, nearest first. */
function* chain(cls: Node, context: ResolutionContext): Generator<Node> {
  const seen = new Set<string>();
  let cur: Node | null = cls;
  while (cur && !seen.has(cur.id) && seen.size < 16) {
    seen.add(cur.id);
    yield cur;
    const base = baseOf(cur, context);
    cur = base?.k === 'class' ? base.node : null;
  }
}

/** A member declared directly on `cls`. */
function ownMember(cls: Node, name: string, kinds: ReadonlySet<string>, context: ResolutionContext): Node | null {
  const m = memo(context);
  const key = `${cls.id}|${name}|${[...kinds].join(',')}`;
  let hit = m.members.get(key);
  if (hit === undefined) {
    hit = context.getNodesByQualifiedName(`${cls.qualifiedName}::${name}`)
      .find((n) => n.filePath === cls.filePath && n.language === 'gdscript' && kinds.has(n.kind)) ?? null;
    m.members.set(key, hit);
  }
  return hit;
}

/** A member of `cls` or a class it extends, with the class declaring it. */
function member(cls: Node, name: string, kinds: ReadonlySet<string>, context: ResolutionContext): { node: Node; owner: Node } | null {
  for (const c of chain(cls, context)) {
    const hit = ownMember(c, name, kinds, context);
    if (hit) return { node: hit, owner: c };
  }
  return null;
}

const METHOD = new Set(['method', 'function']);
const VALUE = new Set(['property', 'constant']);
const INNER = new Set(['class']);
/** What a `references` ref names: a signal (a `field`) or a handler method. */
const SIGNAL_OR_HANDLER = new Set(['method', 'function', 'field']);

/** The type a property / constant holds, from the expression the extractor stored. */
function valueType(value: Node, owner: Node, context: ResolutionContext, depth: number): GdType {
  const m = memo(context);
  if (m.memberTypes.has(value.id)) return m.memberTypes.get(value.id)!;
  if (m.busy.has(value.id) || !value.returnType) return null;
  m.busy.add(value.id);
  const expr = parseGdExpr(value.returnType);
  const t = expr ? evalExpr(expr, { cls: owner, file: owner.filePath }, context, depth + 1) : null;
  m.busy.delete(value.id);
  m.memberTypes.set(value.id, t);
  return t;
}

/** What a method returns, from its declared `-> T`. */
function returnType(method: Node, owner: Node, context: ResolutionContext, depth: number): GdType {
  if (!method.returnType) return null;
  return typeNamed(method.returnType, { cls: owner, file: owner.filePath }, context, depth + 1);
}

/**
 * A name in a type position or as an expression head that names a type: an
 * inner class or a constant (a `preload` alias) of the scope or a class around
 * it, then a global `class_name`.
 */
function scopeTypeName(name: string, scope: Scope, context: ResolutionContext, depth: number): GdType {
  for (let c = scope.cls; c; c = outerClass(c, context)) {
    for (const k of chain(c, context)) {
      const inner = ownMember(k, name, INNER, context);
      if (inner) return { k: 'class', node: inner };
      const constant = ownMember(k, name, CONSTANT, context);
      if (constant) return valueType(constant, k, context, depth);
      // `enum Door { … }` — an int, whatever global class shares its name.
      if (ownMember(k, name, ENUM, context)) return engineType('int');
    }
  }
  const global = globalClass(name, scope.file, context);
  return global ? { k: 'class', node: global } : null;
}
const CONSTANT = new Set(['constant']);
const ENUM = new Set(['enum']);

/** A type as written in an annotation: `Wall`, `Outer.Inner`, `Array[Wall]`, `res://x.gd`. */
function typeNamed(written: string, scope: Scope, context: ResolutionContext, depth: number): GdType {
  if (depth > MAX_DEPTH) return null;
  const quotedPath = /^"([^"]+)"((?:\.[\p{L}_][\p{L}\p{N}_]*)+)$/u.exec(written.trim());
  if (quotedPath) {
    let t = typeNamed(quotedPath[1]!, scope, context, depth + 1);
    for (const part of quotedPath[2]!.slice(1).split('.')) {
      if (t?.k !== 'class') return t === null ? null : ENGINE;
      t = staticMember(t.node, part, context, depth);
    }
    return t;
  }
  const text = written.trim().replace(/^["']|["']$/g, '');
  if (!text) return null;
  if (text.includes('://') || /\.(gd|tscn|scn)$/.test(text)) {
    if (/\.t?scn$/.test(text)) {
      const scene = projectPath(text, scope.file, context);
      const script = scene ? sceneRootScript(scene, context) : null;
      return { k: 'scene', root: script ? scriptClassOfFile(script, context) : null };
    }
    const cls = scriptAt(text, scope.file, context);
    return cls ? { k: 'class', node: cls } : null;
  }
  const generic = /^([\p{L}_][\p{L}\p{N}_]*)\[(.*)\]$/u.exec(text);
  if (generic) {
    const args = splitTopLevel(generic[2]!);
    if (generic[1] === 'Array' && args.length === 1) return { k: 'array', elem: args[0]!, scope };
    if (generic[1] === 'Dictionary' && args.length === 2) return { k: 'dict', key: args[0]!, value: args[1]!, scope };
    return engineType(generic[1]!);
  }
  const parts = text.split('.');
  let t = scopeTypeName(parts[0]!, scope, context, depth);
  if (!t) return parts.length === 1 && IDENT_ONLY.test(text) ? engineType(text) : null;
  for (const part of parts.slice(1)) {
    if (t?.k !== 'class') return t === null ? null : ENGINE;
    t = staticMember(t.node, part, context, depth);
  }
  return t;
}

/** `Outer.Inner` / `Outer.CONST` — a member reached through a class name. */
function staticMember(cls: Node, name: string, context: ResolutionContext, depth: number): GdType {
  for (const k of chain(cls, context)) {
    const inner = ownMember(k, name, INNER, context);
    if (inner) return { k: 'class', node: inner };
    const value = ownMember(k, name, VALUE, context);
    if (value) return valueType(value, k, context, depth);
  }
  return ENGINE;
}

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** A bare name in an expression: a member of the class (or a class around it), a type, an autoload. */
function nameType(name: string, scope: Scope, context: ResolutionContext, depth: number): GdType {
  for (let c = scope.cls; c; c = outerClass(c, context)) {
    const value = member(c, name, VALUE, context);
    // An inner class sees an outer class's constants and static vars, not its instance.
    if (value && (c === scope.cls || value.node.kind === 'constant' || value.node.isStatic)) {
      return valueType(value.node, value.owner, context, depth);
    }
  }
  const type = scopeTypeName(name, scope, context, depth);
  if (type) return type;
  const singleton = autoloadClass(name, scope.file, context);
  if (singleton) return { k: 'class', node: singleton };
  // An engine class or singleton (`Input`, `OS`) — or an engine member of
  // the script's own base (`owner`, `position`).
  return ENGINE;
}

/** A method callable bare inside `scope`: the class's own or inherited, or a static one of a class around it. */
function bareMethod(name: string, scope: Scope, context: ResolutionContext): { node: Node; owner: Node } | null {
  for (let c = scope.cls; c; c = outerClass(c, context)) {
    const hit = member(c, name, METHOD, context);
    // An outer class's instance methods are out of an inner class's reach.
    if (hit && (c === scope.cls || hit.node.isStatic)) return hit;
  }
  return null;
}

/** The engine class a project class's `extends` chain ends on (`RefCounted` when unstated). */
function engineRoot(cls: Node, context: ResolutionContext): string {
  let last = cls;
  for (const k of chain(cls, context)) last = k;
  const written = /^extends\s+(.+)$/.exec(last.signature ?? '')?.[1]?.trim();
  return written && IDENT_ONLY.test(written) ? written : 'RefCounted';
}

function evalExpr(expr: Expr, scope: Scope, context: ResolutionContext, depth: number): GdType {
  if (depth > MAX_DEPTH) return null;
  let t: GdType;
  const { atom } = expr;
  if (atom.kind === 'unknown') return null;
  if (atom.kind === 'type') t = typeNamed(atom.text, scope, context, depth);
  else if (atom.kind === 'call') {
    const method = bareMethod(atom.text, scope, context);
    if (method) t = returnType(method.node, method.owner, context, depth);
    else t = /^[A-Z]/.test(atom.text) ? typeNamed(atom.text, scope, context, depth) : ENGINE;
  } else if (atom.text === 'self') t = scope.cls ? { k: 'class', node: scope.cls } : null;
  else if (atom.text === 'super') t = scope.cls ? baseOf(scope.cls, context) : null;
  else t = nameType(atom.text, scope, context, depth);

  for (const step of expr.steps) {
    if (!t) return null;
    t = applyStep(t, step, context, depth);
  }
  return t;
}

function applyStep(t: NonNullable<GdType>, step: Step, context: ResolutionContext, depth: number): GdType {
  switch (t.k) {
    case 'engine':
      return ENGINE;
    case 'scene':
      return step.op === 'call' && step.name === 'instantiate' && t.root ? { k: 'class', node: t.root } : ENGINE;
    case 'array': {
      const elem = () => typeNamed(t.elem, t.scope, context, depth + 1);
      if (step.op === 'index' || step.op === 'iter') return elem();
      if (step.op === 'call' && ARRAY_ELEMENT_METHODS.has(step.name)) return elem();
      if (step.op === 'call' && ARRAY_SELF_METHODS.has(step.name)) return t;
      return ENGINE;
    }
    case 'dict': {
      if (step.op === 'index') return typeNamed(t.value, t.scope, context, depth + 1);
      if (step.op === 'iter') return typeNamed(t.key, t.scope, context, depth + 1);
      if (step.op === 'call' && step.name === 'get') return typeNamed(t.value, t.scope, context, depth + 1);
      if (step.op === 'call' && step.name === 'keys') return { k: 'array', elem: t.key, scope: t.scope };
      if (step.op === 'call' && step.name === 'values') return { k: 'array', elem: t.value, scope: t.scope };
      return ENGINE;
    }
    case 'class': {
      if (step.op === 'index' || step.op === 'iter') return null;
      if (step.op === 'call') {
        if (step.name === 'new') return t;
        const method = member(t.node, step.name, METHOD, context);
        return method ? returnType(method.node, method.owner, context, depth) : ENGINE;
      }
      const field = step.name;
      for (const k of chain(t.node, context)) {
        const value = ownMember(k, field, VALUE, context);
        if (value) return valueType(value, k, context, depth);
        const inner = ownMember(k, field, INNER, context);
        if (inner) return { k: 'class', node: inner };
      }
      return ENGINE;
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function resolved(ref: UnresolvedRef, target: Node, extra: Partial<ResolvedRef> = {}): ResolvedRef {
  return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'instance-method', ...extra };
}

/** Split `<receiver>.<member>` at the last top-level dot. */
function splitMember(name: string): { receiver: Expr; member: string } | null {
  const expr = parseGdExpr(name);
  const last = expr?.steps[expr.steps.length - 1];
  if (!expr || last?.op !== 'field') return null;
  return { receiver: { atom: expr.atom, steps: expr.steps.slice(0, -1) }, member: (last as { name: string }).name };
}

/**
 * Resolve a GDScript reference the extractor filed with a static receiver.
 * Returns a match, `null` when the reference is decided to point at nothing
 * the project declares, or `undefined` to leave it to the generic strategies
 * (imports, node paths into scenes, …).
 */
export function matchGdscriptRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  const name = ref.referenceName;
  if (ref.language === 'godot_resource' && ref.referenceKind === 'calls') {
    // A scene's `[connection]`: `<script or scene on the to node>::<handler>`.
    const at = name.lastIndexOf('::');
    const cls = at > 0 ? scriptAt(name.slice(0, at), ref.filePath, context) : null;
    const handler = cls && member(cls, name.slice(at + 2), METHOD, context);
    return handler ? resolved(ref, handler.node) : null;
  }
  if (ref.language !== 'gdscript') return undefined;

  if (ref.referenceKind === 'extends') {
    const from = context.getNodeById?.(ref.fromNodeId);
    const scope: Scope = { cls: from && isGdClass(from) ? outerClass(from, context) : null, file: ref.filePath };
    const t = typeNamed(name, scope, context, 0);
    return t?.k === 'class' && t.node.id !== ref.fromNodeId
      ? resolved(ref, t.node, { resolvedBy: 'qualified-name' })
      : null;
  }

  if (ref.referenceKind !== 'calls' && ref.referenceKind !== 'references') return undefined;
  if (name.includes('/') && !name.startsWith('{')) return undefined; // a node path

  const scope: Scope = { cls: classAt(ref.filePath, ref.line, context), file: ref.filePath };

  // A bare call: GDScript has no free functions, so it is a method of the
  // enclosing class (or one it extends), a static one of an outer class — or
  // an engine/global builtin (`print`, `str`, `get_tree`).
  if (ref.referenceKind === 'calls' && IDENT_ONLY.test(name)) {
    const method = bareMethod(name, scope, context);
    return method ? resolved(ref, method.node, { resolvedBy: 'exact-match' }) : null;
  }

  const split = splitMember(name);
  if (!split) return undefined;
  // A bare `references` name (a node path's last segment, a type) is not ours.
  const t = evalExpr(split.receiver, scope, context, 0);

  if (ref.referenceKind === 'calls') {
    if (t?.k !== 'class') return null;
    if (split.member === 'new') {
      // Construction: the class itself, plus the `_init` that runs.
      const init = member(t.node, '_init', METHOD, context);
      return resolved(ref, t.node, {
        edgeKind: 'instantiates',
        ...(init ? { alsoTargets: [{ targetNodeId: init.node.id }] } : {}),
      });
    }
    const method = member(t.node, split.member, METHOD, context);
    return method ? resolved(ref, method.node) : null;
  }

  // references: a signal (`obj.sig.connect`), a handler (`self._on_x`).
  if (t?.k === 'class') {
    const hit = member(t.node, split.member, SIGNAL_OR_HANDLER, context);
    return hit ? resolved(ref, hit.node) : null;
  }
  // A signal on a receiver typed as a generic engine base (`other: Node`) or
  // not typed at all: the project's one signal of that name, if there is one.
  // A specific engine type (`t: Timer`, `create_tween()`) has its own signals.
  if (t?.k !== 'engine' || !t.name || !GENERIC_BASES.has(t.name)) return null;
  const declared = t.name;
  const signals = context.getNodesByName(split.member).filter((n) => {
    if (n.kind !== 'field' || n.language !== 'gdscript') return false;
    const owner = classAt(n.filePath, n.startLine, context);
    const root = owner ? engineRoot(owner, context) : 'RefCounted';
    // A value declared as `Node` holds a node, so its signal is a node script's.
    return declared === 'Object' || root === declared || (declared === 'Node' && !NON_NODE_ROOTS.has(root));
  });
  return signals.length === 1 ? resolved(ref, signals[0]!, { confidence: 0.7, resolvedBy: 'exact-match' }) : null;
}
