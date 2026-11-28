#!/usr/bin/env bun
// Converts the UI, its tests and its build configs from Preact to React 19.
// Rewrites only what has one React spelling; everything else is printed as
// residue and left for hand fixes, so the conversion can be regenerated on a
// newer base by running this script and re-applying the hand-fix commits.
// `--check` changes nothing and exits 1 if any file would change.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SELF = path.relative(REPO_ROOT, fileURLToPath(import.meta.url));

const table = (entries) => Object.assign(Object.create(null), entries);

const MODULES = table({
  preact: 'react',
  'preact/hooks': 'react',
  'preact/compat': 'react',
  'preact/jsx-runtime': 'react',
  'preact/compat/client': 'react-dom/client',
  '@tanstack/preact-query': '@tanstack/react-query',
  'lucide-preact': 'lucide-react',
  '@testing-library/preact': '@testing-library/react',
});
const PREACT_CORE = new Set(['preact', 'preact/hooks', 'preact/compat', 'preact/jsx-runtime']);
const REACT_DOM_NAMES = new Set(['createPortal', 'flushSync']);
const RENAMED = table({ ComponentChildren: 'ReactNode', ComponentChild: 'ReactNode', VNode: 'ReactElement', h: 'createElement', TargetedEvent: 'SyntheticEvent', StateUpdater: 'SetStateAction' });
// The UI's global JSX namespace (ui/src/jsx.d.ts) already is React's.
const DROPPED = new Set(['JSX']);
const UNCONVERTIBLE = new Set(['render', 'hydrate', 'options', 'toChildArray']);

// Preact's global JSX namespace members that React types outside JSX.
const JSX_MEMBERS = table({
  CSSProperties: { name: 'CSSProperties' },
  TargetedEvent: { name: 'SyntheticEvent', typeArgs: 1 },
  TargetedPointerEvent: { name: 'PointerEvent', local: 'ReactPointerEvent' },
  TargetedKeyboardEvent: { name: 'KeyboardEvent', local: 'ReactKeyboardEvent' },
  TargetedMouseEvent: { name: 'MouseEvent', local: 'ReactMouseEvent' },
  TargetedDragEvent: { name: 'DragEvent', local: 'ReactDragEvent' },
  TargetedFocusEvent: { name: 'FocusEvent', local: 'ReactFocusEvent' },
  TargetedUIEvent: { name: 'UIEvent', local: 'ReactUIEvent' },
  TargetedWheelEvent: { name: 'WheelEvent', local: 'ReactWheelEvent' },
  TargetedInputEvent: { name: 'FormEvent' },
  KeyboardEventHandler: { name: 'KeyboardEventHandler' },
  FocusEventHandler: { name: 'FocusEventHandler' },
  MouseEventHandler: { name: 'MouseEventHandler' },
  PointerEventHandler: { name: 'PointerEventHandler' },
  HTMLAttributes: { name: 'HTMLAttributes' },
  ButtonHTMLAttributes: { name: 'ButtonHTMLAttributes' },
  InputHTMLAttributes: { name: 'InputHTMLAttributes' },
  SelectHTMLAttributes: { name: 'SelectHTMLAttributes' },
  TextareaHTMLAttributes: { name: 'TextareaHTMLAttributes' },
  SVGAttributes: { name: 'SVGAttributes' },
});

// Intrinsic-element attributes whose React spelling differs from the DOM's.
const ATTRIBUTES = table({
  class: 'className', for: 'htmlFor', onDblClick: 'onDoubleClick', onFocusIn: 'onFocus', onFocusOut: 'onBlur',
  tabindex: 'tabIndex', readonly: 'readOnly', maxlength: 'maxLength', minlength: 'minLength', autofocus: 'autoFocus',
  autocomplete: 'autoComplete', spellcheck: 'spellCheck', contenteditable: 'contentEditable', colspan: 'colSpan',
  rowspan: 'rowSpan', srcset: 'srcSet', crossorigin: 'crossOrigin', viewbox: 'viewBox', inputmode: 'inputMode',
  enterkeyhint: 'enterKeyHint', datetime: 'dateTime', enctype: 'encType', accesskey: 'accessKey',
  autocapitalize: 'autoCapitalize', srcdoc: 'srcDoc', novalidate: 'noValidate', playsinline: 'playsInline',
  allowfullscreen: 'allowFullScreen', preserveaspectratio: 'preserveAspectRatio',
});

const PACKAGES = {
  remove: ['preact', '@tanstack/preact-query', 'lucide-preact', '@testing-library/preact'],
  replace: table({
    preact: [['react', '19.3.1'], ['react-dom', '19.3.1']],
    '@tanstack/preact-query': [['@tanstack/react-query', '5.102.8']],
    'lucide-preact': [['lucide-react', '1.63.0']],
    '@testing-library/preact': [['@testing-library/dom', '10.4.2'], ['@testing-library/react', '16.3.3'], ['@types/react', '19.3.0'], ['@types/react-dom', '19.3.0']],
  }),
};

const isPreactSpecifier = (text) => text in MODULES;
const refersToPreact = (text) => /(^|[/=:'"])preact(\/|$|['"])/.test(text) || /^--jsx-import-source=preact$/.test(text);
const residue = [];
const note = (file, source, node, message) => {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  residue.push(`${file}:${line + 1}: ${message}`);
};

/** Deletes a run of list elements or properties with their separating comma, taking whole lines when the run owns them. */
function deletion(text, first, source, { listed = true, last = first } = {}) {
  let start = first.getStart(source);
  let end = last.getEnd();
  const after = listed && text.slice(end).match(/^\s*,[ \t]*/);
  if (after) end += after[0].length;
  else if (listed) {
    const before = text.slice(0, start).match(/,\s*$/);
    if (before) start -= before[0].length;
  }
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', end) === -1 ? text.length : text.indexOf('\n', end);
  const ownsStart = /^\s*$/.test(text.slice(lineStart, start));
  const ownsEnd = /^\s*$/.test(text.slice(end, lineEnd));
  if (ownsStart && ownsEnd) return { start: lineStart, end: Math.min(lineEnd + 1, text.length), text: '' };
  if (ownsEnd) start -= text.slice(0, start).match(/[ \t]*$/)[0].length;
  return { start, end, text: '' };
}

/** Deletions for the marked members of a list, one per run of consecutive members. */
function runDeletions(text, members, marked, source) {
  const edits = [];
  let run = [];
  const flush = () => {
    if (run.length > 0) edits.push(deletion(text, run[0], source, { last: run[run.length - 1] }));
    run = [];
  };
  for (const member of members) {
    if (marked(member)) run.push(member);
    else flush();
  }
  flush();
  return edits;
}

function apply(text, edits) {
  const outermost = edits.filter((edit) => edit.start === edit.end || !edits.some((other) => other !== edit && other.start <= edit.start && edit.end <= other.end
    && (other.end - other.start > edit.end - edit.start || edits.indexOf(other) < edits.indexOf(edit))));
  const sorted = outermost.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const edit of sorted) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

const propertyName = (node) => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : undefined;
const stringValue = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;

/** A property is Preact configuration when its value names Preact, or it is an object of only such properties. */
function isPreactProperty(node) {
  if (!ts.isPropertyAssignment(node)) return false;
  const value = node.initializer;
  const literal = stringValue(value);
  if (literal !== undefined) return refersToPreact(literal);
  if (ts.isArrayLiteralExpression(value)) return value.elements.length > 0 && value.elements.every((element) => refersToPreact(stringValue(element) ?? ''));
  if (ts.isObjectLiteralExpression(value)) return value.properties.length > 0 && value.properties.every(isPreactProperty);
  return false;
}

const isPreactFlag = (node) => /^--(jsx-import-source=preact|alias:[^=]+=preact)/.test(stringValue(node) ?? '');

function convertConfig(file, source, text, edits) {
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      edits.push(...runDeletions(text, node.properties, isPreactProperty, source));
      for (const property of node.properties) if (!isPreactProperty(property)) visit(property);
      return;
    }
    if (ts.isArrayLiteralExpression(node)) edits.push(...runDeletions(text, node.elements, isPreactFlag, source));
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectLiteralExpression(node.initializer)
      && node.initializer.properties.length > 0 && node.initializer.properties.every(isPreactProperty)) {
      note(file, source, node, `${node.name.getText(source)} holds only Preact aliases; its uses need a hand fix`);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const DYNAMIC_CORE_IMPORT = /import(Actual)?\s*(<[^>]*>)?\(\s*['"]preact(\/hooks|\/compat)?['"]/;

/** Local names bound to renamed Preact exports, from static imports and dynamic destructures. */
function collectRenames(source) {
  const renames = new Map();
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && PREACT_CORE.has(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const renamed = RENAMED[element.name.text];
          if (!element.propertyName && renamed) renames.set(element.name.text, renamed);
        }
      }
    }
    if (ts.isObjectBindingPattern(node) && ts.isVariableDeclaration(node.parent) && node.parent.initializer
      && DYNAMIC_CORE_IMPORT.test(node.parent.initializer.getText(source))) {
      for (const element of node.elements) {
        const renamed = !element.propertyName && ts.isIdentifier(element.name) ? RENAMED[element.name.text] : undefined;
        if (renamed) renames.set(element.name.text, renamed);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return renames;
}

function convertSource(file, text) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') || file.endsWith('.mts') ? ts.ScriptKind.TS : file.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const edits = [];
  const renames = collectRenames(source);
  const added = new Map();
  const require = (module, name, local, typeOnly) => {
    const key = `${module}\0${local}`;
    const existing = added.get(key);
    if (existing) existing.typeOnly &&= typeOnly;
    else added.set(key, { module, name, local, typeOnly });
  };
  let anchor;
  const nullableRefs = new Set();
  const mounts = new Set();

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !isPreactSpecifier(statement.moduleSpecifier.text)) continue;
    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!PREACT_CORE.has(from)) {
      edits.push({ start: statement.moduleSpecifier.getStart(source) + 1, end: statement.moduleSpecifier.getEnd() - 1, text: MODULES[from] });
      continue;
    }
    if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
      note(file, source, statement, `unconverted import form from ${from}`);
      continue;
    }
    const kept = [];
    for (const element of clause.namedBindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const local = element.name.text;
      const typeOnly = clause.isTypeOnly || element.isTypeOnly;
      if (imported === 'render' && mountsOnly(source, local)) {
        require('react-dom/client', 'createRoot', 'createRoot', false);
        require('react-dom', 'flushSync', 'flushSync', false);
        mounts.add(local);
        continue;
      }
      if (UNCONVERTIBLE.has(imported)) {
        kept.push(element.getText(source));
        note(file, source, element, `${imported} from ${from} has no React equivalent; hand fix`);
        continue;
      }
      if (DROPPED.has(imported) && !element.propertyName) continue;
      if (imported === 'RefObject') nullableRefs.add(local);
      const name = RENAMED[imported] ?? imported;
      const module = REACT_DOM_NAMES.has(imported) ? 'react-dom' : 'react';
      require(module, name, element.propertyName ? local : name, typeOnly);
    }
    if (kept.length > 0) {
      anchor ??= statement.getStart(source);
      edits.push({ start: clause.namedBindings.getStart(source), end: clause.namedBindings.getEnd(), text: `{ ${kept.join(', ')} }` });
    } else {
      const removal = deletion(text, statement, source, { listed: false });
      anchor ??= removal.start;
      edits.push(removal);
    }
  }

  const visit = (node) => {
    // String module references outside static imports: import(), typeof import(), vi.mock(), vi.importActual().
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isPreactSpecifier(node.text)
      && (ts.isCallExpression(node.parent) || ts.isLiteralTypeNode(node.parent) || ts.isExportDeclaration(node.parent))) {
      edits.push({ start: node.getStart(source) + 1, end: node.getEnd() - 1, text: MODULES[node.text] });
    }
    // `import('preact').ComponentChildren`
    if (ts.isImportTypeNode(node) && node.qualifier && ts.isIdentifier(node.qualifier)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal) && PREACT_CORE.has(argument.literal.text)) {
        const renamed = RENAMED[node.qualifier.text];
        if (renamed) edits.push({ start: node.qualifier.getStart(source), end: node.qualifier.getEnd(), text: renamed });
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent)
      && node.parent.parent.initializer && DYNAMIC_CORE_IMPORT.test(node.parent.parent.initializer.getText(source))) {
      const imported = (node.propertyName ?? node.name).getText(source);
      if (!node.propertyName && renames.has(imported)) edits.push({ start: node.name.getStart(source), end: node.name.getEnd(), text: renames.get(imported) });
      if (UNCONVERTIBLE.has(imported)) note(file, source, node, `${imported} from a dynamic Preact import; hand fix`);
    }
    // `JSX.TargetedPointerEvent<T>` and friends
    if (ts.isTypeReferenceNode(node) && ts.isQualifiedName(node.typeName) && ts.isIdentifier(node.typeName.left) && node.typeName.left.text === 'JSX') {
      const member = JSX_MEMBERS[node.typeName.right.text];
      if (member) {
        const local = member.local ?? member.name;
        require('react', member.name, local, true);
        edits.push({ start: node.typeName.getStart(source), end: node.typeName.getEnd(), text: local });
        if (member.typeArgs && node.typeArguments && node.typeArguments.length > member.typeArgs) {
          edits.push({ start: node.typeArguments[member.typeArgs - 1].getEnd(), end: node.typeArguments[node.typeArguments.length - 1].getEnd(), text: '' });
        }
      } else if (node.typeName.right.text !== 'Element' && node.typeName.right.text !== 'IntrinsicElements') {
        note(file, source, node, `JSX.${node.typeName.right.text} has no React mapping`);
      }
    }
    // The UMD global `preact.ComponentChildren`
    if (ts.isTypeReferenceNode(node) && ts.isQualifiedName(node.typeName) && ts.isIdentifier(node.typeName.left) && node.typeName.left.text === 'preact') {
      const renamed = RENAMED[node.typeName.right.text] ?? node.typeName.right.text;
      require('react', renamed, renamed, true);
      edits.push({ start: node.typeName.getStart(source), end: node.typeName.getEnd(), text: renamed });
    }
    // Preact's RefObject<T> holds T | null; React's holds exactly T.
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && nullableRefs.has(node.typeName.text) && node.typeArguments?.length === 1) {
      const argument = node.typeArguments[0];
      const nullable = argument.kind === ts.SyntaxKind.NullKeyword || (ts.isUnionTypeNode(argument) && argument.types.some((type) => ts.isLiteralTypeNode(type) && type.literal.kind === ts.SyntaxKind.NullKeyword));
      if (!nullable) {
        const wrapped = ts.isFunctionTypeNode(argument) || ts.isConditionalTypeNode(argument) || ts.isConstructorTypeNode(argument);
        if (wrapped) edits.push({ start: argument.getStart(source), end: argument.getStart(source), text: '(' });
        edits.push({ start: argument.getEnd(), end: argument.getEnd(), text: `${wrapped ? ')' : ''} | null` });
      }
    }
    // A Preact mount `render(tree, host)` becomes a React root, committed synchronously as Preact's is.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && mounts.has(node.expression.text)) {
      const [tree, host] = node.arguments;
      edits.push({ start: node.getStart(source), end: tree.getStart(source), text: `flushSync(() => createRoot(${host.getText(source)}).render(` });
      edits.push({ start: tree.getEnd(), end: node.getEnd(), text: '))' });
    }
    // React 19 requires an initial value.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useRef' && node.arguments.length === 0) {
      edits.push({ start: node.arguments.pos, end: node.arguments.end, text: 'undefined' });
    }
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const tag = node.parent.parent.tagName.getText(source);
      if (/^[a-z][a-z0-9]*$/.test(tag)) {
        const name = node.name.text;
        const react = ATTRIBUTES[name] ?? (/^[a-z]+(-[a-z]+)+$/.test(name) && !/^(aria|data)-/.test(name) ? name.replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : undefined);
        if (react) edits.push({ start: node.name.getStart(source), end: node.name.getEnd(), text: react });
        if (name === 'style' && node.initializer && ts.isStringLiteral(node.initializer)) note(file, source, node, 'string style attribute');
      }
    }
    if (ts.isIdentifier(node) && renames.has(node.text) && isReference(node)) {
      edits.push({ start: node.getStart(source), end: node.getEnd(), text: renames.get(node.text) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  convertConfig(file, source, text, edits);

  if (added.size > 0) {
    const byModule = new Map();
    for (const entry of added.values()) {
      if (!byModule.has(entry.module)) byModule.set(entry.module, []);
      byModule.get(entry.module).push(entry);
    }
    const lines = [...byModule].map(([module, entries]) => {
      const allTypes = entries.every((entry) => entry.typeOnly);
      const names = entries.map((entry) => `${!allTypes && entry.typeOnly ? 'type ' : ''}${entry.name === entry.local ? entry.name : `${entry.name} as ${entry.local}`}`);
      return `import ${allTypes ? 'type ' : ''}{ ${names.join(', ')} } from '${module}';\n`;
    });
    const position = anchor ?? importInsertionPoint(source);
    edits.push({ start: position, end: position, text: lines.join('') });
  }
  return edits.length === 0 ? text : apply(text, edits);
}

/** Every call of the imported `render` mounts a tree; none unmounts or re-renders into a host. */
function mountsOnly(source, local) {
  const calls = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === local && !ts.isImportSpecifier(node.parent)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls.length > 0 && calls.every((identifier) => {
    const call = identifier.parent;
    return ts.isCallExpression(call) && call.expression === identifier && call.arguments.length === 2
      && call.arguments[0].kind !== ts.SyntaxKind.NullKeyword && ts.isExpressionStatement(call.parent);
  });
}

function isReference(node) {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node) return false;
  if (ts.isJsxAttribute(parent)) return false;
  if (ts.isCallExpression(parent) && parent.expression === node) return true;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isExpressionWithTypeArguments(parent)) return true;
  if (ts.isQualifiedName(parent) && parent.left === node) return true;
  return false;
}

function importInsertionPoint(source) {
  const imports = source.statements.filter(ts.isImportDeclaration);
  if (imports.length > 0) return imports[0].getStart(source);
  const first = source.statements[0];
  return first ? first.getStart(source) : 0;
}


function convertJson(file, text) {
  const source = ts.parseJsonText(file, text);
  const edits = [];
  const preact = (property) => isPreactProperty(property) || (propertyName(property) === 'jsxImportSource' && stringValue(property.initializer) === 'preact');
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      edits.push(...runDeletions(text, node.properties, preact, source));
      for (const property of node.properties) if (!preact(property)) visit(property);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edits.length === 0 ? text : apply(text, edits);
}

function convertPackage(text) {
  const manifest = JSON.parse(text);
  for (const section of ['dependencies', 'devDependencies']) {
    const entries = Object.entries(manifest[section] ?? {});
    if (!entries.some(([name]) => PACKAGES.remove.includes(name))) continue;
    manifest[section] = Object.fromEntries(entries.flatMap(([name, version]) => PACKAGES.replace[name] ?? [[name, version]]));
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const files = execFileSync('git', ['ls-files', 'ui', 'test', 'scripts', 'src', 'vitest.config.ts'], { cwd: REPO_ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((file) => /\.(ts|tsx|js|jsx|mjs|cjs|mts)$/.test(file) && file !== SELF && !file.endsWith('.d.mts'));

const checkOnly = process.argv.includes('--check');
const changed = [];
const convert = (file, transform) => {
  const absolute = path.join(REPO_ROOT, file);
  const before = readFileSync(absolute, 'utf8');
  const after = transform(file, before);
  if (after === before) return;
  changed.push(file);
  if (!checkOnly) writeFileSync(absolute, after);
};

for (const file of files) convert(file, convertSource);
convert('ui/tsconfig.json', convertJson);
convert('package.json', (_, text) => convertPackage(text));

for (const line of residue) console.log(`residue  ${line}`);
for (const file of changed) console.log(`${checkOnly ? 'would change' : 'changed'}  ${file}`);
console.log(`${changed.length} file(s) ${checkOnly ? 'would change' : 'changed'}, ${residue.length} residue item(s)`);
if (checkOnly && changed.length > 0) process.exitCode = 1;
