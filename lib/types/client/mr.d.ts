/**
 * Message-page MR review surfaces.
 *
 * Three mounts, all first-party React over the host's read-only MR routes:
 * - `conversation.chat.turnTail`: a card at the end of the turn whose answer
 *   links a merge request, showing the release-gate evidence (commit
 *   authorship, merge commits, conflicts, changed files).
 * - `conversation.composer.dock`: a slim status bar for the current branch's
 *   open merge requests.
 * - `sidebar.right.pane.tab`: the full review pane (file list + unified diff).
 *
 * Nothing here calls the model. Card/pane actions only read; merge and approve
 * stay in the GitLab tab, so a review card can never merge by accident.
 * @module @lim324/dsh-gitlab/client/mr
 */
import { type ReactNode } from 'react';
/** The services the surfaces use; both sides are optional at mount time. */
export interface MrSurfacesHost {
    canOpenReview: boolean;
    openReview: (input: {
        cwd: string;
        host?: string;
        project: string;
        iid: number;
        path?: string;
    }) => void;
    /**
     * Whether a chat message can be submitted to the session (the card's
     * "let the agent merge" action). The card never calls the GitLab merge API.
     */
    canMergeViaAgent: boolean;
    mergeViaAgent: (input: {
        sessionId: string;
        host: string;
        project: string;
        iid: number;
        sourceBranch: string;
        targetBranch: string;
        webUrl: string | null;
        checkoutPath: string;
        expectedHeadSha: string;
    }) => Promise<void>;
}
/** The user-turn text a merge request from the card submits. */
export declare function mergePrompt(input: {
    iid: number;
    host: string;
    project: string;
    sourceBranch: string;
    targetBranch: string;
    webUrl: string | null;
    checkoutPath: string;
    expectedHeadSha: string;
}): string;
/** Stable identities of the sidebar tab type and its body entry. */
export declare const MR_TAB_KIND = "gitlab-mr-review";
export declare const MR_TAB_ID = "@lim324/dsh-gitlab/mr-review";
interface MrCommit {
    id: string;
    shortId: string;
    title: string;
    authorName: string | null;
    authorEmail: string | null;
    authoredDate: string | null;
    parentCount: number;
    mergeSuspect: boolean;
    webUrl: string | null;
    mine: 'me' | 'other' | 'unknown';
}
interface MrFile {
    path: string;
    oldPath: string | null;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
    binary: boolean;
    patchAvailable: boolean;
}
interface MrPayload {
    workspaceId: string;
    project: string;
    host: string;
    checkoutPath: string;
    foreign: boolean;
    mr: {
        iid: number;
        title: string;
        state: string;
        webUrl: string | null;
        sourceBranch: string;
        targetBranch: string;
        author: {
            name: string | null;
            username: string | null;
        };
        hasConflicts: boolean;
        detailedMergeStatus: string | null;
        mergeStatus: string | null;
        changesCount: string | null;
        sha: string | null;
        createdAt: string | null;
        updatedAt: string | null;
    };
    commits: MrCommit[];
    files: MrFile[];
    hasMoreCommits: boolean;
    hasMoreFiles: boolean;
    overflow: boolean;
    identity: {
        email: string | null;
        name: string | null;
    };
    fetchedAt: string;
}
/**
 * Show GitLab's own vocabulary instead of translating it: reviewers compare the
 * chip with the API, docs and CI output. State wins for a merged/closed MR
 * (it reports `detailed_merge_status: "not_open"` there); otherwise the
 * mergeability verdict is the useful value. Tone only color-codes it.
 */
export declare function statusLabel(mr: MrPayload['mr']): {
    text: string;
    tone: 'ok' | 'warn' | 'bad' | 'muted';
};
export declare function MrTurnTail(props: Record<string, unknown> & {
    host: MrSurfacesHost;
}): ReactNode;
export declare function MrDock(props: Record<string, unknown> & {
    host: MrSurfacesHost;
}): ReactNode;
export declare function MrReviewPane(props: Record<string, unknown> & {
    host: MrSurfacesHost;
}): ReactNode;
export interface MrPaneServices {
    sidebarRight?: {
        openTab?: (kind: string, options?: {
            params?: unknown;
        }) => void;
    };
    sidebarRightTabs?: {
        register?: (definition: Record<string, unknown>) => (() => void) | void;
    };
}
/**
 * Mount the three surfaces. The pane is mounted only when the sidebar-right
 * services exist; the card and dock still work in a profile without them.
 */
export declare function installMrSurfaces(ctx: Record<string, unknown> & {
    slots: any;
    effect?: (callback: () => () => void, label?: string) => void;
    sessions?: {
        using?: (id: string, options: Record<string, unknown>, operation: (reference: any) => Promise<unknown>) => Promise<unknown>;
    };
}, hostServices: MrPaneServices): MrSurfacesHost;
/** Scoped styles; only `.gli-*` selectors, all values from DSH tokens. */
export declare const MR_STYLES = "\n/* MR review surfaces \u2014 same visual language as the native changed-files card:\n   hairline border, layer-1 surface, 13/20 title, 10/16 tertiary stats, 36/44px rows. */\n.gli-tail{display:flex;flex-direction:column;gap:8px;margin-top:6px}\n.gli-card{container-type:inline-size;position:relative;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;overflow:hidden;min-width:0}\n.gli-card-head{display:flex;align-items:flex-start;gap:2px;padding:10px 10px 8px 12px;transition:background-color .12s ease}\n.gli-card-head:hover{background:var(--dsw-alias-interactive-bg-hover)}\n.gli-expand{display:flex;align-items:flex-start;gap:10px;flex:1;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:8px}\n.gli-expand:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-tile{width:32px;height:32px;flex:none;display:grid;place-items:center;border:0.5px solid var(--dsw-alias-border-l1);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);color:var(--dsw-alias-label-secondary)}\n.gli-head-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:1px}\n.gli-head-line{display:flex;align-items:center;gap:8px;min-width:0}\n.gli-mr{font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:13px;line-height:20px;font-weight:600;letter-spacing:.01em;flex:none}\n.gli-branch{display:inline-flex;align-items:center;flex:0 1 auto;min-width:0;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden}\n.gli-source{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-arrow{flex:none;color:var(--dsw-alias-label-tertiary)}\n.gli-target{flex:none;white-space:nowrap}\n.gli-status{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:none}\n.gli-status-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}\n.gli-status-ok{color:var(--dsw-alias-state-success-primary)}\n.gli-status-warn{color:var(--dsw-alias-state-warning-primary)}\n.gli-status-bad{color:var(--dsw-alias-state-error-primary)}\n.gli-status-muted{color:var(--dsw-alias-label-tertiary)}\n.gli-chevron{display:inline-flex;align-items:center;justify-content:center;margin-left:auto;color:var(--dsw-alias-label-tertiary);transition:transform .12s ease}\n.gli-chevron[data-open=true]{transform:rotate(180deg)}\n.gli-card-title{font-size:13px;line-height:20px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-card-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary)}\n.gli-num{font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums}\n.gli-sep{color:var(--dsw-alias-label-tertiary)}\n.gli-counts{display:inline-flex;align-items:center;gap:5px;flex:none}\n.gli-plus{color:var(--dsw-alias-state-success-primary);font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums}\n.gli-minus{color:var(--dsw-alias-state-error-primary);font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums}\n.gli-warn-line{font-size:11px;line-height:16px;color:var(--dsw-alias-state-warning-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-ok-line{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}\n.gli-repo{font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-body{border-top:0.5px solid var(--dsw-alias-border-l2);padding:8px 0 0}\n.gli-body-bar{display:flex;align-items:center;gap:8px;padding:0 12px 8px;flex-wrap:wrap}\n.gli-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-interactive-bg-hover)}\n.gli-seg-item{appearance:none;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:3px 10px;min-height:26px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;gap:4px}\n.gli-seg-item[aria-selected=true]{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 0.5px var(--dsw-alias-border-l1)}\n.gli-seg-item:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-text-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:6px 6px;min-height:30px;border-radius:6px;cursor:pointer;text-decoration:none}\n.gli-text-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}\n.gli-text-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-text-btn:disabled{opacity:.45;cursor:default}\n.gli-text-btn-on{color:var(--dsw-alias-state-warning-primary)}\n.gli-link-btn{appearance:none;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:4px 2px;min-height:26px;text-decoration:underline;text-underline-offset:2px;cursor:pointer}\n.gli-link-btn:hover{color:var(--dsw-alias-label-primary)}\n.gli-icon-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;text-decoration:none}\n.gli-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.gli-icon-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-icon-btn:disabled{opacity:.35;cursor:default}\n.gli-list{display:flex;flex-direction:column}\n.gli-row-wrap{display:flex;flex-direction:column}\n.gli-row-wrap + .gli-row-wrap{border-top:0.5px solid var(--dsw-alias-border-l1)}\n.gli-row{display:flex;align-items:center;gap:10px;width:100%;min-height:36px;padding:6px 12px;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box;min-width:0}\n.gli-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}\n.gli-row:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-row:disabled{opacity:.7;cursor:default}\n.gli-author{display:inline-flex;align-items:center;gap:4px;flex:none;font-size:10px;line-height:16px;color:var(--dsw-alias-label-secondary)}\n.gli-author::before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}\n.gli-author-other{color:var(--dsw-alias-state-warning-primary)}\n.gli-author-unknown{color:var(--dsw-alias-label-tertiary)}\n.gli-sha{flex:none;font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary)}\n.gli-row-main{display:flex;flex-direction:column;min-width:0;flex:1;gap:1px}\n.gli-row-title{font-size:12.5px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-row-sub{display:flex;align-items:center;gap:5px;min-width:0;font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary);overflow:hidden;white-space:nowrap}\n.gli-sub-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-tag{flex:none;font-size:10px;line-height:15px;padding:0 5px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace))}\n.gli-new{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-warning-primary);flex:none}\n.gli-drill{margin:0 12px 8px 60px;padding:6px 0 4px;border-top:0.5px dashed var(--dsw-alias-border-l1)}\n.gli-drill-title{font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin-bottom:2px}\n.gli-drill-row{display:flex;align-items:center;gap:8px;min-height:28px;font-size:12px}\n.gli-file-letter{width:16px;height:16px;flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:4px;font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:10px;line-height:16px;font-weight:600}\n.gli-file-added{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}\n.gli-file-modified{color:var(--dsw-alias-state-warning-primary);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary) 12%,transparent)}\n.gli-file-deleted{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}\n.gli-file-renamed{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}\n.gli-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-primary)}\n.gli-stats{flex:none;display:inline-flex;align-items:center;gap:5px;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary)}\n.gli-filter-chip{display:flex;align-items:center;gap:8px;padding:4px 12px 6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}\n.gli-empty{padding:10px 12px;font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary)}\n.gli-note{display:flex;align-items:center;gap:8px;padding:2px 12px 6px;font-size:11px;line-height:16px;color:var(--dsw-alias-state-warning-primary)}\n.gli-note-muted{color:var(--dsw-alias-label-tertiary)}\n.gli-muted-text{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}\n.gli-error-text{font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary)}\n.gli-error-card{padding:10px 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}\n.gli-callout{display:flex;flex-direction:column;gap:6px;margin:8px 12px;padding:8px 10px;border-left:3px solid var(--dsw-alias-state-warning-primary);border-radius:0 6px 6px 0;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary) 8%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}\n.gli-callout-text{display:block}\n.gli-callout-actions{display:flex;gap:8px;flex-wrap:wrap}\n.gli-foot{display:flex;align-items:center;gap:2px;flex-wrap:wrap;border-top:0.5px solid var(--dsw-alias-border-l2);padding:4px 8px}\n.gli-time{margin-left:auto;padding-right:4px;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}\n/* composer dock: one ambient line, no bordered buttons */\n.gli-dock{display:flex;align-items:center;gap:6px;padding:2px 0 4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}\n.gli-dock::-webkit-scrollbar{display:none}\n.gli-dock-icon{display:inline-flex;color:var(--dsw-alias-label-tertiary)}\n.gli-dock-branch{flex:none;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:10px;color:var(--dsw-alias-label-tertiary)}\n.gli-dock-item{flex:none;appearance:none;display:inline-flex;align-items:center;gap:4px;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:16px;padding:3px 6px;border-radius:6px;cursor:pointer;white-space:nowrap}\n.gli-dock-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.gli-dock-item:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-dock-item:disabled{opacity:.6;cursor:default}\n.gli-dock-item .gli-mr{font-size:11px;line-height:16px;font-weight:500}\n.gli-dock-target{color:var(--dsw-alias-label-tertiary)}\n/* review pane */\n.gli-pane{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}\n.gli-pane-empty{padding:20px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}\n.gli-pane-head{position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));border-bottom:0.5px solid var(--dsw-alias-border-l2);padding:12px 14px 8px}\n.gli-pane-top{display:flex;align-items:flex-start;gap:10px}\n.gli-pane-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}\n.gli-pane-title{font-size:14px;line-height:20px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.gli-pane-meta{font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:4px;flex-wrap:wrap}\n.gli-pane-tools{display:flex;align-items:center;gap:2px;flex:none}\n.gli-pane-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}\n.gli-pane-body{flex:1;min-height:0;overflow:auto;padding:0 0 12px}\n.gli-search{width:calc(100% - 24px);min-height:32px;margin:8px 12px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;box-sizing:border-box}\n.gli-search:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}\n.gli-diff-head{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:8px;padding:6px 12px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));border-bottom:0.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}\n.gli-diff-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px;color:var(--dsw-alias-label-secondary)}\n.gli-diff{margin:0;padding:6px 0 24px;overflow:auto;background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-markdown-code-block,12px/1.6 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));white-space:pre;tab-size:2}\n.gli-diff-line{box-sizing:border-box;min-height:1lh;padding:0 22px;white-space:pre}\n.gli-diff-wrap,.gli-diff-wrap .gli-diff-line{white-space:pre-wrap;overflow-wrap:anywhere}\n.gli-diff-add{color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-code-diff-added,color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent));box-shadow:inset 3px 0 0 var(--dsw-alias-state-success-primary)}\n.gli-diff-del{color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-code-diff-deleted,color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent));box-shadow:inset 3px 0 0 var(--dsw-alias-state-error-primary)}\n.gli-diff-hunk{color:var(--dsw-alias-label-tertiary);background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 7%,transparent)}\n.gli-diff-meta{color:var(--dsw-alias-label-tertiary)}\n.gli-spacer{flex:1}\n.gli-pane-foot{display:flex;align-items:center;gap:8px;padding:8px 14px;border-top:0.5px solid var(--dsw-alias-border-l2);font-size:10px}\n.gli-pane-foot .gli-time{margin-left:auto}\n@container (max-width: 420px){\n  .gli-card-head{padding:8px 8px 6px 10px}\n  .gli-tile{width:26px;height:26px;border-radius:8px}\n  .gli-head-copy{gap:0}\n  .gli-card-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden;line-height:19px}\n  .gli-card-meta{gap:5px}\n  .gli-warn-line,.gli-ok-line{white-space:normal}\n  .gli-body-bar{padding:0 10px 6px}\n  .gli-seg{width:100%}\n  .gli-seg-item{flex:1;justify-content:center}\n  .gli-row{min-height:44px;padding:7px 10px}\n  .gli-commit .gli-row-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden;line-height:17px}\n  .gli-tag{align-self:flex-start;margin-top:1px}\n  .gli-foot{padding:4px 6px}\n  .gli-foot .gli-text-btn{flex:1;justify-content:center;min-height:36px;background:var(--dsw-alias-interactive-bg-hover);border-radius:8px}\n  .gli-time{display:none}\n  .gli-drill{margin:0 10px 8px}\n}\n@container (max-width: 360px){\n  .gli-tile{display:none}\n  .gli-card-head{padding-left:10px}\n}\n@media (max-width:640px){\n  .gli-pane-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden}\n  .gli-pane-tools .gli-icon-btn{width:32px;height:32px}\n  .gli-pane-head{padding:10px 12px 6px}\n  .gli-diff-head{padding:6px 10px;gap:6px}\n  .gli-diff-head .gli-stats{display:none}\n  .gli-diff{font-size:11.5px}\n  .gli-dock-branch{max-width:100px}\n}\n@media (pointer:coarse){.gli-row,.gli-drill-row{min-height:44px}.gli-icon-btn{width:32px;height:32px}.gli-text-btn{min-height:36px}}\n@media (max-width:640px){\n  .gli-card-head{padding:9px 8px 7px 10px}\n  .gli-tile{width:28px;height:28px;border-radius:9px}\n  .gli-head-line{gap:6px}\n  .gli-pane-head{padding:10px 12px 6px}\n  .gli-pane-body{padding-bottom:8px}\n  .gli-diff-line{padding:0 14px}\n  .gli-drill{margin-left:12px}\n}\n@media (prefers-reduced-motion:reduce){.gli-card-head,.gli-chevron{transition:none}}\n";
export {};
