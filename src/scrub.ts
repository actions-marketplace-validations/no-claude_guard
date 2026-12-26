import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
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
  message: string;
}

const TAINTED_LINE_PATTERNS: RegExp[] = [
  /^\s*Co-Authored-By:\s*Claude\b.*$/i,
  /^\s*Co-Authored-By:.*noreply@anthropic\.com.*$/i,
  /^\s*(?:🤖\s*)?Generated with \[?Claude Code\]?.*$/iu,
  /^\s*🤖\s*Generated with Claude.*$/iu,
];

const ANTHROPIC_IDENTITY_RX = /noreply@anthropic\.com/i;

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
  // Format: "Name <email> 1700000000 +0000"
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

  for (const line of headerPart.split('\n')) {
    if (line.startsWith('tree ')) {
      tree = line.slice(5).trim();
    } else if (line.startsWith('parent ')) {
      parents.push(line.slice(7).trim());
    } else if (line.startsWith('author ')) {
      author = parseIdentityLine(line.slice(7));
    } else if (line.startsWith('committer ')) {
      committer = parseIdentityLine(line.slice(10));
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
    message,
  };
}

function detectTaint(commit: ParsedCommit): string | null {
  const reasons: string[] = [];
  if (
    ANTHROPIC_IDENTITY_RX.test(commit.authorEmail) ||
    ANTHROPIC_IDENTITY_RX.test(commit.committerEmail)
  ) {
    reasons.push('Anthropic author/committer email');
  }
  const lines = commit.message.split(/\r?\n/);
  if (lines.some((l) => TAINTED_LINE_PATTERNS.some((rx) => rx.test(l)))) {
    reasons.push('Claude attribution trailer/marker');
  }
  return reasons.length > 0 ? reasons.join(' + ') : null;
}

function cleanCommitMessage(rawMessage: string): string {
  const kept = rawMessage
    .split(/\r?\n/)
    .filter((line) => !TAINTED_LINE_PATTERNS.some((rx) => rx.test(line)));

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

/**
 * Safely scrubs Anthropic/Claude attribution trailers & identities from Git history:
 * 1. Refuses shallow clones (prevents silently truncating early history).
 * 2. Refuses dirty working trees (prevents losing uncommitted changes).
 * 3. Preserves every clean ancestor commit BEFORE the earliest tainted commit untouched (keeping original SHAs & GPG signatures).
 * 4. Backs up every branch & tag ref to `refs/no-claude-backup/<timestamp>/...` before updating HEAD.
 * 5. Never auto-pushes; prints the exact `--force-with-lease` push and rollback commands.
 */
export function scrubHistory(options: ScrubHistoryOptions): ScrubHistoryResult {
  const rootDir = path.resolve(options.rootDir);
  const dryRun = Boolean(options.dryRun);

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
        'Working tree has uncommitted changes. Commit or stash your changes before running `scrub-history` (or pass `--dry-run` to preview).'
      );
    }
  }

  let branchRef = '';
  let branchShort = 'HEAD';
  try {
    branchRef = gitExec(rootDir, ['symbolic-ref', '-q', 'HEAD']).trim();
    branchShort = branchRef.replace(/^refs\/heads\//, '');
  } catch {
    throw new ScrubSafetyError(
      'HEAD is detached. Check out a named branch before scrubbing history.'
    );
  }

  const shas = gitExec(rootDir, ['rev-list', '--topo-order', '--reverse', 'HEAD'])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  if (shas.length === 0) {
    return {
      dryRun,
      branch: branchShort,
      totalCommitsScanned: 0,
      untouchedCommitsPreserved: 0,
      taintedCommits: [],
      reparentedCleanCommits: 0,
      backupNamespace: null,
      backedUpRefsCount: 0,
      recommendedPushCommand: null,
      rollbackCommand: null,
    };
  }

  const commits: ParsedCommit[] = shas.map((sha) =>
    parseRawCommit(sha, gitExec(rootDir, ['cat-file', 'commit', sha]))
  );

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

  const shaMap = new Map<string, string>();
  const taintedCommits: ScrubbedCommitInfo[] = [];
  let untouchedCommitsPreserved = 0;
  let reparentedCleanCommits = 0;

  // First pass: determine exact rewrite boundary
  const plannedTaint = new Map<string, string>();
  for (const commit of commits) {
    const reason = detectTaint(commit);
    if (reason) plannedTaint.set(commit.sha, reason);
  }

  if (plannedTaint.size === 0) {
    return {
      dryRun,
      branch: branchShort,
      totalCommitsScanned: commits.length,
      untouchedCommitsPreserved: commits.length,
      taintedCommits: [],
      reparentedCleanCommits: 0,
      backupNamespace: null,
      backedUpRefsCount: 0,
      recommendedPushCommand: null,
      rollbackCommand: null,
    };
  }

  // Backup all refs before touching any commit graph
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const backupNamespace = `refs/no-claude-backup/${stamp}`;
  let backedUpRefsCount = 0;

  if (!dryRun) {
    const refLines = gitExec(rootDir, [
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      'refs/heads',
      'refs/tags',
    ])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);

    for (const line of refLines) {
      const [refName, objSha] = line.split(' ');
      if (!refName || !objSha) continue;
      gitExec(rootDir, ['update-ref', `${backupNamespace}/${refName}`, objSha]);
      backedUpRefsCount++;
    }
  }

  // Replay ONLY tainted commits & their descendants; every clean pre-taint commit keeps its exact SHA & GPG signature!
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

    if (dryRun) {
      // Simulate remap in dry-run to count exact untouched vs reparented commits
      const fakeNew = `rewritten-${commit.sha.slice(0, 7)}`;
      shaMap.set(commit.sha, fakeNew);
      if (taintReason) {
        taintedCommits.push({
          oldSha: commit.sha,
          newSha: null,
          subject: commit.message.split(/\r?\n/)[0] || '',
          reason: taintReason,
        });
      } else {
        reparentedCleanCommits++;
      }
      continue;
    }

    const authorName = ANTHROPIC_IDENTITY_RX.test(commit.authorEmail)
      ? fallbackName
      : commit.authorName;
    const authorEmail = ANTHROPIC_IDENTITY_RX.test(commit.authorEmail)
      ? fallbackEmail
      : commit.authorEmail;
    const committerName = ANTHROPIC_IDENTITY_RX.test(commit.committerEmail)
      ? fallbackName
      : commit.committerName;
    const committerEmail = ANTHROPIC_IDENTITY_RX.test(commit.committerEmail)
      ? fallbackEmail
      : commit.committerEmail;
    const nextMessage = taintReason
      ? cleanCommitMessage(commit.message)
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

    shaMap.set(commit.sha, newSha);

    if (taintReason) {
      taintedCommits.push({
        oldSha: commit.sha,
        newSha,
        subject: commit.message.split(/\r?\n/)[0] || '',
        reason: taintReason,
      });
    } else {
      reparentedCleanCommits++;
    }
  }

  const oldHead = commits[commits.length - 1].sha;
  const newHead = shaMap.get(oldHead) || oldHead;

  if (!dryRun && newHead !== oldHead) {
    gitExec(rootDir, ['update-ref', branchRef, newHead, oldHead]);
    gitExec(rootDir, ['reset', '--hard', newHead]);
  }

  return {
    dryRun,
    branch: branchShort,
    totalCommitsScanned: commits.length,
    untouchedCommitsPreserved,
    taintedCommits,
    reparentedCleanCommits,
    backupNamespace: dryRun ? null : backupNamespace,
    backedUpRefsCount,
    recommendedPushCommand: `git push --force-with-lease origin ${branchShort}`,
    rollbackCommand: dryRun
      ? null
      : `git reset --hard ${backupNamespace}/${branchRef}`,
  };
}
