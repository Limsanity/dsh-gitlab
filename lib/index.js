import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import z from "@deepseek-ai/schemastery";
import { SettingsConflictError } from "@deepseek-ai/dsh-settings";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { parse } from "yaml";
import { isSkillName } from "@deepseek-ai/dsh-skill";
//#region src/git.ts
/**
* Thin git command helpers for the skills sync surface: clone, pull, and
* commit/push run through the `git` binary so the local skills checkout stays
* a real repository. The GitLab token is embedded in the checkout's origin URL
* so every later `pull`/`push` authenticates without a credential helper; the
* checkout lives under the user's DSH home (like the settings token) and is
* never committed or shared, so this is the same exposure class as the token
* already stored in `settings.yaml`.
* @module @lim324/dsh-gitlab/src/git
*/
const execFileAsync$2 = promisify(execFile);
/** Test hook: tests substitute a fake git runner; production never touches this. */
const internals$1 = {};
/** Process env + spawn options that make git fail fast instead of prompting. */
const gitRunOptions = {
	env: {
		...process.env,
		GIT_TERMINAL_PROMPT: "0"
	},
	stdio: [
		"ignore",
		"pipe",
		"pipe"
	]
};
async function runGit(args) {
	if (internals$1.runGit !== void 0) return await internals$1.runGit(args, gitRunOptions);
	const { stdout } = await execFileAsync$2("git", args, gitRunOptions);
	return stdout;
}
/** Inject an oauth2 token into an https clone URL. */
function authedUrl(url, token) {
	if (token === void 0 || token === "") return url;
	const parsed = new URL(url);
	parsed.username = "oauth2";
	parsed.password = token;
	return parsed.toString().replace(/\/$/, "");
}
/**
* Clone one repository shallowly to `dest`, keeping the token in the origin
* URL so subsequent pulls and pushes authenticate.
* @param cloneUrl - https clone URL (token-free).
* @param token - optional GitLab token for private repositories.
* @param dest - destination directory.
*/
async function gitClone(cloneUrl, token, dest) {
	await runGit([
		"clone",
		"--depth",
		"1",
		authedUrl(cloneUrl, token),
		dest
	]);
}
/** Fast-forward pull one existing checkout to its remote default branch. */
async function gitPull(dest) {
	await runGit([
		"-C",
		dest,
		"pull",
		"--ff-only"
	]);
}
/**
* Stage all changes, commit, and push in one existing checkout.
* @param dest - the checkout directory.
* @param message - commit message.
*/
async function gitCommitPush(dest, message) {
	await runGit([
		"-C",
		dest,
		"add",
		"-A"
	]);
	await runGit([
		"-C",
		dest,
		"commit",
		"-m",
		message
	]);
	await runGit([
		"-C",
		dest,
		"push",
		"HEAD"
	]);
}
/** Read a checkout's origin URL (trimmed); throws when there is no origin. */
async function gitGetRemoteUrl(dest) {
	return (await runGit([
		"-C",
		dest,
		"remote",
		"get-url",
		"origin"
	])).trim();
}
/** Point a checkout's origin at `url`. */
async function gitSetRemoteUrl(dest, url) {
	await runGit([
		"-C",
		dest,
		"remote",
		"set-url",
		"origin",
		url
	]);
}
/**
* Re-embed `token` into a checkout's origin URL when the stored token differs,
* so a token rotation takes effect on existing checkouts without a re-clone.
* No-op when the token is unset, the checkout has no origin, or the token is
* unchanged.
* @param dest - the checkout directory.
* @param token - the current GitLab token.
*/
async function refreshOriginToken(dest, token) {
	if (token === void 0 || token === "") return;
	let current;
	try {
		current = await gitGetRemoteUrl(dest);
	} catch {
		return;
	}
	if (current === "") return;
	const desired = authedUrl(current, token);
	if (desired !== current) await gitSetRemoteUrl(dest, desired);
}
//#endregion
//#region src/gitlab.ts
/**
* Parse a git origin URL into host and project, for the three shapes git
* produces: `https://host/group/project.git`, `git@host:group/project.git`,
* and `ssh://git@host:port/group/project.git`. The host never carries the
* port: an ssh port is meaningless to the HTTPS API, and https remotes with
* explicit ports are rare enough to leave to `config.baseUrl`.
* @param url - the raw `git remote get-url origin` output.
* @returns the parsed remote, or undefined for non-origin shapes.
*/
function parseGitRemote(url) {
	let host;
	let rest;
	const https = /^https?:\/\/([^/]+)\/(.+)$/.exec(url.trim());
	if (https !== null) {
		host = https[1];
		rest = https[2];
	} else {
		const sshUrl = /^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url.trim());
		const scp = /^git@([^:]+):(.+)$/.exec(url.trim());
		const ssh = sshUrl ?? scp;
		if (ssh === null) return void 0;
		host = ssh[1];
		rest = ssh[2];
	}
	const project = rest.replace(/\.git$/, "");
	if (project === "" || project.split("/").some((segment) => segment === "" || segment === "..")) return void 0;
	return {
		host,
		project
	};
}
/** A GitLab REST failure carrying the HTTP status the routes translate. */
var GitlabHttpError = class extends Error {
	status;
	constructor(status, message) {
		super(message);
		this.name = "GitlabHttpError";
		this.status = status;
	}
};
/**
* Thin GitLab REST v4 client over injectable fetch: bearer-style private
* token header, a per-request timeout, and typed projections for the four
* calls the UI surface needs.
*/
var GitlabApi = class {
	baseUrl;
	token;
	tokenProvider;
	fetchImpl;
	timeoutMs;
	constructor(options) {
		this.baseUrl = options.baseUrl.replace(/\/$/, "");
		this.token = options.token;
		this.tokenProvider = options.tokenProvider;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
		this.timeoutMs = options.timeoutMs ?? 15e3;
	}
	/** The token the next request will send: the live provider first, then the static option. */
	currentToken() {
		return this.tokenProvider?.() ?? this.token;
	}
	/** Whether a token is configured (write operations need one). */
	hasToken() {
		const token = this.currentToken();
		return token !== void 0 && token !== "";
	}
	async request(path, init = {}) {
		const headers = {
			accept: "application/json",
			...init.headers
		};
		const token = this.currentToken();
		if (token !== void 0) headers["private-token"] = token;
		if (init.body !== void 0 && headers["content-type"] === void 0) headers["content-type"] = "application/json";
		const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
			...init,
			headers,
			signal: AbortSignal.timeout(this.timeoutMs)
		});
		if (!res.ok) throw new GitlabHttpError(res.status, `GitLab API ${String(res.status)} for ${path}`);
		if (res.status === 204) return void 0;
		const text = await res.text();
		if (text === "") return void 0;
		return JSON.parse(text);
	}
	/** Latest pipelines, newest first, capped server-side. */
	async listPipelines(project, perPage = 5) {
		return (await this.request(`/projects/${encodeURIComponent(project)}/pipelines?${new URLSearchParams({ per_page: String(perPage) })}`)).map((item) => ({
			id: item.id,
			status: item.status,
			ref: item.ref,
			sha: item.sha,
			webUrl: item.web_url,
			commit: null,
			jobs: []
		}));
	}
	/** The jobs of one pipeline (stage order) plus the commit it ran for, which the jobs response carries. */
	async listPipelineJobs(project, pipelineId) {
		const sorted = [...await this.request(`/projects/${encodeURIComponent(project)}/pipelines/${String(pipelineId)}/jobs`)].sort((left, right) => left.id - right.id);
		const first = sorted[0];
		return {
			jobs: sorted.map((item) => ({
				id: item.id,
				name: item.name,
				stage: item.stage,
				status: item.status,
				durationSeconds: item.duration,
				webUrl: item.web_url
			})),
			commit: first?.commit == null ? null : {
				title: first.commit.title,
				authorName: first.commit.author_name
			}
		};
	}
	/** Open merge requests, newest first, capped server-side. */
	async listMrs(project, perPage = 10) {
		return (await this.request(`/projects/${encodeURIComponent(project)}/merge_requests?${new URLSearchParams({
			state: "opened",
			per_page: String(perPage)
		})}`)).map((item) => ({
			iid: item.iid,
			title: item.title,
			sourceBranch: item.source_branch,
			targetBranch: item.target_branch,
			author: item.author?.name ?? null,
			webUrl: item.web_url
		}));
	}
	/** The project's default branch, when the API reports one. */
	async getDefaultBranch(project) {
		return (await this.request(`/projects/${encodeURIComponent(project)}`)).default_branch;
	}
	/** The project's branch names, most recently active first, capped server-side. */
	async listBranches(project, perPage = 50) {
		return (await this.request(`/projects/${encodeURIComponent(project)}/repository/branches?${new URLSearchParams({ per_page: String(perPage) })}`)).map((item) => item.name);
	}
	/** List the projects of one group, optionally including nested subgroups. */
	async listGroupProjects(group, includeSubgroups = true, perPage = 100) {
		const params = new URLSearchParams({
			per_page: String(perPage),
			include_subgroups: String(includeSubgroups),
			simple: "true"
		});
		return (await this.request(`/groups/${encodeURIComponent(group)}/projects?${params.toString()}`)).map((item) => ({
			name: item.name,
			pathWithNamespace: item.path_with_namespace
		}));
	}
	/** Create one merge request; returns its iid and web link. */
	async createMr(project, input) {
		const data = await this.request(`/projects/${encodeURIComponent(project)}/merge_requests`, {
			method: "POST",
			body: JSON.stringify({
				source_branch: input.sourceBranch,
				target_branch: input.targetBranch,
				title: input.title
			})
		});
		return {
			iid: data.iid,
			webUrl: data.web_url
		};
	}
	/** Approve one MR. */
	async approveMr(project, iid) {
		await this.request(`/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}/approve`, { method: "POST" });
	}
	/** Close one open MR without merging. */
	async closeMr(project, iid) {
		await this.request(`/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}`, {
			method: "PUT",
			body: JSON.stringify({ state_event: "close" })
		});
	}
	/** Merge one MR. */
	async mergeMr(project, iid) {
		await this.request(`/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}/merge`, { method: "PUT" });
	}
	/** One merge request's review metadata. */
	async getMr(project, iid) {
		const data = await this.request(`/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}`);
		return {
			iid: data.iid,
			title: data.title,
			state: data.state,
			webUrl: data.web_url,
			sourceBranch: data.source_branch,
			targetBranch: data.target_branch,
			author: {
				name: data.author?.name ?? null,
				username: data.author?.username ?? null
			},
			hasConflicts: data.has_conflicts === true,
			detailedMergeStatus: data.detailed_merge_status ?? null,
			mergeStatus: data.merge_status ?? null,
			changesCount: data.changes_count === void 0 || data.changes_count === null ? null : String(data.changes_count),
			sha: data.sha ?? null,
			createdAt: data.created_at ?? null,
			updatedAt: data.updated_at ?? null
		};
	}
	/** A merge request's commits, oldest first as GitLab returns them. */
	async listMrCommits(project, iid, perPage = 100) {
		const data = await this.request(`/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}/commits?${new URLSearchParams({ per_page: String(perPage) })}`);
		return {
			commits: data.map((item) => {
				const parentCount = Array.isArray(item.parent_ids) ? item.parent_ids.length : 0;
				return {
					id: item.id,
					shortId: item.short_id ?? item.id.slice(0, 8),
					title: item.title,
					authorName: item.author_name ?? null,
					authorEmail: item.author_email ?? null,
					authoredDate: item.authored_date ?? null,
					parentCount,
					mergeSuspect: parentCount > 1 || /^Merge (?:branch|remote-tracking branch|pull request|tag|commit)\b/i.test(item.title),
					webUrl: item.web_url ?? null
				};
			}),
			hasMore: data.length >= perPage
		};
	}
	/**
	* A merge request's changed files, one page at a time.
	*
	* GitLab 15.7+ serves `/diffs` with pagination; older instances answer 404
	* and only expose the single-response `/changes` endpoint. Both carry the
	* unified patch, so callers get the same shape either way.
	*/
	async listMrDiffs(project, iid, page = 1, perPage = 100) {
		const base = `/projects/${encodeURIComponent(project)}/merge_requests/${String(iid)}`;
		try {
			const data = await this.request(`${base}/diffs?${new URLSearchParams({
				page: String(page),
				per_page: String(perPage)
			})}`);
			return {
				diffs: data.map(mapDiff),
				hasMore: data.length >= perPage,
				overflow: false
			};
		} catch (error) {
			if (!isDiffsDowngrade(error)) throw error;
			try {
				const data = await this.request(`${base}/changes`);
				const rows = (data.changes ?? []).map(mapDiff);
				return {
					diffs: rows.slice(0, 300),
					hasMore: rows.length > 300,
					overflow: data.overflow === true
				};
			} catch (fallbackError) {
				if (!isDiffsDowngrade(fallbackError)) throw fallbackError;
				const data = await this.request(`${base}/diffs?${new URLSearchParams({
					page: "1",
					per_page: "30"
				})}`);
				return {
					diffs: data.map(mapDiff),
					hasMore: data.length >= 30,
					overflow: false
				};
			}
		}
	}
	/** The files one commit touched, without their patches. */
	async listCommitDiffs(project, sha) {
		return (await this.request(`/projects/${encodeURIComponent(project)}/repository/commits/${encodeURIComponent(sha)}/diff`)).map(mapDiff);
	}
};
/** Statuses that mean "this page size/endpoint is unusable here", not "auth failed". */
function isDiffsDowngrade(error) {
	return error instanceof GitlabHttpError && [
		404,
		405,
		500,
		501,
		502,
		503
	].includes(error.status);
}
/** Project one raw diff entry without inventing a path the API did not report. */
function mapDiff(raw) {
	const path = raw.new_path ?? raw.old_path ?? "";
	return {
		path,
		oldPath: raw.old_path === void 0 || raw.old_path === path ? null : raw.old_path,
		newFile: raw.new_file === true,
		deletedFile: raw.deleted_file === true,
		renamedFile: raw.renamed_file === true,
		patch: typeof raw.diff === "string" ? raw.diff : null
	};
}
//#endregion
//#region src/fence.ts
/** Whether a request reached us over a loopback authority with no cross-site markers. */
function isTrustedLocalRequest(req) {
	const host = req.headers.host;
	if (host === void 0) return false;
	let hostUrl;
	try {
		hostUrl = new URL(`http://${host}`);
	} catch {
		return false;
	}
	const hostname = hostUrl.hostname;
	if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]") return false;
	if (req.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = req.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region src/mr.ts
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
const execFileAsync$1 = promisify(execFile);
/** How long one MR's file list and cached patches serve without a refetch. */
const FILE_TTL_MS = 6e4;
/** How many MR file sets stay cached in one process. */
const FILE_CACHE_LIMIT = 24;
/** Upper bound for one cached MR's patches; larger patches fall back to GitLab. */
const PATCH_CACHE_BYTES = 4194304;
/** Upper bound for one file patch sent to the browser. */
const PATCH_RESPONSE_CHARS = 2e5;
/** How many turn-local MR links one answer may carry. */
const MAX_TURN_REFS = 5;
/** Session text is immutable after the turn closes; cache the parse per turn. */
const TURN_CACHE_LIMIT = 500;
/** Identity is read from the checkout's git config; it changes rarely. */
const IDENTITY_TTL_MS = 3e5;
/** Test seams for git identity and the clock. */
const mrInternals = {};
const now = () => mrInternals.now?.() ?? Date.now();
/** Count added and removed lines in a unified patch. */
function patchStats(patch) {
	if (patch === null || patch === void 0 || patch === "") return {
		additions: 0,
		deletions: 0,
		binary: false
	};
	let additions = 0;
	let deletions = 0;
	for (const line of patch.split("\n")) if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
	else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
	return {
		additions,
		deletions,
		binary: /^Binary files .* differ$/m.test(patch)
	};
}
/** Map a raw diff to the file-row status the client badge renders. */
function fileStatus(diff) {
	if (diff.newFile) return "added";
	if (diff.deletedFile) return "deleted";
	if (diff.renamedFile) return "renamed";
	return "modified";
}
/**
* Classify one commit's author against the local checkout identity.
* Unknown is a first-class answer: guessing "someone else" from a missing
* email would turn a gate warning into a false accusation.
*/
function classifyCommit(commit, identity) {
	const email = commit.authorEmail?.trim().toLowerCase() ?? "";
	const name = commit.authorName?.trim() ?? "";
	const meEmail = identity.email?.trim().toLowerCase() ?? "";
	const meName = identity.name?.trim() ?? "";
	if (email !== "" && meEmail !== "" && email === meEmail) return "me";
	if (name !== "" && meName !== "" && name === meName) return "me";
	if (email !== "" && meEmail !== "") return "other";
	return "unknown";
}
/**
* Find merge-request links in one assistant answer.
*
* Only canonical `https://<host>/<project>/-/merge_requests/<iid>` URLs count;
* a bare `!123` is too ambiguous to fetch against. The host/project pair is
* matched against the workspace remote before any API call, so a link to a
* different project renders no card rather than borrowing this workspace's
* token.
*/
function parseMrRefs(text) {
	const refs = /* @__PURE__ */ new Map();
	for (const match of text.matchAll(/https?:\/\/[^\s<>"'`\])]+\/-\/merge_requests\/(\d+)/g)) {
		const url = match[0];
		const iid = Number(match[1]);
		if (!Number.isSafeInteger(iid) || iid <= 0 || iid > 2147483647) continue;
		const cut = url.indexOf("/-/merge_requests/");
		if (cut <= 0) continue;
		let parsed;
		try {
			parsed = new URL(url.slice(0, cut));
		} catch {
			continue;
		}
		const project = decodeURIComponent(parsed.pathname.replace(/^\/+|\/+$/g, ""));
		if (project === "" || project.split("/").some((segment) => segment === "" || segment === "..")) continue;
		refs.set(`${parsed.host}/${project}!${String(iid)}`, {
			url,
			host: parsed.host,
			project,
			iid
		});
		if (refs.size >= MAX_TURN_REFS) break;
	}
	return [...refs.values()];
}
/** Read the checkout's configured author identity; empty when git has none. */
async function readIdentity(dir) {
	if (mrInternals.runGitIdentity !== void 0) return mrInternals.runGitIdentity(dir);
	const read = async (key) => {
		try {
			const { stdout } = await execFileAsync$1("git", [
				"-C",
				dir,
				"config",
				"--get",
				key
			]);
			const value = stdout.trim();
			return value === "" ? null : value;
		} catch {
			return null;
		}
	};
	return {
		email: await read("user.email"),
		name: await read("user.name")
	};
}
/**
* The Session's durable events, live when attached and from persistence
* otherwise. Undefined means the services are unavailable or the Session is
* unknown.
*/
async function readSessionEvents(ctx, sessionId) {
	const live = ctx.get("sessions")?.get?.(sessionId);
	if (live?.snapshotEvents !== void 0) try {
		return live.snapshotEvents();
	} catch {}
	const persistence = ctx.get("sessionPersistence");
	if (persistence?.stat === void 0 || persistence.open === void 0) return void 0;
	try {
		if (!await persistence.stat(sessionId)) return void 0;
		const handle = await persistence.open(sessionId, "read");
		try {
			return (await handle.read()).events;
		} finally {
			await handle.close();
		}
	} catch {
		return;
	}
}
/**
* Merge-request links per turn. One scan answers every turn card in a long
* Session, instead of one request per rendered turn.
*/
async function scanSessionRefs(ctx, sessionId) {
	const events = await readSessionEvents(ctx, sessionId);
	if (events === void 0) return void 0;
	const texts = /* @__PURE__ */ new Map();
	for (const event of events) {
		if (event.type !== "assistant/message") continue;
		const turn = event.data?.turn;
		if (typeof turn !== "number" || !Number.isSafeInteger(turn)) continue;
		for (const block of event.data?.message?.content ?? []) {
			if (block.type !== "text" || typeof block.text !== "string") continue;
			const parts = texts.get(turn);
			if (parts === void 0) texts.set(turn, [block.text]);
			else parts.push(block.text);
		}
	}
	const turns = {};
	for (const [turn, parts] of texts) {
		const refs = parseMrRefs(parts.join("\n"));
		if (refs.length > 0) turns[String(turn)] = refs;
	}
	return {
		turns,
		count: events.length
	};
}
/** Cheap live generation signal for the session-ref cache. */
function liveEventCount(ctx, sessionId) {
	const live = ctx.get("sessions")?.get?.(sessionId);
	if (live?.snapshotEvents === void 0) return void 0;
	try {
		return live.snapshotEvents().length;
	} catch {
		return;
	}
}
function sendJson(res, status, body) {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff"
	});
	res.end(JSON.stringify(body));
}
function fail(res, error) {
	if (error instanceof GitlabHttpError) {
		if (error.status === 401 || error.status === 403) {
			sendJson(res, 401, { error: "GitLab token cannot read this merge request" });
			return;
		}
		if (error.status === 404) {
			sendJson(res, 404, { error: "Merge request not found" });
			return;
		}
	}
	sendJson(res, 502, { error: "GitLab API request failed" });
}
function positiveInt(raw) {
	if (raw === null || raw === "") return void 0;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : void 0;
}
function validHost(raw) {
	return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(raw) && raw.length <= 255;
}
function boundedText(raw, max) {
	if (raw === null || raw === "") return void 0;
	return raw.length <= max && !raw.includes("\0") ? raw : void 0;
}
/** Keep a Map at its limit by evicting the oldest insertion. */
function trimMap(map, limit) {
	while (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest === void 0) return;
		map.delete(oldest);
	}
}
/**
* Mount the four read-only review routes.
* @param options - host wiring: workspace resolution, poller, and API clients.
*/
function registerMrRoutes(options) {
	const { ctx, config } = options;
	const fileCache = /* @__PURE__ */ new Map();
	const identityCache = /* @__PURE__ */ new Map();
	const turnRefCache = /* @__PURE__ */ new Map();
	const sessionRefCache = /* @__PURE__ */ new Map();
	const SESSION_REF_TTL_MS = 1e4;
	const workspaceIdForCwd = (cwd) => {
		if (config.project !== void 0) return "__configured__";
		const target = resolve(cwd);
		if (target === resolve(process.cwd())) return "__cwd__";
		return ctx.get("workspaceRegistry")?.list().find((entry) => resolve(entry.path) === target)?.id;
	};
	const workspaceForRequest = (url) => {
		const explicit = url.searchParams.get("workspaceId");
		if (explicit !== null && explicit !== "") return explicit;
		const cwd = url.searchParams.get("cwd");
		return cwd === null || cwd === "" ? void 0 : workspaceIdForCwd(cwd);
	};
	const loadIdentity = async (dir) => {
		if (dir === "") return {
			email: null,
			name: null
		};
		const cached = identityCache.get(dir);
		if (cached !== void 0 && now() - cached.at < IDENTITY_TTL_MS) return cached.value;
		const value = await readIdentity(dir).catch(() => ({
			email: null,
			name: null
		}));
		identityCache.set(dir, {
			at: now(),
			value
		});
		trimMap(identityCache, 32);
		return value;
	};
	const loadFiles = async (api, project, iid, force = false) => {
		const key = `${project}!${String(iid)}`;
		const cached = fileCache.get(key);
		if (!force && cached !== void 0 && now() - cached.at < FILE_TTL_MS) return cached;
		const page = await api.listMrDiffs(project, iid, 1, 100);
		const files = /* @__PURE__ */ new Map();
		const order = [];
		let bytes = 0;
		for (const diff of page.diffs) {
			if (diff.path === "") continue;
			const stats = patchStats(diff.patch);
			const keepPatch = diff.patch !== null && bytes + diff.patch.length <= PATCH_CACHE_BYTES;
			if (keepPatch) bytes += diff.patch?.length ?? 0;
			files.set(diff.path, {
				...diff,
				patch: keepPatch ? diff.patch : null,
				additions: stats.additions,
				deletions: stats.deletions,
				binary: stats.binary
			});
			order.push(diff.path);
		}
		const value = {
			at: now(),
			files,
			order,
			hasMore: page.hasMore,
			overflow: page.overflow
		};
		fileCache.set(key, value);
		trimMap(fileCache, FILE_CACHE_LIMIT);
		return value;
	};
	/** Extend a cached first page with later pages until the path appears. */
	const findFile = async (api, project, iid, path) => {
		const set = await loadFiles(api, project, iid);
		const direct = set.files.get(path);
		if (direct !== void 0) return direct;
		let page = 2;
		while (set.hasMore && page <= 3) {
			const next = await api.listMrDiffs(project, iid, page, 100);
			for (const diff of next.diffs) {
				if (diff.path === "" || set.files.has(diff.path)) continue;
				const stats = patchStats(diff.patch);
				set.files.set(diff.path, {
					...diff,
					patch: diff.patch,
					additions: stats.additions,
					deletions: stats.deletions,
					binary: stats.binary
				});
				set.order.push(diff.path);
			}
			set.hasMore = next.hasMore;
			if (set.files.has(path)) return set.files.get(path);
			page += 1;
		}
	};
	const resolveTarget = async (input) => {
		const { workspaceId, host, project: requestedProject } = input;
		const knownProject = workspaceId === void 0 ? null : options.projectForWorkspace(workspaceId);
		if (workspaceId !== void 0 && (requestedProject === void 0 || requestedProject === "" || knownProject === null || knownProject === requestedProject)) {
			const status = await options.ensureWorkspace(workspaceId);
			if (status !== void 0 && status.gitlab && status.project !== null && status.project !== "") {
				const project = options.projectForWorkspace(workspaceId) ?? status.project;
				const workspaceHost = status.remote?.host;
				if ((requestedProject === void 0 || requestedProject === "" || requestedProject === project) && (host === void 0 || host === "" || workspaceHost === void 0 || host === workspaceHost)) {
					const api = options.apiForProject(project);
					if (api !== void 0) return {
						api,
						project,
						host: workspaceHost ?? host ?? "",
						checkoutPath: options.workspaceFor(workspaceId)?.path ?? "",
						foreign: false
					};
				}
			}
		}
		if (requestedProject !== void 0 && requestedProject !== "" && host !== void 0 && host !== "") {
			const checkout = await options.resolveCheckout(host, requestedProject);
			if (checkout !== void 0) return {
				api: options.apiForTarget(host, requestedProject),
				project: requestedProject,
				host,
				checkoutPath: checkout,
				foreign: true
			};
		}
	};
	const targetParams = (url) => ({
		workspaceId: workspaceForRequest(url),
		host: boundedText(url.searchParams.get("host"), 255) ?? void 0,
		project: boundedText(url.searchParams.get("project"), 512) ?? void 0
	});
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/turn-mrs",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const sessionId = boundedText(url.searchParams.get("sessionId"), 160);
				const turn = positiveInt(url.searchParams.get("turn"));
				if (sessionId === void 0 || turn === void 0 || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
					sendJson(res, 400, { error: "missing sessionId or turn" });
					return;
				}
				const key = `${sessionId}:${String(turn)}`;
				const cached = turnRefCache.get(key);
				if (cached !== void 0) {
					sendJson(res, 200, {
						refs: cached,
						available: true
					});
					return;
				}
				const events = await readSessionEvents(ctx, sessionId);
				if (events === void 0) {
					sendJson(res, 200, {
						refs: [],
						available: false
					});
					return;
				}
				const parts = [];
				for (const event of events) {
					if (event.type !== "assistant/message" || event.data?.turn !== turn) continue;
					for (const block of event.data.message?.content ?? []) if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
				}
				const refs = parseMrRefs(parts.join("\n"));
				turnRefCache.set(key, refs);
				trimMap(turnRefCache, TURN_CACHE_LIMIT);
				sendJson(res, 200, {
					refs,
					available: true
				});
			} catch {
				sendJson(res, 500, { error: "turn scan failed" });
			}
		}
	}), "dsh-gitlab: turn MR refs");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/session-mrs",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const sessionId = boundedText(new URL(req.url ?? "/", "http://x").searchParams.get("sessionId"), 160);
				if (sessionId === void 0 || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
					sendJson(res, 400, { error: "missing sessionId" });
					return;
				}
				const cached = sessionRefCache.get(sessionId);
				const liveCount = liveEventCount(ctx, sessionId);
				if (cached !== void 0 && now() - cached.at < SESSION_REF_TTL_MS && (liveCount === void 0 || cached.count === liveCount)) {
					sendJson(res, 200, {
						turns: cached.turns,
						available: true
					});
					return;
				}
				const scanned = await scanSessionRefs(ctx, sessionId);
				if (scanned === void 0) {
					sendJson(res, 200, {
						turns: {},
						available: false
					});
					return;
				}
				sessionRefCache.set(sessionId, {
					at: now(),
					count: scanned.count,
					turns: scanned.turns
				});
				trimMap(sessionRefCache, 50);
				sendJson(res, 200, {
					turns: scanned.turns,
					available: true
				});
			} catch {
				sendJson(res, 500, { error: "session scan failed" });
			}
		}
	}), "dsh-gitlab: session MR refs");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/mr",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const params = targetParams(url);
				const iid = positiveInt(url.searchParams.get("iid"));
				if (iid === void 0) {
					sendJson(res, 400, { error: "missing iid" });
					return;
				}
				if (params.host !== void 0 && !validHost(params.host)) {
					sendJson(res, 400, { error: "invalid host" });
					return;
				}
				if (params.workspaceId === void 0 && (params.host === void 0 || params.project === void 0)) {
					sendJson(res, 400, { error: "missing workspace or host/project" });
					return;
				}
				const target = await resolveTarget(params);
				if (target === void 0) {
					sendJson(res, 404, { error: "unknown workspace or project" });
					return;
				}
				const force = url.searchParams.get("refresh") === "1";
				const [mr, commitPage, fileSet, identity] = await Promise.all([
					target.api.getMr(target.project, iid),
					target.api.listMrCommits(target.project, iid),
					loadFiles(target.api, target.project, iid, force),
					loadIdentity(target.checkoutPath)
				]);
				const files = [];
				for (const path of fileSet.order) {
					const file = fileSet.files.get(path);
					if (file === void 0) continue;
					files.push({
						path: file.path,
						oldPath: file.oldPath,
						status: fileStatus(file),
						additions: file.additions,
						deletions: file.deletions,
						binary: file.binary,
						patchAvailable: file.patch !== null
					});
				}
				sendJson(res, 200, {
					workspaceId: params.workspaceId ?? "",
					project: target.project,
					host: target.host,
					checkoutPath: target.checkoutPath,
					foreign: target.foreign,
					mr,
					commits: commitPage.commits.map((commit) => ({
						...commit,
						mine: classifyCommit(commit, identity)
					})),
					files,
					hasMoreCommits: commitPage.hasMore,
					hasMoreFiles: fileSet.hasMore,
					overflow: fileSet.overflow,
					identity,
					fetchedAt: new Date(now()).toISOString()
				});
			} catch (error) {
				fail(res, error);
			}
		}
	}), "dsh-gitlab: MR detail route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/mr/commit",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const params = targetParams(url);
				const iid = positiveInt(url.searchParams.get("iid"));
				const sha = boundedText(url.searchParams.get("sha"), 64);
				if (!(params.workspaceId !== void 0 || params.host !== void 0 && params.project !== void 0) || params.host !== void 0 && !validHost(params.host) || iid === void 0 || sha === void 0 || !/^[0-9a-f]{7,64}$/i.test(sha)) {
					sendJson(res, 400, { error: "missing or invalid parameters" });
					return;
				}
				const target = await resolveTarget(params);
				if (target === void 0) {
					sendJson(res, 404, { error: "unknown workspace or project" });
					return;
				}
				sendJson(res, 200, {
					sha,
					files: (await target.api.listCommitDiffs(target.project, sha)).filter((diff) => diff.path !== "").map((diff) => ({
						path: diff.path,
						oldPath: diff.oldPath,
						status: fileStatus(diff)
					}))
				});
			} catch (error) {
				fail(res, error);
			}
		}
	}), "dsh-gitlab: MR commit route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/mr/file",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const params = targetParams(url);
				const iid = positiveInt(url.searchParams.get("iid"));
				const path = boundedText(url.searchParams.get("path"), 1024);
				if (!(params.workspaceId !== void 0 || params.host !== void 0 && params.project !== void 0) || params.host !== void 0 && !validHost(params.host) || iid === void 0 || path === void 0) {
					sendJson(res, 400, { error: "missing or invalid parameters" });
					return;
				}
				const target = await resolveTarget(params);
				if (target === void 0) {
					sendJson(res, 404, { error: "unknown workspace or project" });
					return;
				}
				const file = await findFile(target.api, target.project, iid, path);
				if (file === void 0) {
					sendJson(res, 404, { error: "file is not part of this merge request" });
					return;
				}
				const patch = file.patch ?? "";
				const truncated = patch.length > PATCH_RESPONSE_CHARS;
				sendJson(res, 200, {
					path: file.path,
					status: fileStatus(file),
					additions: file.additions,
					deletions: file.deletions,
					binary: file.binary,
					patch: truncated ? patch.slice(0, PATCH_RESPONSE_CHARS) : patch,
					truncated,
					unavailable: file.patch === null
				});
			} catch (error) {
				fail(res, error);
			}
		}
	}), "dsh-gitlab: MR file route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/branch-mrs",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				sendJson(res, 403, { error: "forbidden" });
				return;
			}
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const workspaceId = workspaceForRequest(url);
				if (workspaceId === void 0) {
					sendJson(res, 400, { error: "missing workspace" });
					return;
				}
				const status = await options.ensureWorkspace(workspaceId);
				if (status === void 0 || !status.gitlab || status.project === null) {
					sendJson(res, 404, { error: "unknown workspace or project" });
					return;
				}
				const branch = status.currentBranch;
				const mrs = branch === null ? [] : status.mrs.filter((mr) => mr.sourceBranch === branch);
				sendJson(res, 200, {
					workspaceId,
					project: status.project,
					host: status.remote?.host ?? "",
					branch,
					mrs: mrs.map((mr) => ({
						iid: mr.iid,
						title: mr.title,
						sourceBranch: mr.sourceBranch,
						targetBranch: mr.targetBranch,
						webUrl: mr.webUrl
					}))
				});
			} catch (error) {
				fail(res, error);
			}
		}
	}), "dsh-gitlab: branch MRs route");
}
//#endregion
//#region src/skill.ts
/**
* Local-checkout skill provider for the DeepSeek Harness skill seam. Each
* GitLab skill source is `git clone`d to a local directory; this provider
* scans that checkout for `SKILL.md` directory bundles and registers them on
* `ctx.skills`. Reads are local filesystem reads (fast, offline-capable) — the
* sync step (`git clone`/`git pull`) owns freshness, and writes (commit/push)
* belong to the separate management tools, not this read-only seam.
* @module @lim324/dsh-gitlab/src/skill
*/
const SKILL_FILE = "SKILL.md";
/**
* Extract the YAML frontmatter block from a skill file. Returns the parsed
* data map plus the remaining body, or undefined when the file has no
* frontmatter or the block is malformed.
*/
function parseFrontmatter(raw) {
	const firstLineEnd = raw.indexOf("\n");
	if (firstLineEnd < 0) return void 0;
	if (raw.slice(0, firstLineEnd).replace(/\r$/, "") !== "---") return void 0;
	const closing = findClosingFrontmatter(raw, firstLineEnd + 1);
	if (closing === void 0) return void 0;
	let parsed;
	try {
		parsed = parse(raw.slice(firstLineEnd + 1, closing.start));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	return {
		data: parsed,
		body: raw.slice(closing.bodyStart)
	};
}
/** Find the closing `---` line after the frontmatter opener. */
function findClosingFrontmatter(raw, start) {
	let lineStart = start;
	while (lineStart <= raw.length) {
		const nextNewline = raw.indexOf("\n", lineStart);
		const lineEnd = nextNewline < 0 ? raw.length : nextNewline;
		if (raw.slice(lineStart, lineEnd).replace(/\r$/, "") === "---") return {
			start: lineStart,
			bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1
		};
		if (nextNewline < 0) return void 0;
		lineStart = nextNewline + 1;
	}
}
/** Read a non-empty string frontmatter field. */
function stringField(data, key) {
	const value = data[key];
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
/** Normalize the two invocation switches, matching `dsh-skill-filesystem`. */
function parseInvocationPolicy(data) {
	const disableModelInvocation = frontmatterBoolean(data, "disable-model-invocation");
	const userInvocable = frontmatterBoolean(data, "user-invocable");
	return {
		modelInvocable: disableModelInvocation !== true,
		userInvocable: userInvocable !== false
	};
}
/** Parse a boolean frontmatter field accepting YAML and string spellings. */
function frontmatterBoolean(data, key) {
	if (!Object.hasOwn(data, key)) return void 0;
	const value = data[key];
	if (typeof value === "boolean") return value;
	if (value === 1 || value === "1") return true;
	if (value === 0 || value === "0") return false;
	if (typeof value === "string") switch (value.toLowerCase()) {
		case "true":
		case "yes":
		case "on": return true;
		case "false":
		case "no":
		case "off": return false;
	}
	throw new TypeError(`frontmatter field "${key}" must be a boolean`);
}
/**
* Parse one skill file into its normalized fields, returning undefined for a
* file missing required frontmatter or carrying an invalid name or policy.
*/
function parseSkill(raw, ctx) {
	const parsed = parseFrontmatter(raw);
	if (parsed === void 0) return void 0;
	const name = stringField(parsed.data, "name");
	const description = stringField(parsed.data, "description");
	if (name === void 0 || description === void 0) return void 0;
	if (!isSkillName(name)) return void 0;
	let invocation;
	try {
		invocation = parseInvocationPolicy(parsed.data);
	} catch (error) {
		ctx.logger.warn(`gitlab skill "${name}" ignored: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	const whenToUse = stringField(parsed.data, "whenToUse");
	return {
		name,
		description,
		...whenToUse === void 0 ? {} : { whenToUse },
		invocation,
		content: parsed.body.trim()
	};
}
/** Recursively collect every `SKILL.md` path under a directory. */
async function findSkillFiles(root) {
	const found = [];
	const walk = async (dir) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.isFile() && entry.name === SKILL_FILE) found.push(full);
		}
	};
	await walk(root);
	return found;
}
/**
* Build a local-checkout `SkillProvider`. `list()` scans the checkout for
* `SKILL.md` bundles and reads their frontmatter; `get()` re-reads one file's
* full body by its opaque locator.
*/
function createLocalSkillProvider(config, ctx) {
	return {
		name: config.providerName,
		async list(options) {
			options.signal?.throwIfAborted();
			const files = await findSkillFiles(config.localRoot);
			const candidates = [];
			for (const file of files) {
				options.signal?.throwIfAborted();
				let raw;
				try {
					raw = await readFile(file, "utf8");
				} catch (error) {
					ctx.logger.warn(`gitlab skill ${file} unreadable: ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
				const parsed = parseSkill(raw, ctx);
				if (parsed === void 0) continue;
				const directory = dirname(file);
				candidates.push({
					name: parsed.name,
					description: parsed.description,
					...parsed.whenToUse === void 0 ? {} : { whenToUse: parsed.whenToUse },
					invocation: parsed.invocation,
					source: config.source,
					provider: config.providerName,
					rank: config.rank,
					locator: {
						path: file,
						directory
					},
					resourceBase: {
						kind: "directory",
						path: directory
					}
				});
			}
			return candidates;
		},
		async get(candidate, options) {
			options.signal?.throwIfAborted();
			const locator = candidate.locator;
			let raw;
			try {
				raw = await readFile(locator.path, "utf8");
			} catch {
				return;
			}
			const parsed = parseSkill(raw, ctx);
			if (parsed === void 0 || parsed.name !== candidate.name) return void 0;
			return {
				name: parsed.name,
				description: parsed.description,
				...parsed.whenToUse === void 0 ? {} : { whenToUse: parsed.whenToUse },
				invocation: parsed.invocation,
				source: candidate.source,
				provider: config.providerName,
				resourceBase: {
					kind: "directory",
					path: locator.directory
				},
				content: parsed.content,
				path: locator.path
			};
		}
	};
}
//#endregion
//#region src/settings.ts
/**
* The user-editable settings section of the GitLab surface: the token the
* host uses for GitLab API access. The token carries the secret role, so
* settings wires redact it and the browser never reads a stored token back.
*
* DSH 0.2.0 derives settings namespaces from profile entries and removed
* `SettingsForms.register`, so this module no longer registers a namespace:
* the section **is** the plugin's own `Config`, edited through the Web
* settings panel and read from `apply(ctx, config)`.
*
* 🔴 The Cordis entry id must stay `gitlab` (see `GITLAB_ENTRY_ID` in
* `index.ts`): 0.2.0's `settings.yaml` importer maps a legacy section name to
* the owning entry id, so a `gitlab:` section in the old document lands in
* this entry instead of being skipped with a warning.
*
* @module @lim324/dsh-gitlab/src/settings
*/
/** Wire-safe skill-source schema, shared by the plugin config and the settings section. */
const GitlabSkillSourceSchema = z.object({
	id: z.string(),
	group: z.string(),
	baseUrl: z.string(),
	tokenEnv: z.string().role("credential-ref"),
	ref: z.string().default("main"),
	rank: z.natural().default(250),
	includeSubgroups: z.boolean().default(true)
});
/** Wire-safe schema for the per-host token overrides; every value carries the secret role. */
const GitlabHostTokensSchema = z.dict(z.string().role("secret"));
//#endregion
//#region src/index.ts
/**
* @lim324/dsh-gitlab — host half of the GitLab Web surface: enumerates
* the workspaces the harness knows (the workspace registry, with the launch
* cwd as fallback), detects which ones are GitLab repositories by their git
* remote, polls pipeline and open-MR snapshots per project into memory, and
* serves them to the client half over two loopback-fenced routes
* (`GET /gitlab/status`, `POST /gitlab/actions`, plus the `GET|POST
* /gitlab/settings` token route below). The client half picks the entry
* matching the current session's workspace. GitLab tokens stay on the host;
* the browser only ever sees snapshots and action results, and never reads a
* saved token back. The `gitlab` settings namespace holds the token durably
* (persisted by the settings provider); edits re-tokenize every live client
* without a restart.
* @module @lim324/dsh-gitlab
*/
const execFileAsync = promisify(execFile);
/** Stable Cordis plugin name. */
const name = "dsh-gitlab";
/**
* The Cordis entry id owning this plugin's `Config`.
*
* DSH 0.2.0 keys settings by **entry id** (`settings.describe()` reports
* `ns: entry.options.id`) and its legacy-`settings.yaml` importer maps a
* section name onto that same id. The entry id is therefore also the settings
* namespace and the legacy section name, and all three must agree — which is
* why the profile's `cordis.patch.yml` mounts this plugin as `- id: gitlab`
* rather than `dsh-gitlab`.
*
* 🔴 Renaming it strands stored settings: the old `gitlab:` section would no
* longer match an entry, and 0.2.0 would skip it with a warning, leaving the
* tokens only in `settings.yaml.imported`.
*/
const GITLAB_ENTRY_ID = "gitlab";
/** Services required before the GitLab surface can mount. */
const inject = ["webServer"];
const Config = z.object({
	token: z.string().role("secret").volatile(),
	project: z.string(),
	baseUrl: z.string(),
	pollMs: z.natural().min(5e3).default(3e4),
	tokenEnv: z.string().role("credential-ref").default("GITLAB_TOKEN"),
	skillSources: z.array(GitlabSkillSourceSchema).default([]).volatile(),
	hostTokens: GitlabHostTokensSchema.volatile(),
	skillCloneRoot: z.string(),
	checkoutRoots: z.array(z.string()).default(["~/Desktop/gitlab"])
});
/** Upper bound for one action request body. */
const MAX_ACTION_BYTES = 8192;
/**
* Probe budget for `GET https://<host>/api/v4/version`.
*
* Five seconds turned out to be too tight on this machine's network path: the
* TLS handshake alone measures ~4–5 s for both gitlab.com and api.github.com,
* so a 5 s budget aborted every probe and the whole surface reported "not a
* GitLab repository" for a repository whose remote it had detected correctly.
* A concluded probe is cached per host, so the larger budget is paid at most
* once per host per process.
*/
const GITLAB_PROBE_TIMEOUT_MS = 15e3;
/**
* Resource-safety bound, not a tunable: a skill source may hold dozens of
* repositories, and cloning or pulling them all at once would spawn a
* corresponding number of git processes and TLS connections. Run at most this
* many git operations concurrently per sync.
*/
const SKILL_SYNC_CONCURRENCY = 6;
/**
* Run `fn` over `items` with at most `limit` in-flight invocations, preserving
* order-independent completion. Failures are the caller's to handle.
* @param items - the work items.
* @param limit - the concurrency ceiling.
* @param fn - the per-item async work.
*/
async function mapWithConcurrency(items, limit, fn) {
	let cursor = 0;
	const worker = async () => {
		while (cursor < items.length) {
			const item = items[cursor++];
			await fn(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
/**
* Validate an untrusted array into skill sources. Every entry needs a
* non-empty string `id` and `group`; the optional fields are kept only when
* their declared type matches (anything else is dropped and re-defaulted by
* the settings schema). Returns undefined when the input is not an array or
* any entry lacks id/group.
* @param value - the request body's `sources` field.
* @returns the parsed sources, or undefined when malformed.
*/
function parseSkillSources(value) {
	if (!Array.isArray(value)) return void 0;
	const sources = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null) return void 0;
		const row = item;
		const id = typeof row.id === "string" ? row.id : "";
		const group = typeof row.group === "string" ? row.group : "";
		if (id === "" || group === "") return void 0;
		const stringField = (key) => typeof row[key] === "string" ? row[key] : void 0;
		sources.push({
			id,
			group,
			baseUrl: stringField("baseUrl"),
			tokenEnv: stringField("tokenEnv"),
			ref: stringField("ref"),
			rank: typeof row.rank === "number" ? row.rank : void 0,
			includeSubgroups: typeof row.includeSubgroups === "boolean" ? row.includeSubgroups : void 0
		});
	}
	return sources;
}
/** Test hook: tests substitute a fake fetch and git runners; production never touches this. */
const internals = {};
/**
* Read the URL of a checkout's remote, preferring the conventional `origin`.
*
* `origin` is only a convention: a workspace cloned by hand may carry a single
* differently named remote (e.g. `git remote add gitlab …`). Asking git for
* `origin` alone made the whole surface report "not a GitLab repository" for
* such a checkout even though that remote points at GitLab. Whether the remote
* actually serves the GitLab API is not decided here — the caller probes the
* host and answers `gitlab: false` when the probe fails.
* @param dir - the directory to inspect.
* @returns the remote URL to probe.
* @throws when the directory is not a git checkout or has no remote at all.
*/
async function readRemoteUrl(dir) {
	const { stdout } = await execFileAsync("git", [
		"-C",
		dir,
		"remote"
	]);
	const names = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
	const name = names.includes("origin") ? "origin" : names[0];
	if (name === void 0) throw new Error(`no git remote in ${dir}`);
	return (await execFileAsync("git", [
		"-C",
		dir,
		"remote",
		"get-url",
		name
	])).stdout;
}
/**
* Resolve a directory's GitLab remote, preferring `origin`; undefined when the
* directory is not a git checkout or exposes no GitLab remote.
* @param cwd - the directory to inspect.
* @param run - the git runner (injected for tests).
* @returns the parsed remote, or undefined.
*/
async function detectRemote(cwd, run = internals.runGit ?? readRemoteUrl) {
	try {
		return parseGitRemote(await run(cwd));
	} catch {
		return;
	}
}
/**
* Resolve the currently checked-out branch of a directory; undefined when
* the directory is not a git checkout (e.g. a detached HEAD).
* @param dir - the workspace directory.
* @param run - the git runner (injected for tests).
* @returns the branch name, or undefined.
*/
async function detectCurrentBranch(dir, run = internals.runGitBranch ?? ((directory) => execFileAsync("git", [
	"-C",
	directory,
	"branch",
	"--show-current"
]).then((result) => result.stdout))) {
	try {
		const branch = (await run(dir)).trim();
		return branch === "" ? void 0 : branch;
	} catch {
		return;
	}
}
/** Read a JSON body up to the size bound; undefined means over the bound or unparsable. */
async function readJsonBody(req) {
	const declared = req.headers["content-length"];
	if (declared !== void 0 && Number(declared) > MAX_ACTION_BYTES) return void 0;
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		total += buffer.length;
		if (total > MAX_ACTION_BYTES) return void 0;
		chunks.push(buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return;
	}
}
/**
* Mount the GitLab surface: workspace enumeration, remote detection, the
* per-project polled rows, and the two fenced routes. Workspaces without a
* GitLab remote still appear with `gitlab: false` so the client half can
* render the not-a-GitLab state.
* @param ctx - plugin context carrying the webServer service.
* @param config - validated {@link Config}.
*/
function apply(ctx, config) {
	const configToken = config.token?.get();
	const configHostTokens = config.hostTokens?.get();
	const configSkillSources = config.skillSources?.get() ?? [];
	const credentials = ctx.get("credentials");
	let settingsSection;
	const resolveToken = (host) => {
		return (host !== void 0 && host !== "" ? settingsSection?.hostTokens?.[host] : void 0) ?? settingsSection?.token ?? configToken ?? credentials?.resolve(config.tokenEnv ?? "GITLAB_TOKEN")?.value ?? process.env[config.tokenEnv ?? "GITLAB_TOKEN"];
	};
	let skillSources = [...configSkillSources];
	let resyncProviders;
	const sourcesKey = (sources) => JSON.stringify([...sources].sort((a, b) => a.id.localeCompare(b.id)).map((source) => [
		source.id,
		source.group,
		source.baseUrl ?? null,
		source.tokenEnv ?? null,
		source.ref ?? null,
		source.rank ?? null,
		source.includeSubgroups ?? null
	]));
	const effectiveSkillSources = (settingsSources) => settingsSources !== void 0 && settingsSources.length > 0 ? settingsSources : [...configSkillSources];
	const rowsByProject = /* @__PURE__ */ new Map();
	const apisByProject = /* @__PURE__ */ new Map();
	const foreignApis = /* @__PURE__ */ new Map();
	const checkoutByProject = /* @__PURE__ */ new Map();
	const remoteByCheckoutPath = /* @__PURE__ */ new Map();
	const CHECKOUT_TTL_MS = 6e4;
	const remoteByWorkspace = /* @__PURE__ */ new Map();
	const projectByWorkspace = /* @__PURE__ */ new Map();
	const defaultBranchByProject = /* @__PURE__ */ new Map();
	const branchesByProject = /* @__PURE__ */ new Map();
	const currentBranchByWorkspace = /* @__PURE__ */ new Map();
	const pollers = /* @__PURE__ */ new Map();
	const ensuring = /* @__PURE__ */ new Map();
	/** One detection result per host, so workspaces sharing a host probe once. */
	const probeByHost = /* @__PURE__ */ new Map();
	/**
	* Detect a GitLab instance by its API rather than its host name: a GET of
	* `/api/v4/version` answering 200 with a version document, or 401 (the
	* endpoint exists but demands authentication), proves the host serves the
	* GitLab API; anything else does not. Network and TLS failures leave the
	* host undetected — explicit `config.baseUrl` remains the escape hatch.
	*
	* Only a definite answer is cached. A transport failure says nothing about
	* the host, so remembering it would poison this cache for the rest of the
	* process — and the probe's answer gates the whole surface, so one timed-out
	* handshake would report "not a GitLab repository" until a restart. Retrying
	* costs one request per workspace view and lets a slow link recover.
	* @param host - the remote host to probe.
	* @returns whether the host serves the GitLab API.
	*/
	const probeGitlab = async (host) => {
		const cached = probeByHost.get(host);
		if (cached !== void 0) return cached;
		try {
			const res = await (internals.fetchImpl ?? fetch)(`https://${host}/api/v4/version`, { signal: AbortSignal.timeout(GITLAB_PROBE_TIMEOUT_MS) });
			const result = res.status === 401 || res.ok && (await res.text()).includes("\"version\"");
			probeByHost.set(host, result);
			return result;
		} catch {
			return false;
		}
	};
	ctx.effect(() => () => {
		for (const timer of pollers.values()) clearInterval(timer);
		pollers.clear();
	}, "dsh-gitlab: pollers");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/status",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			/* v8 ignore next -- `?? '/'` arm: node:http always sets url on server requests. */
			const workspaceId = new URL(req.url ?? "/", "http://x").searchParams.get("workspaceId");
			if (workspaceId === null) {
				res.writeHead(400);
				res.end("missing workspaceId");
				return;
			}
			const status = await ensure(workspaceId);
			if (status === void 0) {
				res.writeHead(404);
				res.end("unknown workspace");
				return;
			}
			res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(status));
		}
	}), "dsh-gitlab: status route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/actions",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405);
				res.end();
				return;
			}
			const action = await readJsonBody(req);
			if (action === void 0 || typeof action.project !== "string") {
				res.writeHead(400);
				res.end("bad request");
				return;
			}
			if (action.op !== "approve" && action.op !== "merge" && action.op !== "close" && action.op !== "create-mr") {
				res.writeHead(400);
				res.end("bad request");
				return;
			}
			if (action.op !== "create-mr" && typeof action.iid !== "number") {
				res.writeHead(400);
				res.end("bad request");
				return;
			}
			const api = apisByProject.get(action.project);
			if (api === void 0) {
				res.writeHead(409);
				res.end("unknown GitLab project");
				return;
			}
			if (!api.hasToken()) {
				res.writeHead(401);
				res.end("token required");
				return;
			}
			try {
				if (action.op === "approve") {
					await api.approveMr(action.project, action.iid);
					await refresh(action.project);
				} else if (action.op === "merge") {
					await api.mergeMr(action.project, action.iid);
					await refresh(action.project);
				} else if (action.op === "close") {
					await api.closeMr(action.project, action.iid);
					await refresh(action.project);
				} else {
					const workspaceId = [...projectByWorkspace.entries()].find(([, project]) => project === action.project)?.[0];
					const source = workspaceId === void 0 ? void 0 : resolveWorkspace(workspaceId);
					const currentBranch = source === void 0 || source.path === "" ? null : await detectCurrentBranch(source.path).catch(() => null);
					const sourceBranch = action.sourceBranch !== void 0 && action.sourceBranch !== "" ? action.sourceBranch : currentBranch ?? void 0;
					if (sourceBranch === void 0) {
						res.writeHead(409);
						res.end("cannot resolve the source branch");
						return;
					}
					const targetBranch = action.targetBranch !== void 0 && action.targetBranch !== "" ? action.targetBranch : defaultBranchByProject.get(action.project) ?? "main";
					const title = action.title !== void 0 && action.title !== "" ? action.title : `Merge ${sourceBranch} into ${targetBranch}`;
					const created = await api.createMr(action.project, {
						sourceBranch,
						targetBranch,
						title
					});
					await refresh(action.project);
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({
						ok: true,
						iid: created.iid,
						webUrl: created.webUrl
					}));
					return;
				}
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: true }));
			} catch (error) {
				res.writeHead(502);
				res.end(error instanceof Error ? error.message : "GitLab API error");
			}
		}
	}), "dsh-gitlab: actions route");
	/** Look one workspace up by id: the registry, the cwd sentinel, or the configured project. */
	/**
	* A GitLab client for a project that is not the open workspace's project.
	* The token is resolved for the link's host (settings per-host token, then
	* the default), never borrowed from another host.
	*/
	const apiForTarget = (host, project) => {
		const key = `${host}/${project}`;
		const cached = foreignApis.get(key);
		if (cached !== void 0) return cached;
		const api = new GitlabApi({
			baseUrl: config.baseUrl ?? `https://${host}/api/v4`,
			tokenProvider: () => settingsSection?.hostTokens?.[host] ?? configHostTokens?.[host],
			fetchImpl: internals.fetchImpl
		});
		foreignApis.set(key, api);
		if (foreignApis.size > 64) {
			const oldest = foreignApis.keys().next().value;
			if (oldest !== void 0) foreignApis.delete(oldest);
		}
		return api;
	};
	/**
	* Find a local checkout for an MR's project: first the configured roots as
	* `<root>/<host>/<project>`, then registered workspaces whose origin matches.
	* The checkout is the authorization anchor for a foreign card and the place
	* where identity and release gates run.
	*/
	const resolveCheckout = async (host, project) => {
		const key = `${host}/${project}`;
		const cached = checkoutByProject.get(key);
		if (cached !== void 0 && Date.now() - cached.at < CHECKOUT_TTL_MS) return cached.path;
		let found;
		const roots = (config.checkoutRoots ?? []).map((root) => root.startsWith("~/") ? join(homedir(), root.slice(2)) : root);
		for (const root of roots) {
			const rootPath = resolve(root);
			const candidate = resolve(rootPath, host, project);
			if (!candidate.startsWith(rootPath + sep) || !existsSync(join(candidate, ".git"))) continue;
			const remote = await detectRemote(candidate);
			if (remote?.host === host && remote.project === project) {
				found = candidate;
				break;
			}
		}
		if (found === void 0) {
			const registry = ctx.get("workspaceRegistry");
			for (const entry of registry?.list() ?? []) {
				if (entry.path === "" || !existsSync(join(entry.path, ".git"))) continue;
				const cachedRemote = remoteByCheckoutPath.get(entry.path);
				let remote;
				if (cachedRemote !== void 0 && Date.now() - cachedRemote.at < CHECKOUT_TTL_MS) remote = cachedRemote.remote;
				else {
					remote = await detectRemote(entry.path);
					remoteByCheckoutPath.set(entry.path, {
						at: Date.now(),
						remote
					});
				}
				if (remote?.host === host && remote.project === project) {
					found = entry.path;
					break;
				}
			}
		}
		checkoutByProject.set(key, {
			at: Date.now(),
			path: found
		});
		if (checkoutByProject.size > 64) {
			const oldest = checkoutByProject.keys().next().value;
			if (oldest !== void 0) checkoutByProject.delete(oldest);
		}
		return found;
	};
	const resolveWorkspace = (workspaceId) => {
		if (config.project !== void 0) return workspaceId === "__configured__" ? {
			id: "__configured__",
			path: "",
			title: config.project
		} : void 0;
		if (workspaceId === "__cwd__") return {
			id: "__cwd__",
			path: process.cwd(),
			title: basename(process.cwd())
		};
		return ctx.get("workspaceRegistry")?.list().find((entry) => entry.id === workspaceId);
	};
	const refresh = async (project) => {
		const api = apisByProject.get(project);
		const rows = rowsByProject.get(project);
		if (api === void 0 || rows === void 0) return;
		try {
			const [pipelines, mrs, branches] = await Promise.all([
				api.listPipelines(project),
				api.listMrs(project),
				api.listBranches(project).catch(() => void 0)
			]);
			await Promise.all(pipelines.map(async (pipeline) => {
				const { jobs, commit } = await api.listPipelineJobs(project, pipeline.id);
				pipeline.jobs = jobs;
				pipeline.commit = commit;
			}));
			rows.pipelines = pipelines;
			rows.mrs = mrs;
			rows.error = null;
			if (branches !== void 0) branchesByProject.set(project, branches);
			for (const [workspaceId, workspaceProject] of projectByWorkspace) {
				if (workspaceProject !== project) continue;
				const source = resolveWorkspace(workspaceId);
				if (source === void 0 || source.path === "") continue;
				currentBranchByWorkspace.set(workspaceId, await detectCurrentBranch(source.path).catch(() => null) ?? null);
			}
		} catch (error) {
			rows.pipelines = [];
			rows.mrs = [];
			branchesByProject.set(project, []);
			rows.error = error instanceof Error ? error.message : String(error);
		}
	};
	/**
	* Resolve one workspace's status row, detecting its remote and starting a
	* poller on first request. Only workspaces the client has actually asked
	* for are ever detected or polled; unknown ids answer 404. Deduplicated per
	* workspace id, so concurrent polls of the same workspace share one
	* detection pass.
	* @param workspaceId - the workspace the client is viewing.
	* @returns the status row, or undefined for an unknown workspace.
	*/
	const ensure = (workspaceId) => {
		const pending = ensuring.get(workspaceId);
		if (pending !== void 0) return pending;
		const promise = (async () => {
			const source = resolveWorkspace(workspaceId);
			if (source === void 0) return void 0;
			if (!projectByWorkspace.has(source.id)) {
				let remote;
				if (source.path !== "") remote = await detectRemote(source.path);
				if (config.project !== void 0) {
					remoteByWorkspace.set(source.id, null);
					projectByWorkspace.set(source.id, config.project);
				} else if (remote !== void 0 && (config.baseUrl !== void 0 || await probeGitlab(remote.host))) {
					remoteByWorkspace.set(source.id, remote);
					projectByWorkspace.set(source.id, remote.project);
				} else {
					remoteByWorkspace.set(source.id, remote ?? null);
					projectByWorkspace.set(source.id, null);
				}
			}
			const project = projectByWorkspace.get(source.id) ?? null;
			if (project !== null && project !== void 0 && !apisByProject.has(project)) {
				const remote = remoteByWorkspace.get(source.id);
				const api = new GitlabApi({
					baseUrl: config.baseUrl ?? (remote === null || remote === void 0 ? "https://gitlab.com/api/v4" : `https://${remote.host}/api/v4`),
					tokenProvider: () => resolveToken(remote?.host),
					fetchImpl: internals.fetchImpl
				});
				apisByProject.set(project, api);
				rowsByProject.set(project, {
					pipelines: [],
					mrs: [],
					error: null
				});
				defaultBranchByProject.set(project, await api.getDefaultBranch(project).catch(() => null));
				branchesByProject.set(project, await api.listBranches(project).catch(() => []));
				currentBranchByWorkspace.set(source.id, source.path === "" ? null : await detectCurrentBranch(source.path).catch(() => null) ?? null);
				await refresh(project);
				pollers.set(project, setInterval(() => {
					refresh(project);
				}, config.pollMs ?? 3e4));
			}
			const rows = project === null || project === void 0 ? void 0 : rowsByProject.get(project);
			return {
				workspaceId: source.id,
				title: source.title,
				gitlab: project !== null && project !== void 0,
				remote: remoteByWorkspace.get(source.id) ?? null,
				project,
				authed: project === null || project === void 0 ? false : apisByProject.get(project)?.hasToken() ?? false,
				currentBranch: currentBranchByWorkspace.get(source.id) ?? null,
				defaultBranch: project === null || project === void 0 ? null : defaultBranchByProject.get(project) ?? null,
				branches: project === null || project === void 0 ? [] : branchesByProject.get(project) ?? [],
				pipelines: rows?.pipelines ?? [],
				mrs: rows?.mrs ?? [],
				error: rows?.error ?? null
			};
		})();
		ensuring.set(workspaceId, promise);
		promise.then(() => {
			ensuring.delete(workspaceId);
		}, () => {
			ensuring.delete(workspaceId);
		});
		return promise;
	};
	registerMrRoutes({
		ctx,
		config,
		ensureWorkspace: (workspaceId) => ensure(workspaceId),
		projectForWorkspace: (workspaceId) => projectByWorkspace.get(workspaceId) ?? null,
		workspaceFor: (workspaceId) => resolveWorkspace(workspaceId),
		apiForProject: (project) => apisByProject.get(project),
		apiForTarget,
		resolveCheckout
	});
	let settingsFace;
	ctx.inject(["settings"], (settingsCtx) => {
		/**
		* Reconcile the live surface with a new section value.
		*
		* DSH 0.2.0 removed `SettingsForms.register` and `scope.watch`: the settings
		* namespace is this entry's own `Config`, so the persisted value arrives
		* through `apply(ctx, config)`. That leaves exactly two moments to react to
		* — the boot-time seed and this plugin's own writes — so both funnel here.
		*/
		const reconcileSection = (next) => {
			settingsSection = next;
			for (const project of rowsByProject.keys()) refresh(project);
			const nextSources = effectiveSkillSources(next.skillSources);
			if (sourcesKey(skillSources) !== sourcesKey(nextSources)) {
				skillSources = nextSources;
				if (resyncProviders !== void 0) resyncProviders();
			}
		};
		reconcileSection({
			token: configToken,
			hostTokens: configHostTokens === void 0 ? void 0 : { ...configHostTokens },
			skillSources: [...configSkillSources]
		});
		const revisionOf = () => settingsCtx.settings.describe({ redactSecrets: true }).find((candidate) => candidate.ns === GITLAB_ENTRY_ID)?.revision;
		/**
		* Fold one accepted write into the local section. Secrets read back redacted
		* through `describe()`, so the value this plugin just wrote is the only
		* trustworthy source for `tokenSet` / `hostTokens` until the next boot.
		*/
		const sectionAfterWrite = (host, token, sources) => {
			const current = settingsSection ?? {};
			if (sources !== void 0) return {
				...current,
				skillSources: sources
			};
			if (token === void 0) {
				if (host === void 0 || host === "") {
					const cleared = { ...current };
					delete cleared.token;
					return cleared;
				}
				const hostTokens = { ...current.hostTokens ?? {} };
				delete hostTokens[host];
				return {
					...current,
					hostTokens
				};
			}
			if (host === void 0 || host === "") return {
				...current,
				token
			};
			return {
				...current,
				hostTokens: {
					...current.hostTokens ?? {},
					[host]: token
				}
			};
		};
		settingsFace = {
			get: () => ({
				available: true,
				writable: settingsCtx.settings.writable,
				tokenSet: settingsSection?.token !== void 0,
				hostTokens: Object.keys(settingsSection?.hostTokens ?? {}),
				revision: revisionOf()
			}),
			update: async (host, token, expectedRevision) => {
				if (token === void 0) {
					const path = host === void 0 || host === "" ? ["token"] : ["hostTokens", host];
					await settingsCtx.settings.mutate(GITLAB_ENTRY_ID, [{
						op: "unset",
						path
					}], expectedRevision);
				} else if (host === void 0 || host === "") await settingsCtx.settings.update(GITLAB_ENTRY_ID, { token }, expectedRevision);
				else await settingsCtx.settings.update(GITLAB_ENTRY_ID, { hostTokens: { [host]: token } }, expectedRevision);
				reconcileSection(sectionAfterWrite(host, token));
			},
			updateSources: async (sources, expectedRevision) => {
				await settingsCtx.settings.update(GITLAB_ENTRY_ID, { skillSources: sources }, expectedRevision);
				reconcileSection(sectionAfterWrite(void 0, void 0, sources));
			}
		};
	});
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/settings",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify(settingsFace?.get() ?? { available: false }));
				return;
			}
			if (req.method === "POST") {
				if (settingsFace === void 0) {
					res.writeHead(503);
					res.end("settings service is not mounted");
					return;
				}
				const action = await readJsonBody(req);
				const clear = action?.clear === true;
				const token = typeof action?.token === "string" && action.token !== "" ? action.token : void 0;
				const host = typeof action?.host === "string" && action.host !== "" ? action.host : void 0;
				if (action === void 0 || !clear && token === void 0) {
					res.writeHead(400);
					res.end("token or clear required");
					return;
				}
				const expectedRevision = typeof action.expectedRevision === "number" ? action.expectedRevision : void 0;
				try {
					await settingsFace.update(host, clear ? void 0 : token, expectedRevision);
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify(settingsFace.get()));
				} catch (error) {
					if (error instanceof SettingsConflictError) {
						res.writeHead(409);
						res.end("settings-conflict");
					} else {
						res.writeHead(400);
						res.end(error instanceof Error ? error.message : "settings rejected");
					}
				}
				return;
			}
			res.writeHead(405);
			res.end();
		}
	}), "dsh-gitlab: settings route");
	const cloneRoot = config.skillCloneRoot ?? join(process.env.DSH_HOME || join(homedir(), ".dsh"), "skills-gitlab");
	const sourceGitHost = (source) => (source.baseUrl ?? config.baseUrl ?? "https://gitlab.com/api/v4").replace(/\/api\/v4\/?$/, "");
	const sourceHostName = (source) => sourceGitHost(source).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
	const sourceToken = (source) => {
		const host = sourceHostName(source);
		const tokenEnv = source.tokenEnv ?? config.tokenEnv ?? "GITLAB_TOKEN";
		return settingsSection?.hostTokens?.[host] ?? settingsSection?.token ?? configToken ?? credentials?.resolve(tokenEnv)?.value ?? process.env[tokenEnv];
	};
	const sourceById = (id) => skillSources.find((source) => source.id === id);
	const skillStatus = async () => {
		const sources = [];
		for (const source of skillSources) {
			const checkoutRoot = join(cloneRoot, source.id);
			const local = await readdir(checkoutRoot, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)).catch(() => []);
			const localSet = new Set(local);
			const api = new GitlabApi({
				baseUrl: source.baseUrl ?? config.baseUrl ?? "https://gitlab.com/api/v4",
				tokenProvider: () => sourceToken(source)
			});
			let repos = [];
			try {
				repos = (await api.listGroupProjects(source.group, source.includeSubgroups ?? true)).map((repo) => ({
					name: repo.name,
					pulled: localSet.has(repo.name)
				}));
			} catch {
				repos = local.map((name) => ({
					name,
					pulled: true
				}));
			}
			sources.push({
				...source,
				repos
			});
		}
		return { sources };
	};
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/skills/status",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method !== "GET") {
				res.writeHead(405);
				res.end();
				return;
			}
			try {
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({
					...await skillStatus(),
					revision: settingsFace?.get().revision
				}));
			} catch (error) {
				res.writeHead(500);
				res.end(error instanceof Error ? error.message : "status failed");
			}
		}
	}), "dsh-gitlab: skills status route");
	const syncRepoRow = async (checkoutRoot, source, repo) => {
		const dest = join(checkoutRoot, repo.name);
		if (existsSync(dest)) {
			await refreshOriginToken(dest, sourceToken(source));
			await gitPull(dest);
		} else await gitClone(`${sourceGitHost(source)}/${repo.pathWithNamespace}.git`, sourceToken(source), dest);
	};
	const syncSource = async (source) => {
		const checkoutRoot = join(cloneRoot, source.id);
		await mkdir(checkoutRoot, { recursive: true });
		await mapWithConcurrency(await new GitlabApi({
			baseUrl: source.baseUrl ?? config.baseUrl ?? "https://gitlab.com/api/v4",
			tokenProvider: () => sourceToken(source)
		}).listGroupProjects(source.group, source.includeSubgroups ?? true), SKILL_SYNC_CONCURRENCY, async (repo) => {
			try {
				await syncRepoRow(checkoutRoot, source, repo);
			} catch (error) {
				ctx.logger.warn(`dsh-gitlab: skill repo ${repo.pathWithNamespace} sync failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	};
	const syncRepo = async (source, repoName) => {
		const checkoutRoot = join(cloneRoot, source.id);
		await mkdir(checkoutRoot, { recursive: true });
		const repo = (await new GitlabApi({
			baseUrl: source.baseUrl ?? config.baseUrl ?? "https://gitlab.com/api/v4",
			tokenProvider: () => sourceToken(source)
		}).listGroupProjects(source.group, source.includeSubgroups ?? true)).find((candidate) => candidate.name === repoName);
		if (repo === void 0) throw new Error(`repository "${repoName}" is not in group ${source.group}`);
		await syncRepoRow(checkoutRoot, source, repo);
	};
	const invalidators = /* @__PURE__ */ new Map();
	const invalidateAll = () => {
		for (const invalidate of invalidators.values()) invalidate();
	};
	ctx.inject(["skills"], (skillsCtx) => {
		const cleanups = [];
		resyncProviders = () => {
			for (const cleanup of cleanups) cleanup();
			cleanups.length = 0;
			invalidators.clear();
			for (const source of skillSources) {
				const provider = createLocalSkillProvider({
					localRoot: join(cloneRoot, source.id),
					rank: source.rank ?? 250,
					source: "gitlab",
					providerName: `gitlab:${source.id}`
				}, ctx);
				cleanups.push(skillsCtx.skills.registerProvider((control) => {
					invalidators.set(source.id, control.invalidate);
					return provider;
				}));
			}
			invalidateAll();
		};
		resyncProviders();
		skillsCtx.effect(() => () => {
			for (const cleanup of cleanups) cleanup();
			cleanups.length = 0;
		});
	});
	const requireApproval = async (exec, toolName, reason) => {
		const approval = ctx.get("approval");
		if (approval === void 0 || exec.agent === void 0) throw new Error(`${toolName} cannot be approved in this context`);
		const outcome = await approval.request({
			agent: exec.agent,
			toolName,
			reason,
			signal: exec.signal
		});
		if (outcome !== "allowed-once") throw new Error(`${toolName} not approved: ${outcome}`);
	};
	ctx.inject(["tools"], (toolCtx) => {
		toolCtx.tools.register(defineTool({
			name: "gitlab_skill_pull",
			description: "Sync GitLab-backed skills into the local checkout so the skill catalog reflects the latest remote state. Omit sourceId to sync every configured source.",
			parameters: { sourceId: {
				type: "string",
				description: "Optional source id; omit to sync every configured source."
			} },
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { synced: {
						type: "array",
						items: { type: "string" },
						required: true
					} }
				},
				render: (_args, value) => [{
					type: "text",
					text: `Synced skill sources: ${value.synced.join(", ")}`
				}]
			},
			async execute(args) {
				const target = typeof args.sourceId === "string" ? sourceById(args.sourceId) : void 0;
				const targets = target !== void 0 ? [target] : skillSources;
				await Promise.all(targets.map((source) => syncSource(source)));
				invalidateAll();
				return { synced: targets.map((source) => source.id) };
			},
			presentCall(args) {
				return {
					card: "generic",
					title: "Pull GitLab skills",
					kind: "fetch",
					rawInput: args.sourceId ?? "all"
				};
			}
		}));
		toolCtx.tools.register(defineTool({
			name: "gitlab_skill_save",
			description: "Write one checked-out skill's SKILL.md back to its GitLab repository (commit + push). Requires approval.",
			parameters: {
				sourceId: {
					type: "string",
					required: true,
					description: "The source id."
				},
				repo: {
					type: "string",
					required: true,
					description: "The repository (skill) name."
				},
				content: {
					type: "string",
					required: true,
					description: "The full SKILL.md content to write."
				},
				message: {
					type: "string",
					description: "Optional commit message."
				}
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { repo: {
						type: "string",
						required: true
					} }
				},
				render: (_args, value) => [{
					type: "text",
					text: `Saved skill ${String(value.repo)}`
				}]
			},
			async execute(args, exec) {
				const source = sourceById(args.sourceId);
				if (source === void 0) throw new Error(`unknown sourceId "${args.sourceId}"`);
				const dest = join(cloneRoot, source.id, args.repo);
				if (!existsSync(dest)) throw new Error(`skill repository "${args.repo}" is not checked out; pull it first`);
				await requireApproval(exec, "gitlab_skill_save", `commit SKILL.md of "${args.repo}" to ${source.group}`);
				await writeFile(join(dest, "SKILL.md"), args.content);
				await refreshOriginToken(dest, sourceToken(source));
				await gitCommitPush(dest, typeof args.message === "string" && args.message !== "" ? args.message : `update skill ${args.repo}`);
				invalidateAll();
				return { repo: args.repo };
			},
			presentCall(args) {
				return {
					card: "generic",
					title: `Save skill ${args.repo}`,
					kind: "edit",
					rawInput: args.repo
				};
			}
		}));
		toolCtx.tools.register(defineTool({
			name: "gitlab_skill_remove",
			description: "Delete only the local checkout of one skill; the remote GitLab repository is left untouched.",
			parameters: {
				sourceId: {
					type: "string",
					required: true,
					description: "The source id."
				},
				repo: {
					type: "string",
					required: true,
					description: "The repository (skill) name."
				}
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { repo: {
						type: "string",
						required: true
					} }
				},
				render: (_args, value) => [{
					type: "text",
					text: `Removed local checkout of ${String(value.repo)}`
				}]
			},
			async execute(args) {
				const source = sourceById(args.sourceId);
				if (source === void 0) throw new Error(`unknown sourceId "${args.sourceId}"`);
				await rm(join(cloneRoot, source.id, args.repo), {
					recursive: true,
					force: true
				});
				invalidateAll();
				return { repo: args.repo };
			},
			presentCall(args) {
				return {
					card: "generic",
					title: `Remove local skill ${args.repo}`,
					kind: "delete",
					rawInput: args.repo
				};
			}
		}));
	});
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/skills/pull",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405);
				res.end();
				return;
			}
			const body = await readJsonBody(req);
			const target = typeof body?.sourceId === "string" ? sourceById(body.sourceId) : void 0;
			if (body?.sourceId !== void 0 && target === void 0) {
				res.writeHead(404);
				res.end("unknown sourceId");
				return;
			}
			const repo = typeof body?.repo === "string" && body.repo !== "" ? body.repo : void 0;
			try {
				if (repo !== void 0) {
					if (target === void 0) throw new Error("repo requires a sourceId");
					await syncRepo(target, repo);
				} else {
					const targets = target !== void 0 ? [target] : skillSources;
					await Promise.all(targets.map((source) => syncSource(source)));
				}
				invalidateAll();
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: true }));
			} catch (error) {
				res.writeHead(500);
				res.end(error instanceof Error ? error.message : "sync failed");
			}
		}
	}), "dsh-gitlab: skills pull route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/skills/save",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405);
				res.end();
				return;
			}
			const body = await readJsonBody(req);
			const source = typeof body?.sourceId === "string" ? sourceById(body.sourceId) : void 0;
			const repo = typeof body?.repo === "string" && body.repo !== "" ? body.repo : void 0;
			const content = typeof body?.content === "string" ? body.content : void 0;
			if (source === void 0 || repo === void 0 || content === void 0) {
				res.writeHead(400);
				res.end("sourceId, repo, and content are required");
				return;
			}
			const dest = join(cloneRoot, source.id, repo);
			if (!existsSync(dest)) {
				res.writeHead(404);
				res.end("skill repository is not checked out; pull it first");
				return;
			}
			try {
				await writeFile(join(dest, "SKILL.md"), content);
				await refreshOriginToken(dest, sourceToken(source));
				await gitCommitPush(dest, typeof body?.message === "string" && body.message !== "" ? body.message : `update skill ${repo}`);
				invalidateAll();
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: true }));
			} catch (error) {
				res.writeHead(500);
				res.end(error instanceof Error ? error.message : "save failed");
			}
		}
	}), "dsh-gitlab: skills save route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/skills/remove",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405);
				res.end();
				return;
			}
			const body = await readJsonBody(req);
			const source = typeof body?.sourceId === "string" ? sourceById(body.sourceId) : void 0;
			const repo = typeof body?.repo === "string" && body.repo !== "" ? body.repo : void 0;
			if (source === void 0 || repo === void 0) {
				res.writeHead(400);
				res.end("sourceId and repo are required");
				return;
			}
			try {
				await rm(join(cloneRoot, source.id, repo), {
					recursive: true,
					force: true
				});
				invalidateAll();
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: true }));
			} catch (error) {
				res.writeHead(500);
				res.end(error instanceof Error ? error.message : "remove failed");
			}
		}
	}), "dsh-gitlab: skills remove route");
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/gitlab/skills/sources",
		handler: async (req, res) => {
			if (!isTrustedLocalRequest(req)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({
					sources: skillSources,
					revision: settingsFace?.get().revision
				}));
				return;
			}
			if (req.method === "POST") {
				if (settingsFace === void 0) {
					res.writeHead(503);
					res.end("settings service is not mounted");
					return;
				}
				const body = await readJsonBody(req);
				const sources = parseSkillSources(body?.sources);
				if (sources === void 0) {
					res.writeHead(400);
					res.end("sources must be an array of { id, group } objects");
					return;
				}
				const expectedRevision = typeof body?.expectedRevision === "number" ? body.expectedRevision : void 0;
				try {
					await settingsFace.updateSources(sources, expectedRevision);
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ ok: true }));
				} catch (error) {
					if (error instanceof SettingsConflictError) {
						res.writeHead(409);
						res.end("settings-conflict");
					} else {
						res.writeHead(400);
						res.end(error instanceof Error ? error.message : "sources rejected");
					}
				}
				return;
			}
			res.writeHead(405);
			res.end();
		}
	}), "dsh-gitlab: skills sources route");
}
//#endregion
export { Config, GitlabHostTokensSchema, GitlabSkillSourceSchema, apply, detectCurrentBranch, detectRemote, inject, internals, name };
