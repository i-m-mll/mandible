// Find `GET` route handlers that read the daemon's main database connection.
// A route's reads run on a reader thread (src/read-routes.ts); the main
// thread runs only statements bounded by a key, and a route that does so says
// why in its options' `onLoop`. Issue 4b325e7.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * Routes that still read on the main thread and are to be converted, by route
 * file. An entry leaves when its route moves to a reader or declares `onLoop`.
 */
export const PENDING = {
  'src/routes/agent-dispatch.ts': [
    'GET /api/agent-dispatch/events',
  ],
  'src/routes/briefing.ts': [
    'GET /api/briefing-destination-routes',
    'GET /api/briefing-destination-routes/:routeKey',
    'GET /api/briefing-groups',
    'GET /api/briefing-groups/:groupId',
    'GET /api/briefing-bundles',
    'GET /api/briefing-bundles/:bundleId',
    'GET /api/briefings',
    'GET /api/briefings/:briefingId',
    'GET /api/briefings/:briefingId/rounds/:roundId/submissions/:submissionId/export',
    'GET /api/review/submissions/:submissionId/verification',
  ],
  'src/routes/client-auth.ts': [
    'GET /api/client-auth/whoami',
    'GET /api/users/:ref/tokens',
  ],
  'src/routes/console.ts': [
    'GET /api/console/sessions',
    'GET /api/console/sessions/:id',
    'GET /api/console/sessions/:id/options',
    'GET /api/console/sessions/:id/events',
    'GET /api/console/sessions/:id/params',
    'GET /api/console/sessions/:id/permissions',
    'GET /api/console/sessions/:id/usage',
    'GET /api/console/sessions/:id/buffer',
    'GET /api/console/operator',
  ],
  'src/routes/conversation-control.ts': [
    'GET /api/chat-attachments/:id/content',
    'GET /api/conversations/:id/control/attachments',
    'GET /api/conversations/:id/control/settings',
  ],
  'src/routes/conversation-custody.ts': [
    'GET /api/conversations/:id/custody',
  ],
  'src/routes/conversation-spawn.ts': [
    'GET /api/conversation-spawns',
  ],
  'src/routes/conversations.ts': [
    'GET /api/conversations/resolve-target',
    'GET /api/conversations/sources',
    'GET /api/conversations/:id/structure',
    'GET /api/conversations/:id/reading-manifest',
    'GET /api/conversations/:id',
    'GET /api/conversations/:id/forks',
    'GET /api/conversations/:id/blocks',
  ],
  'src/routes/dashboard.ts': [
    'GET /api/dashboard/badges',
  ],
  'src/routes/hooks.ts': [
    'GET /api/hooks/session-execution',
    'GET /api/hooks/statusline',
  ],
  'src/routes/host-user-preferences.ts': [
    'GET /api/host-preferences/sidebar-order',
  ],
  'src/routes/interface-notes.ts': [
    'GET /api/interface-notes',
    'GET /api/interface-notes/destinations',
    'GET /api/interface-notes/embed-grants',
  ],
  'src/routes/issues.ts': [
    'GET /api/issues',
    'GET /api/issues/search',
    'GET /api/ledger/landed-open',
    'GET /api/ledger/issues/:issueId/umbrella-status',
    'GET /api/ledger/issues/:issueId/parent-role',
    'GET /api/ledger/issues/:issueId/head',
    'GET /api/ledger/issues/:issueId/body/revisions',
    'GET /api/ledger/issues/:issueId/work-notes/history',
    'GET /api/ledger/comments/:commentId/revisions',
    'GET /api/ledger/body-revisions/:revisionId',
    'GET /api/ledger/issues/:issueId/checkpoints',
    'GET /api/issues/resolutions/:issueId',
    'GET /api/issues/:repoId/:issueId',
    'GET /api/issues/:repoId/:issueId/context',
  ],
  'src/routes/ledger-changes.ts': [
    'GET /api/ledger/changes',
  ],
  'src/routes/notices.ts': [
    'GET /api/messages',
    'GET /api/messages/:id',
  ],
  'src/routes/notifications.ts': [
    'GET /api/notifications',
    'GET /api/notifications/:id',
  ],
  'src/routes/operational-incidents.ts': [
    'GET /api/operational-incidents',
  ],
  'src/routes/overview.ts': [
    'GET /api/overview/items/:ordinal',
  ],
  'src/routes/projects.ts': [
    'GET /api/projects/audit',
    'GET /api/projects',
    'GET /api/projects/:ref',
    'GET /api/projects/:ref/protected-branches',
  ],
  'src/routes/providers.ts': [
    'GET /api/providers',
    'GET /api/providers/:id/capabilities',
    'GET /api/providers/:id/health',
    'GET /api/providers/:id',
    'GET /api/artifacts',
    'GET /api/artifacts/resolve',
    'GET /api/artifacts/logical',
    'GET /api/artifacts/blobs',
    'GET /api/artifacts/associations',
    'GET /api/artifacts/series',
    'GET /api/artifacts/versions',
    'GET /api/artifacts/diff',
    'GET /api/artifacts/:id/notes',
    'GET /api/artifacts/drafts',
    'GET /api/artifacts/source',
    'GET /api/artifacts/bundles/:id',
    'GET /api/knowledge-backrefs',
    'GET /api/artifacts/:id/content',
    'GET /api/artifacts/:id/bytes',
    'GET /api/artifacts/:id/text',
    'GET /api/artifacts/:id/check',
    'GET /api/artifacts/:id/knowledge-backrefs',
    'GET /api/artifacts/:id',
  ],
  'src/routes/reminders.ts': [
    'GET /api/reminders',
    'GET /api/reminders/:id',
  ],
  'src/routes/repos.ts': [
    'GET /api/repos',
    'GET /api/repos/links',
    'GET /api/repos/:id/branches',
    'GET /api/repos/:id/protection',
    'GET /api/repos/:id/audit',
  ],
  'src/routes/request-hooks.ts': [
    'GET /api/requests/hooks',
    'GET /api/requests/hooks/:id',
  ],
  'src/routes/request.ts': [
    'GET /api/requests/:id',
    'GET /api/requests/:id/files/:index',
    'GET /api/requests/:id/review',
    'GET /api/requests/:id/review/returned',
    'GET /api/requests/:id/review/changes',
    'GET /api/requests/:id/briefing-groups',
    'GET /api/requests/:id/actions',
    'GET /api/requests/:id/candidate-acceptance',
  ],
  'src/routes/sessions.ts': [
    'GET /api/sessions',
    'GET /api/sessions/by-pid/:pid',
    'GET /api/sessions/:id',
    'GET /api/sessions/:id/tree',
    'GET /api/sessions/:id/overview',
  ],
  'src/routes/settings.ts': [
    'GET /api/settings/child-retention',
    'GET /api/settings',
    'GET /api/settings/:key',
  ],
  'src/routes/spaces.ts': [
    'GET /api/spaces/resolve',
    'GET /api/refs/resolve',
    'GET /api/spaces',
    'GET /api/spaces/:id',
    'GET /api/spaces/:id/blocks',
    'GET /api/spaces/:id/publications',
    'GET /api/spaces/:id/document',
    'GET /api/spaces/:id/document/legacy-draft-bases',
    'GET /api/spaces/:id/document/notes',
    'GET /api/spaces/:id/document/download',
  ],
  'src/routes/system.ts': [
    'GET /api/system/logs',
  ],
  'src/routes/tags.ts': [
    'GET /api/tags',
  ],
  'src/routes/tasks.ts': [
    'GET /api/tasks',
    'GET /api/tasks/commands',
    'GET /api/tasks/commands/pending',
    'GET /api/tasks/commands/:id',
  ],
  'src/routes/trash.ts': [
    'GET /api/v1/trash',
  ],
  'src/routes/user-settings.ts': [
    'GET /api/user-settings/:key',
  ],
  'src/routes/users.ts': [
    'GET /api/users/operator',
    'GET /api/users/operator/signing-key',
    'GET /api/users/groups',
    'GET /api/users/groups/:ref/members',
    'GET /api/users/grants',
    'GET /api/users/:ref/access',
    'GET /api/users',
    'GET /api/users/:ref/credentials',
    'GET /api/users/:ref/bindings',
    'GET /api/users/:ref',
  ],
  'src/routes/webhooks.ts': [
    'GET /api/webhooks',
  ],
  'src/routes/work-units.ts': [
    'GET /api/work-units',
    'GET /api/work-units/custody-check',
    'GET /api/work-units/:id',
  ],
  'src/routes/workflows.ts': [
    'GET /api/workflows',
    'GET /api/workflows/:id',
  ],
};

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

function sourceFiles(root, relativeDir) {
  const found = [];
  for (const entry of readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
    const relative = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...sourceFiles(root, relative));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      found.push(relative);
    }
  }
  return found;
}

const GET_ROUTE = /\.get\??\.?\(\s*["'`]\//;

function literalText(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

/** `X.get("/path", handler, options)` or `X.get?.(...)`: the path, handler and options. */
function getRoute(node) {
  if (!ts.isCallExpression(node) || node.arguments.length < 3) return null;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'get') return null;
  const routePath = literalText(node.arguments[0]);
  if (!routePath?.startsWith('/')) return null;
  return { path: routePath, handler: node.arguments[1], options: node.arguments[2] };
}

function onLoopReason(options) {
  if (!ts.isObjectLiteralExpression(options)) return null;
  for (const property of options.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'onLoop') {
      return literalText(property.initializer)?.trim() || null;
    }
  }
  return null;
}

export function mainThreadReadReport(root) {
  const roots = sourceFiles(root, 'src').filter((file) => GET_ROUTE.test(readFileSync(path.join(root, file), 'utf8')));
  if (roots.length < 20) return { problems: [`found GET routes in only ${roots.length} files; the walk is broken`], flagged: [] };
  const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
  });
  const program = ts.createProgram(roots.map((file) => path.join(root, file)), { ...config.options, noEmit: true });
  const checker = program.getTypeChecker();
  const srcDir = path.join(root, 'src') + path.sep;
  const inSource = (file) => file.startsWith(srcDir) && !file.endsWith('.d.ts');

  const sqliteModule = `${path.sep}src${path.sep}sqlite.ts`;
  const isMainConnection = (type) => (type.getSymbol()?.declarations ?? []).some((declaration) =>
    ts.isClassDeclaration(declaration) && declaration.name?.text === 'SqliteDatabase' && declaration.getSourceFile().fileName.endsWith(sqliteModule));

  /** The first direct use of the main connection under `node`: a `getDb` call or a value typed as the database. */
  const directUse = (node) => {
    let found = null;
    const visit = (child) => {
      if (found || ts.isTypeNode(child)) return;
      if (ts.isIdentifier(child) && (child.text === 'getDb' || isMainConnection(checker.getTypeAtLocation(child)))) {
        found = child;
        return;
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  };

  const bodies = new Map();
  const bodyUses = (declaration) => {
    if (!bodies.has(declaration)) {
      const body = declaration.body ?? (ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined);
      bodies.set(declaration, body && inSource(declaration.getSourceFile().fileName) ? directUse(body) : null);
    }
    return bodies.get(declaration);
  };

  /** The main-connection use in a handler: its own, or one call into a source function. */
  const handlerUse = (handler) => {
    const own = directUse(handler);
    if (own) return own.getText();
    let found = null;
    const visit = (child) => {
      if (found || ts.isTypeNode(child)) return;
      if (ts.isCallExpression(child)) {
        const declaration = checker.getResolvedSignature(child)?.getDeclaration();
        if (declaration && !ts.isJSDocSignature(declaration) && bodyUses(declaration)) {
          found = child.expression.getText();
          return;
        }
      }
      ts.forEachChild(child, visit);
    };
    visit(handler);
    if (found) return `${found}()`;
    if (ts.isIdentifier(handler)) {
      const declaration = checker.getSymbolAtLocation(handler)?.declarations?.[0];
      const use = declaration && bodyUses(declaration);
      if (use) return use.getText();
    }
    return null;
  };

  const flagged = [];
  for (const file of roots) {
    const source = program.getSourceFile(path.join(root, file));
    const visit = (node) => {
      const route = getRoute(node);
      if (route && !onLoopReason(route.options)) {
        const use = handlerUse(route.handler);
        if (use) flagged.push({ file, route: `GET ${route.path}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, use });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const pending = new Set(Object.entries(PENDING).flatMap(([file, routes]) => routes.map((route) => `${file} ${route}`)));
  const problems = flagged
    .filter(({ file, route }) => !pending.delete(`${file} ${route}`))
    .map(({ file, line, route, use }) =>
      `${file}:${line}: ${route} reads the main connection (${use}); serve it with readRoutes (src/read-routes.ts), or declare onLoop with its key-bounded reason`);
  for (const stale of pending) problems.push(`scripts/main-thread-reads.mjs: pending ${stale} no longer reads on the main thread; remove it`);
  return { problems, flagged };
}
