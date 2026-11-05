/**
 * Read-only merge-request review surface for the Web client: turn-local MR
 * links, one MR's commits and changed files, a single commit's files, and one
 * file's patch. Every route is workspace-scoped: the caller names a session
 * directory (or a workspace the host already tracks) and a project equal to
 * that workspace's detected GitLab project, so the token never becomes a
 * general GitLab proxy.
 *
 * The release-mr skill gates a release on commit authorship and the changed
 * file set; these routes expose exactly that evidence, fetched live instead of
 * transcribed into a chat message.
 * @module @lim324/dsh-gitlab/src/mr
 */
import type { Context } from '@deepseek-ai/cordis';
import type { GitlabApi, MrCommitRow, MrDetailRow, MrDiffRow } from './gitlab.ts';
/** One MR link found in an assistant answer. */
export interface MrRef {
    url: string;
    host: string;
    project: string;
    iid: number;
}
/** The local git identity used to tell the reviewer's commits from others'. */
export interface GitIdentity {
    email: string | null;
    name: string | null;
}
/** The workspace summary slice these routes read from the plugin's poller. */
export interface MrWorkspaceStatus {
    gitlab: boolean;
    project: string | null;
    remote: {
        host: string;
        project: string;
    } | null;
    currentBranch: string | null;
    mrs: ReadonlyArray<{
        iid: number;
        title: string;
        sourceBranch: string;
        targetBranch: string;
        author: string | null;
        webUrl: string | null;
    }>;
}
/** Small structural workspace row; the registry service stays optional. */
export interface MrWorkspace {
    id: string;
    path: string;
    title: string;
}
/** Host wiring the routes need from the plugin entry. */
export interface MrRouteOptions {
    ctx: Context;
    config: {
        project?: string;
    };
    ensureWorkspace: (workspaceId: string) => Promise<MrWorkspaceStatus | undefined>;
    projectForWorkspace: (workspaceId: string) => string | null;
    workspaceFor: (workspaceId: string) => MrWorkspace | undefined;
    apiForProject: (project: string) => GitlabApi | undefined;
    /** A client for a project outside the open workspace, tokenized per host. */
    apiForTarget: (host: string, project: string) => GitlabApi;
    /** The local checkout anchoring a foreign project's identity and gates. */
    resolveCheckout: (host: string, project: string) => Promise<string | undefined>;
}
/** Test seams for git identity and the clock. */
export declare const mrInternals: {
    runGitIdentity?: (dir: string) => Promise<GitIdentity>;
    now?: () => number;
};
export interface MrFileSummary {
    path: string;
    oldPath: string | null;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
    binary: boolean;
    patchAvailable: boolean;
}
export interface MrReviewPayload {
    workspaceId: string;
    project: string;
    host: string;
    checkoutPath: string;
    foreign: boolean;
    mr: MrDetailRow;
    commits: Array<MrCommitRow & {
        mine: 'me' | 'other' | 'unknown';
    }>;
    files: MrFileSummary[];
    hasMoreCommits: boolean;
    hasMoreFiles: boolean;
    overflow: boolean;
    identity: GitIdentity;
    fetchedAt: string;
}
/** Count added and removed lines in a unified patch. */
export declare function patchStats(patch: string | null | undefined): {
    additions: number;
    deletions: number;
    binary: boolean;
};
/** Map a raw diff to the file-row status the client badge renders. */
export declare function fileStatus(diff: Pick<MrDiffRow, 'newFile' | 'deletedFile' | 'renamedFile'>): MrFileSummary['status'];
/**
 * Classify one commit's author against the local checkout identity.
 * Unknown is a first-class answer: guessing "someone else" from a missing
 * email would turn a gate warning into a false accusation.
 */
export declare function classifyCommit(commit: {
    authorName: string | null;
    authorEmail: string | null;
}, identity: GitIdentity): 'me' | 'other' | 'unknown';
/**
 * Find merge-request links in one assistant answer.
 *
 * Only canonical `https://<host>/<project>/-/merge_requests/<iid>` URLs count;
 * a bare `!123` is too ambiguous to fetch against. The host/project pair is
 * matched against the workspace remote before any API call, so a link to a
 * different project renders no card rather than borrowing this workspace's
 * token.
 */
export declare function parseMrRefs(text: string): MrRef[];
/**
 * Mount the four read-only review routes.
 * @param options - host wiring: workspace resolution, poller, and API clients.
 */
export declare function registerMrRoutes(options: MrRouteOptions): void;
