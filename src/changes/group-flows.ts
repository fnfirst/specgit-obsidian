import { type Attachment, withBytes } from "./attachment-memory";
import { carriesAttachments } from "./attachment-links";
import { noteName, pathKind } from "../mapping";
import { limitOf, REVIEW_UNCHECKED, REVIEW_UNCHECKED_TITLE } from "./flow-helpers";
import { asGitHubWrites, baseBeforeRename } from "./base-as-github";
import type { PauseCause } from "../shared/review-flow";
import { toLf } from "../disk/line-endings";
import { isTextOfBytes } from "./blob-sha";
import { BURST_FROM, leftOutWords, newUploadId, planBurst, planBurstParts, sendBurst } from "./burst";
import { attachmentAnswer, BURST_ATTACHMENT_MAX_RAW, nameAttachments, type NamedAttachment } from "./attachment-send";
import { isLostAnswerResult, pausedBy, type StepResult } from "../review/review-api";
import { isLimited } from "./flow-helpers";
import type { Sent } from "./flow-helpers";
import { type ChangeRow, type ChangesModel, type Doing } from "./model";
import { withModalConfirm } from "../status/op-wiring";
import type { Dialogs, FlowDeps } from "./flow-deps";
import type { SyncedAll } from "./member-sync";
import type { ReadBacks } from "./read-back";
import type { SentMemory } from "./sent-memory";
import { BRANCH_READ_CONCURRENCY, runConcurrent } from "../stay/draft-batch";
import {
  DELETE_CANT_JOIN,
  endingConfirm,
  GROUP_BUSY_WORDS,
  GROUP_FAILED_TITLE,
  groupFailedWords,
  groupPlan,
  type BurstFile,
  type GroupLeftOut,
  type GroupOverview,
  type GroupPlan,
  type InFlightChange,
  newGroupName,
  nonBlankGroupName,
  NOTHING_TO_GROUP,
  nothingToGroupWords,
  refusalFacts,
  releasedChange,
  sameAsGitHubWords,
  type UngroupAnswer,
  ungroupChange,
  unitKey,
  ungroupTitle,
  ungroupUnsentConfirm,
} from "../shared/review-flow";

type ReleasedFile = Extract<InFlightChange, { kind: "released" }>["files"][number];

const isReleasedFile = (one: unknown): one is ReleasedFile =>
  typeof one === "object" &&
  one !== null &&
  "path" in one && typeof one.path === "string" &&
  "branch" in one && typeof one.branch === "string" &&
  "prNumber" in one && typeof one.prNumber === "number" &&
  "prUrl" in one && typeof one.prUrl === "string" &&
  "isDraft" in one && typeof one.isDraft === "boolean";

const releasedFilesOf = (raw: unknown): ReleasedFile[] => (Array.isArray(raw) ? raw.filter(isReleasedFile) : []);

const fileNameOf = (path: string): string => path.split("/").pop() ?? path;

export type GroupChange = { ok: true; id?: string; grouped?: number; ungrouped?: UngroupAnswer; writes?: number } | { ok: false; limited?: true; retryAfterMs?: number; by?: PauseCause; writes?: number };

export interface GroupHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  readonly backs: ReadBacks;
  readonly meter: { writes: number };
  busy<T>(work: () => Promise<T>, doing: Doing, opts?: { groupId?: string }): Promise<T>;
  alert(options: Parameters<Dialogs["alert"]>[0]): Promise<void>;
  syncAll(rows: readonly ChangeRow[], group: string): Promise<Sent | SyncedAll>;
  readonly memory: SentMemory;
  takeBranchText(row: ChangeRow): Promise<void>;
}

const groupPathsOf = (group: ChangeRow): string[] => [...new Set([...group.group!.files.map((file) => file.path), ...group.group!.overview.paths])];

export const groupableRows = (rows: readonly ChangeRow[]): ChangeRow[] => rows.filter((row) => row.change.kind !== "renamed" && row.change.kind !== "deleted");

export class GroupFlows {
  constructor(private readonly host: GroupHost) {}

  groupPlan(selected: readonly ChangeRow[]): GroupPlan {
    const deleted = new Set(selected.filter((row) => row.change.kind === "deleted" && !row.group).map((row) => row.unit.path));
    return groupPlan(selected.map((row) => row.unit), { entitled: !this.host.model.state().groupsLocked, cannotJoin: (entry) => (deleted.has(entry.path) ? DELETE_CANT_JOIN : null), noun: "note" });
  }

  private async groupFailed(message: string, code?: string | null, body?: Record<string, unknown> | null): Promise<{ ok: false }> {
    await this.host.alert({ title: GROUP_FAILED_TITLE, description: groupFailedWords(message || "Something went wrong.", code, refusalFacts(body)) });
    return { ok: false };
  }

  private refused(answer: { message: string; code: string | null; body?: Record<string, unknown> | null }): Promise<{ ok: false }> {
    return this.groupFailed(answer.message, answer.code, answer.body);
  }

  private async limitedRefusal(answer: Extract<StepResult, { ok: false }>): Promise<GroupChange> {
    const failed = await this.refused(answer);
    if (!isLimited(answer)) return failed;
    return { ...failed, limited: true, ...limitOf({ retryAfterMs: answer.retryAfterMs, ...pausedBy(answer.body) }) };
  }

  private leftOutWords(rows: readonly ChangeRow[], same: ReadonlySet<string>, answer: Record<string, unknown>): string | null {
    const server = new Set((Array.isArray(answer.left) ? (answer.left as GroupLeftOut[]) : []).map((one) => one.path));
    return sameAsGitHubWords(rows.filter((row) => same.has(row.change.path) || server.has(row.doc.path)).map((row) => fileNameOf(row.change.path)));
  }

  private async sendAll(rows: readonly ChangeRow[], group: string): Promise<ReadonlySet<string> | false | { limited: true; retryAfterMs?: number; by?: PauseCause }> {
    const sent = await this.host.syncAll(rows, group);
    if ("held" in sent) return false;
    if (!sent.ok) {
      await this.groupFailed(sent.message);
      return "limited" in sent && sent.limited === true ? { limited: true, ...limitOf(sent) } : false;
    }
    return new Set("same" in sent ? sent.same : []);
  }

  private async remaining(rows: readonly ChangeRow[], same: ReadonlySet<string>, needs: 1 | 2): Promise<ChangeRow[] | null> {
    const keep = rows.filter((row) => !same.has(row.change.path));
    if (keep.length >= needs) return keep;
    await this.groupFailed(nothingToGroupWords(rows.filter((row) => same.has(row.change.path)).map((row) => fileNameOf(row.change.path)), needs), NOTHING_TO_GROUP);
    return null;
  }

  async createGroup(asked: readonly ChangeRow[]): Promise<GroupChange> {
    return this.host.busy(async () => {
      const before = this.host.meter.writes;
      const made = await this.makeGroup(asked);
      const writes = this.host.meter.writes - before;
      return writes > 0 ? { ...made, writes } : made;
    }, { words: GROUP_BUSY_WORDS.create, paths: asked.map((row) => row.change.path) });
  }

  private async unchecked(read: readonly ChangeRow[]): Promise<boolean> {
    const rows = read.filter((row) => row.unchecked === true);
    if (rows.length === 0) return false;
    await this.host.alert({ title: REVIEW_UNCHECKED_TITLE, description: REVIEW_UNCHECKED(rows.map((row) => noteName(row.change.path))) });
    return true;
  }

  private async makeGroup(asked: readonly ChangeRow[]): Promise<GroupChange> {
    if (!this.host.model.state().groupsLocked) {
      const rows = asked.map((row) => this.host.model.row(row.change.path) ?? row);
      if (asked.length > BURST_FROM) return this.burstGroup(rows);
      const { send } = planBurst(rows);
      if (send.length >= 2) {
        const together = new Set(send.map((pick) => pick.row.change.path));
        return this.burstGroup(send.map((pick) => pick.row), groupableRows(rows.filter((row) => !together.has(row.change.path))));
      }
    }
    return this.usualGroup(asked);
  }

  private groupPrUrl(repo: string, body: Record<string, unknown> | null, prNumber: number): string {
    return body && typeof body.prUrl === "string" && body.prUrl !== "" ? body.prUrl : `https://github.com/${repo}/pull/${prNumber}`;
  }

  private emitGrouped(repo: string, id: string, name: string, prNumber: number, prUrl: string, paths: readonly string[], nameFromServer = false): void {
    if (paths.length === 0 || prNumber <= 0) return;
    this.host.model.change({
      kind: "grouped",
      id,
      name,
      ...(nameFromServer ? { nameFromServer: true as const } : {}),
      prNumber,
      prUrl: prUrl || this.groupPrUrl(repo, null, prNumber),
      paths,
      viewer: this.host.deps.viewerLogin() || null,
      at: new Date().toISOString(),
    });
  }

  private async usualGroup(asked: readonly ChangeRow[]): Promise<GroupChange> {
    const read = await this.host.model.read(asked);
    if (await this.unchecked(read)) return { ok: false };
    const same = await this.sendAll(read, "the new group");
    if (same === false) return { ok: false };
    if ("limited" in same) return { ok: false, limited: true, ...limitOf(same) };
    const files = await this.remaining(read, same, 2);
    if (files === null) return { ok: false };
    const repo = files[0]!.doc.repo;
    const paths = files.map((row) => row.doc.path);
    const name = newGroupName(this.host.model.state().units);
    const made = await this.host.deps.review.group(repo, "create", { paths, name });
    if (made.ok) {
      const id = typeof made.body.id === "string" ? made.body.id : undefined;
      const prNumber = typeof made.body.prNumber === "number" ? made.body.prNumber : undefined;
      if (id && prNumber !== undefined) {
        const left = new Set((Array.isArray(made.body.left) ? (made.body.left as GroupLeftOut[]) : []).map((one) => one.path));
        const serverName = nonBlankGroupName(made.body.name);
        this.emitGrouped(repo, id, serverName ?? name, prNumber, this.groupPrUrl(repo, made.body, prNumber), paths.filter((path) => !left.has(path)), serverName !== null);
      }
      const words = this.leftOutWords(read, same, made.body);
      if (words) this.host.deps.dialogs.toast("Some files weren't grouped", words);
      return { ok: true, id };
    }
    const landed = await this.host.backs.group(made, repo, paths);
    if (landed !== null) return { ok: true, id: landed };
    return this.limitedRefusal(made);
  }

  private readonly uploads = new Map<string, string>();
  private readonly stopGen = new Map<string, number>();

  private async burstGroup(files: readonly ChangeRow[], usual: readonly ChangeRow[] = [], attachments: "ask" | "none" = "ask"): Promise<GroupChange> {
    const { send: planned, left } = planBurst(files);
    const words = leftOutWords(left);
    if (planned.length < 2) {
      await this.groupFailed(`A group needs at least two files, and fewer than two of these can be grouped. ${words ?? ""}`.trim());
      return { ok: false };
    }
    const plannedTexts = await Promise.all(planned.map((pick) => this.host.deps.readText(pick.row.change.path)));
    const collected = new Map<string, Attachment[]>();
    const send: typeof planned = [];
    const texts: Array<string | null> = [];
    const extraUsual: ChangeRow[] = [];
    for (const [i, pick] of planned.entries()) {
      const text = plannedTexts[i] ?? null;
      if (attachments !== "none" && text !== null && carriesAttachments(pick.row.change.path)) {
        const list = await this.host.deps.attachments(pick.row.change.path);
        if (list.some((one) => !("skipped" in one) && one.size !== undefined && one.size > BURST_ATTACHMENT_MAX_RAW)) {
          extraUsual.push(pick.row);
          continue;
        }
        collected.set(pick.row.doc.path, list);
      }
      send.push(pick);
      texts.push(text);
    }
    const allUsual = extraUsual.length > 0 ? [...usual, ...extraUsual] : usual;
    if (extraUsual.length > 0 && send.length < 2) {
      return this.usualGroup([...files, ...usual]);
    }
    const rewritten = new Map<string, string>();
    const compare = send.map((pick, i) => async (): Promise<void> => {
      const text = texts[i] ?? null;
      if (text === null || pathKind(pick.row.change.path) !== "base") return;
      const main = pick.base === null ? null : await this.host.deps.gitFile(pick.row.doc);
      const onGitHub = main === null ? await baseBeforeRename(pick.row, this.host.deps) : main.kind === "file" && main.sha === pick.base ? main.text : undefined;
      const kept = toLf(asGitHubWrites(pick.row.change.path, toLf(text), onGitHub));
      if (kept !== toLf(text)) rewritten.set(pick.row.change.path, kept);
    });
    await runConcurrent(compare, BRANCH_READ_CONCURRENCY);
    const sentAs = (path: string, text: string): string => rewritten.get(path) ?? toLf(text);
    const burst = send.flatMap((pick, i) => (texts[i] === null ? [] : [{ path: pick.row.doc.path, content: sentAs(pick.row.change.path, texts[i]!), base: pick.base }]));
    if (burst.length < 2) {
      await this.groupFailed("specgit couldn't read those files in your vault just now. Try again in a moment.");
      return { ok: false };
    }
    const repo = send[0]!.row.doc.repo;
    const key = burst.map((file) => file.path).sort().join("\n");
    const uploadId = this.uploads.get(key) ?? newUploadId();
    this.uploads.set(key, uploadId);
    const name = newGroupName(this.host.model.state().units);
    const attachmentsOf = new Map<string, NamedAttachment[]>();
    for (const pick of send) {
      const list = collected.get(pick.row.doc.path);
      if (!list) continue;
      const have = await withBytes(list);
      this.host.deps.attachmentTold?.(pick.row.change.path, have.told);
      const found = await nameAttachments(have.attachments, this.host.model.hashAlgorithm?.() ?? "sha1");
      if (found.length > 0) attachmentsOf.set(pick.row.doc.path, found);
    }
    const pause = (ms: number): Promise<void> => this.host.deps.pause?.(ms) ?? new Promise((resume) => window.setTimeout(resume, ms));
    const upload = (part: { uploadId: string; last: boolean; files: readonly BurstFile[]; attachments?: readonly NamedAttachment[]; named?: readonly NamedAttachment[] }) =>
      this.host.deps.review.group(repo, "burst", { name, upload: { uploadId: part.uploadId, last: part.last, files: part.files, ...(part.attachments || part.named ? { attachments: [...(part.attachments ?? []).map((attachment) => ({ filePath: attachment.repoPath, sha: attachment.sha, size: attachment.size, ...(attachment.base64 === undefined ? {} : { base64: attachment.base64 }) })), ...(part.named ?? []).map((attachment) => ({ filePath: attachment.repoPath, sha: attachment.sha, size: attachment.size }))] } : {}) } });
    let needed: ReadonlySet<string> | null = null;
    if (attachmentsOf.size > 0) {
      const unique = [...new Map([...attachmentsOf.values()].flat().map((attachment) => [`${attachment.repoPath}\n${attachment.sha}`, attachment])).values()];
      let said: Record<string, unknown> | null = null;
      const asked = await sendBurst(upload, [{ files: [], named: unique }], uploadId, pause, { last: false, onAnswer: (body) => void (said = body) });
      const echo = said === null ? null : attachmentAnswer(said);
      if (!asked.ok && isLostAnswerResult(asked.result)) return this.refused(asked.result);
      if (!asked.ok || echo === null) {
        if (!asked.ok && asked.result.status !== 400) return this.limitedRefusal(asked.result);
        const withAttachments = send.filter((pick) => attachmentsOf.has(pick.row.doc.path)).map((pick) => pick.row);
        const without = send.filter((pick) => !attachmentsOf.has(pick.row.doc.path)).map((pick) => pick.row);
        this.uploads.delete(key);
        if (without.length >= 2) return this.burstGroup(without, [...allUsual, ...withAttachments], "none");
        return this.usualGroup([...files, ...usual]);
      }
      needed = echo.needed;
    }
    const wanted = new Map<string, NamedAttachment[]>();
    for (const [path, found] of attachmentsOf) {
      const lacking = found.filter((attachment) => needed === null || needed.has(attachment.repoPath));
      if (lacking.length > 0) wanted.set(path, lacking);
    }
    const parts = planBurstParts(burst, wanted);
    const lastAnswer: { body: Record<string, unknown> | null } = { body: null };
    const done = await sendBurst(upload, parts, uploadId, pause, { onAnswer: (body) => void (lastAnswer.body = body) });
    if (!done.ok) return this.limitedRefusal(done.result);
    this.uploads.delete(key);
    const leftOnServer = new Set(done.left.map((one) => one.path));
    const held = new Map(send.flatMap((pick, i) => (rewritten.has(pick.row.change.path) ? [[pick.row.change.path, { held: texts[i]!, same: true as const }] as const] : [])));
    await this.host.memory.rememberMany(send.flatMap((pick, i) => (texts[i] !== null && !leftOnServer.has(pick.row.doc.path) ? [[pick.row.change.path, sentAs(pick.row.change.path, texts[i]!)] as const] : [])), undefined, held);
    const level = send.flatMap((pick, i) => {
      const said = done.left.find((one) => one.why === "same" && one.path === pick.row.doc.path);
      return said ? [{ pick, text: texts[i] ?? null, comparedWith: said.sha }] : [];
    });
    for (const { pick, text, comparedWith } of level) if (text !== null && comparedWith !== undefined && comparedWith === pick.row.change.repoSha && isTextOfBytes(text, pick.row.change.sha)) this.host.model.learnSame(pick.row.change.path, pick.row.change.sha, comparedWith, "server");
    const burstPr = lastAnswer.body && typeof lastAnswer.body.prNumber === "number" ? lastAnswer.body.prNumber : undefined;
    if (done.id && burstPr !== undefined) {
      this.emitGrouped(
        repo,
        done.id,
        name,
        burstPr,
        this.groupPrUrl(repo, lastAnswer.body, burstPr),
        burst.map((file) => file.path).filter((path) => !leftOnServer.has(path)),
      );
    }
    const groupedCount = Math.max(0, burst.length - done.left.length);
    const leftOut = [sameAsGitHubWords(level.map(({ pick }) => fileNameOf(pick.row.change.path))), leftOutWords([...left, ...done.left.filter((one) => one.why !== "same")])].filter((words) => words !== null).join(" ");
    if (leftOut) this.host.deps.dialogs.toast(`Grouped ${groupedCount} ${groupedCount === 1 ? "file" : "files"}`, leftOut);
    if (allUsual.length > 0 && done.id) {
      const added = await this.addRows(repo, done.id, name, allUsual, true);
      if (!added.ok) return added;
    }
    return { ok: true, grouped: groupedCount + allUsual.length, ...(done.id ? { id: done.id } : {}) };
  }

  async addToGroup(group: ChangeRow, asked: readonly ChangeRow[]): Promise<GroupChange> {
    const groupId = `g:${group.group!.id}`;
    const paths = [...new Set([...groupPathsOf(group), ...asked.map((row) => row.change.path)])];
    return this.host.busy(async () => this.addRows(group.doc.repo, group.group!.id, group.unit.name, asked, false, group.group!.overview), { words: GROUP_BUSY_WORDS.add, paths }, { groupId });
  }

  private async addRows(repo: string, id: string, name: string, asked: readonly ChangeRow[], quiet = false, fallbackOverview?: GroupOverview): Promise<GroupChange> {
    const read = await this.host.model.read(asked);
    if (await this.unchecked(read)) return { ok: false };
    const same = await this.sendAll(read, name);
    if (same === false) return { ok: false };
    if ("limited" in same) return { ok: false, limited: true, ...limitOf(same) };
    if (quiet && read.every((row) => same.has(row.change.path))) return { ok: true };
    const files = await this.remaining(read, same, 1);
    if (files === null) return { ok: false };
    const paths = files.map((row) => row.doc.path);
    const added = await this.host.deps.review.group(repo, "add", { id, paths });
    if (added.ok) {
      const overview = this.host.model.group(id)?.group?.overview ?? fallbackOverview;
      const prNumber = overview?.prNumber ?? (typeof added.body.prNumber === "number" ? added.body.prNumber : undefined);
      if (prNumber !== undefined) {
        const left = new Set((Array.isArray(added.body.left) ? (added.body.left as GroupLeftOut[]) : []).map((one) => one.path));
        const serverName = nonBlankGroupName(added.body.name);
        this.emitGrouped(
          repo,
          id,
          serverName ?? overview?.name ?? name,
          prNumber,
          overview?.prUrl || this.groupPrUrl(repo, added.body, prNumber),
          paths.filter((path) => !left.has(path)),
          serverName !== null,
        );
      }
      const words = this.leftOutWords(read, same, added.body);
      if (words) this.host.deps.dialogs.toast("Some files weren't grouped", words);
      return { ok: true };
    }
    if ((await this.host.backs.group(added, repo, paths, id)) !== null) return { ok: true };
    return this.limitedRefusal(added);
  }

  async takeOut(group: ChangeRow, path: string): Promise<GroupChange> {
    const doc = this.host.deps.documentFor(path);
    if (!doc) return { ok: false };
    const wasChecked = this.host.model.isSelected(unitKey(group.unit));
    const missing = !this.host.deps.vault.exists(path);
    return this.host.busy(async () => {
      const out = await this.host.deps.review.group(group.doc.repo, "remove", {
        id: group.group!.id,
        paths: [doc.path],
        ...(missing ? { discard: true } : {}),
      });
      if (!out.ok) return this.groupFailed(out.message, out.code, out.body);
      if (missing) {
        this.host.model.clearLocallyDeleted(path);
        this.host.model.learnSent(path, null);
        this.host.model.selectMany([path], false);
      } else {
        this.host.model.leftGroup([path], wasChecked);
      }
      const id = group.group!.id;
      const viewer = this.host.deps.viewerLogin() || null;
      const at = new Date().toISOString();
      const restored = releasedFilesOf(out.body.files);
      const ended = out.body.ended === true;
      if (ended || restored.length > 0) {
        this.host.model.change(releasedChange(id, ended, restored, viewer, at));
      } else {
        this.host.model.change(releasedChange(id, false, [{ path: doc.path, branch: "", prNumber: 0, prUrl: "", isDraft: true }], viewer, at));
        this.host.model.change({ kind: "gone", prNumbers: [], paths: [doc.path], groupIds: [], branches: [""] });
      }
      return { ok: true };
    }, { words: GROUP_BUSY_WORDS.remove, paths: [...new Set([path, ...groupPathsOf(group)])] }, { groupId: `g:${group.group!.id}` });
  }

  private async vaultSent(group: ChangeRow): Promise<{ path: string; sha: string }[]> {
    const said = await Promise.all(
      group.group!.files.map(async (file) => {
        const doc = this.host.deps.documentFor(file.path);
        const sha = this.host.model.sentSha(file.path);
        return doc && sha !== null && (await this.host.deps.readText(file.path)) !== null ? { path: doc.path, sha } : null;
      }),
    );
    return said.flatMap((one) => (one ? [one] : []));
  }

  async ungroup(group: ChangeRow): Promise<GroupChange> {
    const { id, overview, files } = group.group!;
    const repo = group.doc.repo;
    const unsent = await this.vaultSent(group);
    const dry = unsent.length > 0 ? await this.host.deps.review.group(repo, "ungroup", { id, unsent, dryRun: true }) : null;
    const preview = dry?.ok && typeof dry.body.unsent === "number" && typeof dry.body.own === "number" ? { unsent: dry.body.unsent, own: dry.body.own } : null;
    const entities = [`g:${id}`, ...groupPathsOf(group)];
    if (preview !== null && preview.unsent > 0) {
      const ok = await withModalConfirm(
        this.host.model.operations,
        { kind: "group-ungroup", scope: "group", entities },
        () => this.host.deps.dialogs.confirm({ title: ungroupTitle(overview.name), description: ungroupUnsentConfirm(preview), confirmLabel: "Ungroup" }),
        false,
      );
      if (!ok) return { ok: false };
    } else {
      const long = endingConfirm(files.length);
      if (long !== null) {
        const ok = await withModalConfirm(
          this.host.model.operations,
          { kind: "group-ungroup", scope: "group", entities },
          () => this.host.deps.dialogs.confirm({ title: `Take apart ${overview.name}?`, description: long, confirmLabel: "Take apart" }),
          false,
        );
        if (!ok) return { ok: false };
      }
    }
    const wasChecked = this.host.model.isSelected(unitKey(group.unit));
    return this.host.busy(async () => {
      const stopBefore = this.stopGen.get(id) ?? 0;
      const ended = await this.host.deps.review.group(repo, "ungroup", { id, ...(preview !== null && preview.unsent > 0 ? { unsent } : {}) });
      if (!ended.ok) return this.groupFailed(ended.message, ended.code, ended.body);
      const body = ended.body as UngroupAnswer;
      this.host.model.leftGroup(files.map((file) => file.path), wasChecked);
      const stoppedDuring = (this.stopGen.get(id) ?? 0) !== stopBefore;
      const { ending: bodyEnding, ...bodyWithoutEnding } = body;
      const endedFlag = body.ended === undefined && !bodyEnding ? { ended: true } : {};
      const released = ungroupChange(
        { ...(stoppedDuring ? bodyWithoutEnding : body), id, ...endedFlag },
        this.host.deps.viewerLogin() || null,
        new Date().toISOString(),
      );
      if (released) this.host.model.change(released);
      this.forgetReviewsOfUnsent(files, body);
      return { ok: true, ungrouped: body };
    }, { words: GROUP_BUSY_WORDS.ungroup, paths: groupPathsOf(group) }, { groupId: `g:${id}` });
  }

  private forgetReviewsOfUnsent(files: readonly { path: string }[], answer: UngroupAnswer): void {
    const back = new Set(answer.unsent ?? []);
    if (back.size === 0) return;
    for (const file of files) {
      const doc = this.host.deps.documentFor(file.path);
      if (doc && back.has(doc.path)) this.host.model.learn(file.path, { reviewBranch: null, pr: null });
    }
  }

  async stopEnding(group: ChangeRow): Promise<GroupChange> {
    const id = group.group!.id;
    const entities = [`g:${id}`, ...groupPathsOf(group)];
    const run = await this.host.model.operations.run(
      { kind: "group-stop", scope: "group", entities, label: GROUP_BUSY_WORDS.stop, source: "user", phase: "executing" },
      async () => {
        const stopped = await this.host.deps.review.group(group.doc.repo, "stop", { id });
        if (stopped.ok) {
          this.stopGen.set(id, (this.stopGen.get(id) ?? 0) + 1);
          this.host.model.change({ kind: "endingStopped", id });
        }
        void this.host.model.refresh({ fresh: true });
        return stopped.ok ? { ok: true as const } : this.groupFailed(stopped.message, stopped.code, stopped.body);
      },
    );
    return run.started ? run.value : { ok: false };
  }

  async renameGroup(group: ChangeRow, name: string): Promise<GroupChange> {
    return this.host.busy(async () => {
      const renamed = await this.host.deps.review.group(group.doc.repo, "rename", { id: group.group!.id, name });
      if (!renamed.ok) return this.groupFailed(renamed.message, renamed.code, renamed.body);
      this.host.model.change({ kind: "renamed", id: group.group!.id, name });
      return { ok: true };
    }, { words: GROUP_BUSY_WORDS.rename, paths: groupPathsOf(group) }, { groupId: `g:${group.group!.id}` });
  }

  async resolveGroup(group: ChangeRow, pick: "mine" | "theirs"): Promise<GroupChange> {
    const { id, overview, members } = group.group!;
    return this.host.busy(async () => {
      const settled = await this.host.deps.review.group(group.doc.repo, "resolve", { id, resolve: pick });
      if (!settled.ok) return this.refused(settled);
      if (pick === "theirs") for (const row of members.filter((member) => overview.holdPaths.includes(member.change.path))) await this.host.takeBranchText(row);
      return { ok: true };
    }, { words: GROUP_BUSY_WORDS.resolve, paths: groupPathsOf(group) }, { groupId: `g:${id}` });
  }
}
