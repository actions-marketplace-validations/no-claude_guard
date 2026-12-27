import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  RefUpdateSummary,
  ScrubHistoryOptions,
  ScrubHistoryResult,
  ScrubbedCommitInfo,
} from './types.js';

export class ScrubSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScrubSafetyError';
  }
}

interface ParsedCommit {
  sha: string;
  tree: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string;
  committerName: string;
  committerEmail: string;
  committerDate: string;
  hasSignature: boolean;
  message: string;
}

const DEFAULT_TAINTED_LINE_PATTERNS: RegExp[] = [
  /^\s*Co-Authored-By:\s*Claude\b.*$/i,
  /^\s*Co-Authored-By:.*noreply@anthropic\.com.*$/i,
  /^\s*(?:🤖\s*)?Generated with \[?Claude Code\]?.*$/iu,
  /^\s*🤖\s*Generated with Claude.*$/iu,
];

const DEFAULT_TAINTED_EMAILS = ['noreply@anthropic.com'];

function gitExec(
  cwd: string,
  args: string[],
  input?: string,
  extraEnv?: Record<string, string>
): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    input,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

function parseIdentityLine(line: string): {
  name: string;
  email: string;
  date: string;
} {
  const m = line.match(/^(.+?)\s+<([^>]*)>\s+(\d+\s+[+-]\d{4})$/);
  if (!m) {
    return { name: 'Unknown', email: 'unknown@local', date: '0 +0000' };
  }
  return { name: m[1], email: m[2], date: m[3] };
}

function parseRawCommit(sha: string, raw: string): ParsedCommit {
  const splitIdx = raw.indexOf('\n\n');
  const headerPart = splitIdx === -1 ? raw : raw.slice(0, splitIdx);
  const message = splitIdx === -1 ? '' : raw.slice(splitIdx + 2);

  let tree = '';
  const parents: string[] = [];
  let author = { name: '', email: '', date: '' };
  let committer = { name: '', email: '', date: '' };
  let hasSignature = false;

  for (const line of headerPart.split('\n')) {
    if (line.startsWith('tree ')) {
      tree = line.slice(5).trim();
    } else if (line.startsWith('parent ')) {
      parents.push(line.slice(7).trim());
    } else if (line.startsWith('author ')) {
      author = parseIdentityLine(line.slice(7));
    } else if (line.startsWith('committer ')) {
      committer = parseIdentityLine(line.slice(10));
    } else if (line.startsWith('gpgsig ') || line.startsWith('gpgsig-sha256 ')) {
      hasSignature = true;
    }
  }

  return {
    sha,
    tree,
    parents,
    authorName: author.name,
    authorEmail: author.email,
    authorDate: author.date,
    committerName: committer.name,
    committerEmail: committer.email,
    committerDate: committer.date,
    hasSignature,
    message,
  };
}

interface MatcherConfig {
  emails: Set<string>;
  names: Set<string>;
  linePatterns: RegExp[];
}

function buildMatcherConfig(options: ScrubHistoryOptions): MatcherConfig {
  const hasCustomTarget =
    (options.emails && options.emails.length > 0) ||
    (options.names && options.names.length > 0) ||
    (options.trailerPatterns && options.trailerPatterns.length > 0);

  const emails = new Set<string>(
    (hasCustomTarget ? options.emails || [] : DEFAULT_TAINTED_EMAILS).map((e) =>
      e.trim().toLowerCase()
    )
  );
  const names = new Set<string>(
    (options.names || []).map((n) => n.trim().toLowerCase())
  );

  const linePatterns: RegExp[] = hasCustomTarget
    ? []
    : [...DEFAULT_TAINTED_LINE_PATTERNS];

  for (const rawRx of options.trailerPatterns || []) {
    try {
      linePatterns.push(new RegExp(rawRx, 'iu'));
    } catch {
      throw new ScrubSafetyError(`Invalid --trailer regex pattern: "${rawRx}"`);
    }
  }

  return { emails, names, linePatterns };
}

function matchesIdentity(
  name: string,
  email: string,
  cfg: MatcherConfig
): boolean {
  const e = email.trim().toLowerCase();
  const n = name.trim().toLowerCase();
  if (e && cfg.emails.has(e)) return true;
  if (n && cfg.names.has(n)) return true;
  return false;
}

function isTaintedMessageLine(line: string, cfg: MatcherConfig): boolean {
  if (cfg.linePatterns.some((rx) => rx.test(line))) return true;
  const coMatch = line.match(
    /^\s*Co-Authored-By:\s*(.+?)\s*<([^>]*)>\s*$/i
  );
  if (coMatch && matchesIdentity(coMatch[1], coMatch[2], cfg)) {
    return true;
  }
  return false;
}

function detectTaint(commit: ParsedCommit, cfg: MatcherConfig): string | null {
  const reasons: string[] = [];
  if (
    matchesIdentity(commit.authorName, commit.authorEmail, cfg) ||
    matchesIdentity(commit.committerName, commit.committerEmail, cfg)
  ) {
    reasons.push('matched author/committer identity');
  }
  const lines = commit.message.split(/\r?\n/);
  if (lines.some((l) => isTaintedMessageLine(l, cfg))) {
    reasons.push('matched trailer/attribution line');
  }
  return reasons.length > 0 ? reasons.join(' + ') : null;
}

function cleanCommitMessage(rawMessage: string, cfg: MatcherConfig): string {
  const kept = rawMessage
    .split(/\r?\n/)
    .filter((line) => !isTaintedMessageLine(line, cfg));

  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop();
  }

  const cleaned = kept.join('\n').trim();
  if (!cleaned) {
    const firstLine = rawMessage.split(/\r?\n/)[0]?.trim();
    return (firstLine || 'chore: scrub agent attribution') + '\n';
  }
  return cleaned + '\n';
}

function rewriteAnnotatedTagIfNeeded(
  cwd: string,
  tagOid: string,
  shaMap: Map<string, string>,
  cfg: MatcherConfig,
  replacementName: string,
  replacementEmail: string,
  dryRun: boolean
): { newOid: string; changed: boolean; droppedSig: boolean } {
  const objType = gitExec(cwd, ['cat-file', '-t', tagOid]).trim();
  if (objType !== 'tag') {
    const mapped = shaMap.get(tagOid) || tagOid;
    return { newOid: mapped, changed: mapped !== tagOid, droppedSig: false };
  }

  const raw = gitExec(cwd, ['cat-file', 'tag', tagOid]);
  const splitIdx = raw.indexOf('\n\n');
  const headerPart = splitIdx === -1 ? raw : raw.slice(0, splitIdx);
  let body = splitIdx === -1 ? '' : raw.slice(splitIdx + 2);

  let changed = false;
  let droppedSig = false;
  const newHeaderLines: string[] = [];

  for (const line of headerPart.split('\n')) {
    if (line.startsWith('object ')) {
      const target = line.slice(7).trim();
      const mapped = shaMap.get(target) || target;
      if (mapped !== target) {
        changed = true;
        newHeaderLines.push(`object ${mapped}`);
      } else {
        newHeaderLines.push(line);
      }
    } else if (line.startsWith('tagger ')) {
      const ident = parseIdentityLine(line.slice(7));
      if (matchesIdentity(ident.name, ident.email, cfg)) {
        changed = true;
        newHeaderLines.push(
          `tagger ${replacementName} <${replacementEmail}> ${ident.date}`
        );
      } else {
        newHeaderLines.push(line);
      }
    } else {
      newHeaderLines.push(line);
    }
  }

  if (!changed) {
    return { newOid: tagOid, changed: false, droppedSig: false };
  }

  // Strip PGP/SSH signature block from rewritten annotated tag since object changed
  const sigRx = /-----BEGIN (?:PGP|SSH) SIGNATURE-----[\s\S]*$/;
  if (sigRx.test(body)) {
    body = body.replace(sigRx, '').trimEnd() + '\n';
    droppedSig = true;
  }

  if (dryRun) {
    return {
      newOid: `rewritten-tag-${tagOid.slice(0, 7)}`,
      changed: true,
      droppedSig,
    };
  }

  const rebuilt = `${newHeaderLines.join('\n')}\n\n${body}`;
  const newTagOid = gitExec(
    cwd,
    ['hash-object', '-t', 'tag', '-w', '--stdin'],
    rebuilt
  ).trim();

  return { newOid: newTagOid, changed: true, droppedSig };
}

/**
 * Safely scrubs Anthropic/Claude (or custom `--email`/`--name`/`--trailer`) attributions from Git history.
 *
 * Safety invariants (inspired in part by @ajowens001's git-strip-identity design):
 * 1. Refuses shallow clones (prevents silently truncating early history).
 * 2. Refuses dirty working trees (prevents losing uncommitted changes).
 * 3. Refuses if replacement identity matches the identity being stripped.
 * 4. Preserves every clean commit prior to the earliest tainted commit with its exact SHA & GPG signature.
 * 5. Reports exact count of GPG/SSH signatures dropped on rewritten/descendant commits.
 * 6. Verifies every rewritten commit preserves the exact same tree hash (zero file changes).
 * 7. Backs up all branch & tag refs under `refs/no-claude-backup/<timestamp>/...` and updates refs
 *    in a single atomic `git update-ref --stdin` transaction.
 * 8. Never auto-pushes; prints rollback & `--force-with-lease` push commands.
 */
export function scrubHistory(options: ScrubHistoryOptions): ScrubHistoryResult {
  const rootDir = path.resolve(options.rootDir);
  const dryRun = Boolean(options.dryRun);
  const allRefs = Boolean(options.allRefs);
  const cfg = buildMatcherConfig(options);

  // 1. Verify inside git work tree
  try {
    const inside = gitExec(rootDir, ['rev-parse', '--is-inside-work-tree']).trim();
    if (inside !== 'true') {
      throw new ScrubSafetyError('Target directory is not a Git repository.');
    }
  } catch (err) {
    if (err instanceof ScrubSafetyError) throw err;
    throw new ScrubSafetyError('Target directory is not a Git repository.');
  }

  // 2. Refuse shallow clones!
  const isShallow = gitExec(rootDir, [
    'rev-parse',
    '--is-shallow-repository',
  ]).trim();
  if (isShallow === 'true') {
    throw new ScrubSafetyError(
      'Refusing to scrub history on a shallow clone — rewriting a shallow repository can silently truncate early history.\n' +
        'Run `git fetch --unshallow` first, then re-run `npx no-anthropic scrub-history`.'
    );
  }

  // 3. Refuse dirty working tree when modifying history
  if (!dryRun) {
    const status = gitExec(rootDir, ['status', '--porcelain']).trim();
    if (status.length > 0) {
      throw new ScrubSafetyError(
        'Working tree has uncommitted changes. Commit or stash your changes before running `scrub-history --apply`.'
      );
    }
  }

  let currentBranchRef = '';
  let branchShort = 'HEAD';
  try {
    currentBranchRef = gitExec(rootDir, ['symbolic-ref', '-q', 'HEAD']).trim();
    branchShort = currentBranchRef.replace(/^refs\/heads\//, '');
  } catch {
    if (!allRefs) {
      throw new ScrubSafetyError(
        'HEAD is detached. Check out a named branch or pass `--all-refs`.'
      );
    }
  }

  const fallbackName =
    options.replacementName?.trim() ||
    (() => {
      try {
        return gitExec(rootDir, ['config', 'user.name']).trim();
      } catch {
        return 'Repository Maintainer';
      }
    })();

  const fallbackEmail =
    options.replacementEmail?.trim() ||
    (() => {
      try {
        return gitExec(rootDir, ['config', 'user.email']).trim();
      } catch {
        return 'maintainer@users.noreply.github.com';
      }
    })();

  // 4. Refuse if replacement identity matches the stripped identity
  if (matchesIdentity(fallbackName, fallbackEmail, cfg)) {
    throw new ScrubSafetyError(
      `Replacement identity "${fallbackName} <${fallbackEmail}>" matches the identity being removed. Specify a different replacement identity via --as "Name <email>" (or --replace-name / --replace-email).`
    );
  }

  // Collect target refs
  const targetRefs = new Map<string, string>();
  const commitReachableRoots = new Set<string>();
  if (allRefs) {
    const lines = gitExec(rootDir, [
      'for-each-ref',
      '--format=%(refname) %(objectname) %(objecttype) %(*objecttype)',
      'refs/heads',
      'refs/tags',
    ])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    for (const line of lines) {
      const [refName, oid, objType, peeledType] = line.split(' ');
      if (refName && oid) {
        targetRefs.set(refName, oid);
        if (objType === 'commit' || peeledType === 'commit') {
          commitReachableRoots.add(oid);
        }
      }
    }
  } else {
    const headOid = gitExec(rootDir, ['rev-parse', currentBranchRef]).trim();
    targetRefs.set(currentBranchRef, headOid);
    commitReachableRoots.add(headOid);
  }

  if (targetRefs.size === 0 || commitReachableRoots.size === 0) {
    return {
      dryRun,
      branch: branchShort,
      allRefs,
      totalCommitsScanned: 0,
      untouchedCommitsPreserved: 0,
      taintedCommits: [],
      reparentedCleanCommits: 0,
      droppedSignaturesCount: 0,
      treeIntegrityVerified: true,
      changedRefs: [],
      backupNamespace: null,
      backedUpRefsCount: 0,
      recommendedPushCommand: null,
      rollbackCommand: null,
    };
  }

  const revListRoots = Array.from(commitReachableRoots);
  const shas = gitExec(rootDir, [
    'rev-list',
    '--topo-order',
    '--reverse',
    ...revListRoots,
  ])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  const commits: ParsedCommit[] = shas.map((sha) =>
    parseRawCommit(sha, gitExec(rootDir, ['cat-file', 'commit', sha]))
  );

  const plannedTaint = new Map<string, string>();
  for (const commit of commits) {
    const reason = detectTaint(commit, cfg);
    if (reason) plannedTaint.set(commit.sha, reason);
  }

  if (plannedTaint.size === 0) {
    return {
      dryRun,
      branch: branchShort,
      allRefs,
      totalCommitsScanned: commits.length,
      untouchedCommitsPreserved: commits.length,
      taintedCommits: [],
      reparentedCleanCommits: 0,
      droppedSignaturesCount: 0,
      treeIntegrityVerified: true,
      changedRefs: [],
      backupNamespace: null,
      backedUpRefsCount: 0,
      recommendedPushCommand: null,
      rollbackCommand: null,
    };
  }

  const shaMap = new Map<string, string>();
  const taintedCommits: ScrubbedCommitInfo[] = [];
  let untouchedCommitsPreserved = 0;
  let reparentedCleanCommits = 0;
  let droppedSignaturesCount = 0;
  let treeIntegrityVerified = true;

  for (const commit of commits) {
    const taintReason = plannedTaint.get(commit.sha) || null;
    const mappedParents = commit.parents.map((p) => shaMap.get(p) || p);
    const parentChanged = mappedParents.some(
      (mp, idx) => mp !== commit.parents[idx]
    );

    if (!taintReason && !parentChanged) {
      shaMap.set(commit.sha, commit.sha);
      untouchedCommitsPreserved++;
      continue;
    }

    if (commit.hasSignature) {
      droppedSignaturesCount++;
    }

    if (dryRun) {
      shaMap.set(commit.sha, `rewritten-${commit.sha.slice(0, 7)}`);
      if (taintReason) {
        taintedCommits.push({
          oldSha: commit.sha,
          newSha: null,
          subject: commit.message.split(/\r?\n/)[0] || '',
          reason: taintReason,
          hadSignature: commit.hasSignature,
        });
      } else {
        reparentedCleanCommits++;
      }
      continue;
    }

    const authorMatches = matchesIdentity(
      commit.authorName,
      commit.authorEmail,
      cfg
    );
    const committerMatches = matchesIdentity(
      commit.committerName,
      commit.committerEmail,
      cfg
    );

    const authorName = authorMatches ? fallbackName : commit.authorName;
    const authorEmail = authorMatches ? fallbackEmail : commit.authorEmail;
    const committerName = committerMatches
      ? fallbackName
      : commit.committerName;
    const committerEmail = committerMatches
      ? fallbackEmail
      : commit.committerEmail;
    const nextMessage = taintReason
      ? cleanCommitMessage(commit.message, cfg)
      : commit.message;

    const commitTreeArgs = ['commit-tree', commit.tree];
    for (const p of mappedParents) {
      commitTreeArgs.push('-p', p);
    }

    const newSha = gitExec(rootDir, commitTreeArgs, nextMessage, {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_AUTHOR_DATE: commit.authorDate,
      GIT_COMMITTER_NAME: committerName,
      GIT_COMMITTER_EMAIL: committerEmail,
      GIT_COMMITTER_DATE: commit.committerDate,
    }).trim();

    // Verify zero file changes: rewritten commit MUST point at the exact same tree hash!
    const verifyTree = gitExec(rootDir, ['rev-parse', `${newSha}^{tree}`]).trim();
    if (verifyTree !== commit.tree) {
      treeIntegrityVerified = false;
      throw new ScrubSafetyError(
        `Tree integrity mismatch on commit ${commit.sha}: expected ${commit.tree}, got ${verifyTree}. Aborting without updating any refs.`
      );
    }

    shaMap.set(commit.sha, newSha);

    if (taintReason) {
      taintedCommits.push({
        oldSha: commit.sha,
        newSha,
        subject: commit.message.split(/\r?\n/)[0] || '',
        reason: taintReason,
        hadSignature: commit.hasSignature,
      });
    } else {
      reparentedCleanCommits++;
    }
  }

  // Compute ref updates (including annotated tags if --all-refs)
  const changedRefs: RefUpdateSummary[] = [];
  for (const [refName, oldOid] of targetRefs.entries()) {
    if (refName.startsWith('refs/tags/')) {
      const tagRes = rewriteAnnotatedTagIfNeeded(
        rootDir,
        oldOid,
        shaMap,
        cfg,
        fallbackName,
        fallbackEmail,
        dryRun
      );
      if (tagRes.droppedSig) droppedSignaturesCount++;
      if (tagRes.changed) {
        changedRefs.push({
          refName,
          oldSha: oldOid,
          newSha: dryRun ? null : tagRes.newOid,
        });
      }
    } else {
      const mapped = shaMap.get(oldOid) || oldOid;
      if (mapped !== oldOid) {
        changedRefs.push({
          refName,
          oldSha: oldOid,
          newSha: dryRun ? null : mapped,
        });
      }
    }
  }

  // Backup ALL local refs + apply changedRefs in one atomic git update-ref --stdin transaction
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const backupNamespace = `refs/no-claude-backup/${stamp}`;
  let backedUpRefsCount = 0;

  if (!dryRun && changedRefs.length > 0) {
    const allLocalRefLines = gitExec(rootDir, [
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      'refs/heads',
      'refs/tags',
    ])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);

    const backupTx: string[] = ['start'];
    for (const line of allLocalRefLines) {
      const [refName, oid] = line.split(' ');
      if (refName && oid) {
        backupTx.push(`update ${backupNamespace}/${refName} ${oid}`);
        backedUpRefsCount++;
      }
    }
    backupTx.push('commit', '');
    gitExec(rootDir, ['update-ref', '--stdin'], backupTx.join('\n'));

    // Single atomic transaction guarded by oldSha for every changed ref
    const applyTx: string[] = ['start'];
    for (const ch of changedRefs) {
      if (ch.newSha) {
        applyTx.push(`update ${ch.refName} ${ch.newSha} ${ch.oldSha}`);
      }
    }
    applyTx.push('commit', '');
    gitExec(rootDir, ['update-ref', '--stdin'], applyTx.join('\n'));

    // Sync working tree index with updated HEAD (trees are verified identical)
    if (currentBranchRef) {
      const updatedHead = changedRefs.find((r) => r.refName === currentBranchRef);
      if (updatedHead?.newSha) {
        gitExec(rootDir, ['reset', '--hard', updatedHead.newSha]);
      }
    }
  }

  const pushCmd = allRefs
    ? 'git push --atomic --force-with-lease origin --all --tags'
    : `git push --force-with-lease origin ${branchShort}`;

  const rollbackCmd = dryRun
    ? null
    : allRefs
      ? `git for-each-ref --format="update %(refname:lstrip=3) %(objectname)" ${backupNamespace} | git update-ref --stdin`
      : currentBranchRef
        ? `git reset --hard ${backupNamespace}/${currentBranchRef}`
        : `git for-each-ref --format="%(refname)" ${backupNamespace}`;

  return {
    dryRun,
    branch: branchShort,
    allRefs,
    totalCommitsScanned: commits.length,
    untouchedCommitsPreserved,
    taintedCommits,
    reparentedCleanCommits,
    droppedSignaturesCount,
    treeIntegrityVerified,
    changedRefs,
    backupNamespace: dryRun ? null : backupNamespace,
    backedUpRefsCount,
    recommendedPushCommand: changedRefs.length > 0 ? pushCmd : null,
    rollbackCommand: changedRefs.length > 0 ? rollbackCmd : null,
  };
}
