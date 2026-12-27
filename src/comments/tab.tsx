import { isDomNode } from "../brand/dom";
import { EmptyState, Icon } from "../brand/parts";
import { useEffect, useRef, useState } from "preact/hooks";
import { safeExternalUrl } from "../links";
import { useWatch } from "../panel/use-watch";
import { Face } from "../people/face";
import { keepAboveKeyboard } from "../phone/above-keyboard";
import { OFFLINE_WHY } from "../review/words";
import { plainQuote } from "../shared/anchoring/anchor";
import { ACCESS_LOST_WORDS, STATUS_GITHUB_LOST, STATUS_PILL_WORDS } from "../shared/review-flow";
import {
  agentPrefixShown,
  anchorWords,
  type AnchoredThreadView,
  canPost,
  canReply,
  canSendReply,
  carriedChip,
  COMMENT_WORDS,
  commenterName,
  emptyListView,
  extractSuggestionFromComments,
  failureWords,
  groupThreads,
  historyPending,
  leavesTheList,
  offersApply,
  offersResolveAll,
  offersVersion,
  openListedCount,
  SUGGEST_WORDS,
  ResolvePause,
  resolvedBadge,
  revisionDivider,
  type RevisionView,
  subjectChip,
  type ThreadFilter,
  timeAgo,
  threadVersions,
  SOMEONE,
} from "../shared/review-flow";
import type { AgentSuggestion } from "../protocol";
import type { CommentsHub, NoteComments } from "./hub";
import type { ToolbarOffer } from "./toolbar";
import type { FileKind } from "../mapping";
import { COMMENT_BUTTON, commentEmptyWords, NO_NOTE_OPEN, NOT_A_NOTE, PLUGIN_COMMENT_WORDS, TOOLBAR_OFFER } from "./words";

const NEVER_LOST = { is: () => false, subscribe: () => () => undefined };

export interface CommentsTabEnv {
  hub: CommentsHub;
  renderBody(element: HTMLElement, markdown: string): () => void;
  canApply(path: string): boolean;
  mobile: boolean;
  phone: boolean;
  toolbar: ToolbarOffer | null;
  told(message: string): void;
  canComment(path: string): boolean;
  startComment(path: string, suggest?: boolean): Promise<void>;
  onSelection(listener: () => void): () => void;
  onEditorSelection: (listener: () => void) => () => void;
  openInSpecgit(path: string): void;
  openUrl(url: string): void;
  server?: string;
  error(title: string, description: string): void;
  offline: { is: () => boolean; subscribe: (listener: () => void) => () => void };
  accessLost: { is: () => boolean; subscribe: (listener: () => void) => () => void };
  githubLost?: { is: () => boolean; subscribe: (listener: () => void) => () => void };
  now(): number;
}

const FOCUS_RETRIES_MS = [50, 150, 400] as const;

const FILTERS: readonly ThreadFilter[] = ["open", "resolved", "all"];

export function CommentsTab({ env, path, file }: { env: CommentsTabEnv; path: string | null; file?: FileKind }) {
  const elsewhere = file && NOT_A_NOTE[file];
  if (elsewhere) return <EmptyState icon="message-square">{elsewhere}</EmptyState>;
  if (path === null) return <EmptyState icon="message-square">{NO_NOTE_OPEN}</EmptyState>;
  const note = env.hub.forNote(path);
  return note ? <NoteThreads key={path} env={env} note={note} /> : null;
}

function NoteThreads({ env, note }: { env: CommentsTabEnv; note: NoteComments }) {
  const state = useWatch(note.store.subscribe, note.store.getState);
  const ui = useWatch(note.subscribe, note.getUi);
  const suggestions = useWatch(note.subscribe, note.suggestions);
  const listRef = useRef<HTMLDivElement>(null);
  const { visible, filter, loading, error, revisions, historyLoaded } = state;
  const groups = groupThreads(visible, revisions);
  const openCount = openListedCount(visible);
  const offline = useWatch(env.offline.subscribe, env.offline.is);
  const lost = useWatch(env.accessLost.subscribe, env.accessLost.is);
  const githubLost = env.githubLost ?? NEVER_LOST;
  const why = useWatch(githubLost.subscribe, githubLost.is) ? STATUS_GITHUB_LOST : lost ? ACCESS_LOST_WORDS : OFFLINE_WHY;
  const opened = env.phone ? visible.find((thread) => thread.id === ui.openId) : undefined;

  useEffect(() => () => note.deselect(), [note]);

  useEffect(() => {
    if (env.phone && ui.openId !== null && !loading && !opened) note.close(ui.openId);
  }, [env.phone, ui.openId, loading, opened, note]);

  useEffect(() => {
    if (ui.selectedId === null) return;
    const card = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-thread-id]") ?? [])].find((element) => element.dataset.threadId === ui.selectedId);
    if (card && !card.contains(card.doc.activeElement)) card.scrollIntoView({ block: "nearest" });
  }, [ui.selectedId, visible]);

  useEffect(() => {
    if (ui.posting) listRef.current?.querySelector<HTMLElement>(".specgit-thread.is-pending")?.scrollIntoView({ block: "nearest" });
  }, [ui.posting, visible]);

  if (opened) {
    return (
      <div class="specgit-comments specgit-thread-screen">
        <div class="specgit-thread-screen-bar">
          <button type="button" class="specgit-back" aria-label={PLUGIN_COMMENT_WORDS.backLabel} onClick={() => note.close()}>
            <Icon name="chevron-left" />
            {PLUGIN_COMMENT_WORDS.back}
          </button>
        </div>
        {offline && <p class="specgit-hint" role="status" data-testid="comments-off">{why}</p>}
        <div class="specgit-thread-list" ref={listRef}>
          <Card key={opened.id} env={env} note={note} thread={opened} filter={filter} selected={ui.selectedId === opened.id} applying={ui.applyingId === opened.id} waiting={ui.waitingIds.includes(opened.id)} offline={offline} revisions={revisions} compact={false} screen />
        </div>
      </div>
    );
  }

  return (
    <div class="specgit-comments">
      <div class="specgit-comments-bar">
        <div class="specgit-filters" role="group" aria-label={COMMENT_WORDS.title}>
          {FILTERS.map((name) => (
            <button key={name} type="button" class={`specgit-filter${filter === name ? " is-selected" : ""}`} onClick={() => note.store.setFilter(name)}>
              {name}
            </button>
          ))}
        </div>
        <CommentButton env={env} path={note.path} offline={offline} why={why} />
      </div>
      {offline && <p class="specgit-hint" role="status" data-testid="comments-off">{why}</p>}

      {!env.phone && env.toolbar && <ToolbarOfferLine env={env} offer={env.toolbar} />}

      <div
        class="specgit-thread-list"
        ref={listRef}
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (!target.closest("[data-thread-id]") && !target.closest("[data-comment-composer]")) note.deselect();
        }}
      >
        {env.phone && env.toolbar && <ToolbarOfferLine env={env} offer={env.toolbar} />}
        {filter !== "resolved" && suggestions.length > 0 && <AgentSuggestionsSection env={env} note={note} suggestions={suggestions} />}
        {ui.draft && (
          <Composer
            note={note}
            quote={ui.draft.quote}
            suggest={ui.draft.suggest === true}
            refused={ui.why}
            body={ui.draftBody}
            offline={offline}
            focusRequests={ui.focusRequests}
            onEditorSelection={env.onEditorSelection}
          />
        )}
        {loading && <p class="specgit-comments-note">{COMMENT_WORDS.loading}</p>}
        {error && <p class="specgit-comments-note is-error">{error}</p>}
        {!loading && !error && visible.length === 0 && (filter === "resolved" || suggestions.length === 0) && !ui.draft && <EmptyList env={env} note={note} filter={filter} threadsExist={state.current.length > 0} />}
        {groups.map((group) => (
          <section key={group.key} data-group={group.key}>
            {group.label && <h3 class="specgit-group-heading">{group.label}</h3>}
            {group.threads.map((thread) => (
              <Card key={thread.id} env={env} note={note} thread={thread} filter={filter} selected={ui.selectedId === thread.id} applying={ui.applyingId === thread.id} waiting={ui.waitingIds.includes(thread.id)} offline={offline} revisions={revisions} compact={env.phone} screen={false} />
            ))}
          </section>
        ))}
        {historyPending(filter, historyLoaded, revisions) && <p class="specgit-comments-note">{COMMENT_WORDS.historyLoading}</p>}
      </div>

      {!env.phone && offersResolveAll({ canWrite: true, available: true, openCount }) && (
        <div class="specgit-bulk">
          <span>{COMMENT_WORDS.openLine(openCount)}</span>
          <button type="button" class="specgit-button" onClick={() => env.openInSpecgit(note.path)}>
            {PLUGIN_COMMENT_WORDS.resolveAllInSpecgit}
          </button>
        </div>
      )}
    </div>
  );
}

function AgentSuggestionsSection({ env, note, suggestions }: { env: CommentsTabEnv; note: NoteComments; suggestions: readonly AgentSuggestion[] }) {
  return (
    <section class="specgit-agent-suggestions" data-testid="agent-suggestions">
      <h3 class="specgit-group-heading">{PLUGIN_COMMENT_WORDS.agentSuggestions}</h3>
      {suggestions.map((item) => (
        <div key={item.id} class="specgit-thread specgit-agent-card" data-suggestion-id={item.id} onClick={() => note.revealSuggestion(item.id)}>
          <div class="specgit-comment-head">
            <span class="specgit-comment-author">{item.agentName}</span>
            <span class="specgit-chip">{PLUGIN_COMMENT_WORDS.agentTag}</span>
            {note.suggestionOutOfDate(item.id) && <span class="specgit-chip is-warning">{STATUS_PILL_WORDS["out-of-date"]}</span>}
            {item.onBehalfOf && <span class="specgit-comment-when">{PLUGIN_COMMENT_WORDS.onBehalfOf(item.onBehalfOf)}</span>}
          </div>
          {item.summary && <p class="specgit-agent-summary">{item.summary}</p>}
          {(item.before !== "" || item.after !== "") && (
            <div class="specgit-agent-diff">
              {item.before !== "" && <del class="specgit-agent-before">{item.before}</del>}
              {item.after !== "" && <ins class="specgit-agent-after">{item.after}</ins>}
            </div>
          )}
          <div class="specgit-thread-actions" onClick={(event) => event.stopPropagation()}>
            <button type="button" class="specgit-button" onClick={() => env.openInSpecgit(note.path)}>
              {PLUGIN_COMMENT_WORDS.reviewInSpecgit}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

function EmptyList({ env, note, filter, threadsExist }: { env: CommentsTabEnv; note: NoteComments; filter: ThreadFilter; threadsExist: boolean }) {
  const view = emptyListView(filter, true, threadsExist, "note");
  const showAll = (
    <button type="button" class="specgit-button" onClick={() => note.store.setFilter("all")}>
      {COMMENT_WORDS.showAll}
    </button>
  );
  return (
    <EmptyState icon="message-square" hint={view.howTo ? commentEmptyWords(env.mobile) : undefined} action={view.offersAll ? showAll : undefined}>
      {view.words}
    </EmptyState>
  );
}

function CommentButton({ env, path, offline, why }: { env: CommentsTabEnv; path: string; offline: boolean; why: string }) {
  const [can, setCan] = useState(() => env.canComment(path));
  useEffect(() => {
    const check = (): void => setCan(env.canComment(path));
    check();
    return env.onSelection(check);
  }, [env, path]);
  const title = offline ? why : can ? undefined : COMMENT_BUTTON.select;
  return (
    <div class="specgit-comments-start">
      <button type="button" class="specgit-button" data-testid="suggest-button" disabled={!can || offline} title={title} onClick={() => void env.startComment(path, true)}>
        {SUGGEST_WORDS.suggest}
      </button>
      <button type="button" class="specgit-button is-primary" data-testid="comment-button" disabled={!can || offline} title={title} onClick={() => void env.startComment(path)}>
        {COMMENT_BUTTON.label}
      </button>
    </div>
  );
}

function ToolbarOfferLine({ env, offer }: { env: CommentsTabEnv; offer: ToolbarOffer }) {
  const [shown, setShown] = useState(() => offer.shown());
  if (!shown) return null;
  const add = (): void => {
    env.told(offer.add() ? TOOLBAR_OFFER.added : TOOLBAR_OFFER.notAdded);
    setShown(false);
  };
  return (
    <div class="specgit-toolbar-offer" data-testid="toolbar-offer">
      <button type="button" class="mod-cta specgit-toolbar-offer-add" onClick={add}>
        {TOOLBAR_OFFER.offer}
      </button>
      <button
        type="button"
        class="specgit-button is-link"
        onClick={() => {
          offer.dismiss();
          setShown(false);
        }}
      >
        {TOOLBAR_OFFER.dismiss}
      </button>
    </div>
  );
}

function Composer({
  note,
  quote,
  suggest,
  refused,
  body,
  offline,
  focusRequests,
  onEditorSelection,
}: {
  note: NoteComments;
  quote: string;
  suggest: boolean;
  refused: string | null;
  body: string;
  offline: boolean;
  focusRequests: number;
  onEditorSelection: CommentsTabEnv["onEditorSelection"];
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const releaseKeyboard = useRef<(() => void) | null>(null);
  useEffect(() => () => releaseKeyboard.current?.(), []);
  useEffect(() => {
    if (!note.claimFocus(focusRequests)) return;
    const doc = field.current?.doc ?? activeDocument;
    const take = (): void => {
      const now = doc.activeElement;
      if (!now || now === doc.body || now.closest(".cm-editor") || now === field.current) field.current?.focus();
    };
    take();
    const later = FOCUS_RETRIES_MS.map((ms) => window.setTimeout(take, ms));
    const stop = (): void => later.forEach((timer) => window.clearTimeout(timer));
    const away = (event: Event): void => {
      const target = event.target as Node | null;
      if (!(isDomNode(target) && field.current?.closest("[data-comment-composer]")?.contains(target))) stop();
    };
    doc.addEventListener("pointerdown", away, true);
    doc.addEventListener("keydown", away, true);
    const unsubscribe = onEditorSelection(stop);
    return () => {
      stop();
      doc.removeEventListener("pointerdown", away, true);
      doc.removeEventListener("keydown", away, true);
      unsubscribe();
    };
  }, [note, focusRequests, onEditorSelection]);
  const send = (): void => void note.postDraft();
  return (
    <div class="specgit-composer" data-comment-composer data-send-scope>
      <div class="specgit-composer-quote">
        <blockquote>{plainQuote(quote) === "" ? COMMENT_WORDS.selectionFallback : plainQuote(quote)}</blockquote>
        <button type="button" class="specgit-icon-button" aria-label={COMMENT_WORDS.cancel} onClick={() => note.cancelDraft()}>
          ×
        </button>
      </div>
      <textarea
        ref={field}
        rows={suggest ? Math.min(10, Math.max(3, quote.split("\n").length + 1)) : 3}
        value={body}
        placeholder={suggest ? SUGGEST_WORDS.placeholder : COMMENT_WORDS.composerPlaceholder}
        onInput={(event) => note.setDraftBody((event.target as HTMLTextAreaElement).value)}
        onFocus={(event) => {
          releaseKeyboard.current = keepAboveKeyboard(event.currentTarget, {
            reach: event.currentTarget.closest<HTMLElement>("[data-comment-composer]") ?? event.currentTarget,
          });
        }}
      />
      <div class="specgit-composer-actions">
        <button type="button" class="specgit-button" onClick={() => note.cancelDraft()}>
          {COMMENT_WORDS.cancel}
        </button>
        <button type="button" class="specgit-button is-primary" data-send disabled={suggest ? body === quote || offline : !canPost(body, false, offline)} onClick={send}>
          {suggest ? SUGGEST_WORDS.suggest : COMMENT_WORDS.comment}
        </button>
      </div>
      {refused && (
        <div class="specgit-composer-why" role="status">
          <span data-testid="suggest-why">{refused}</span>
          <button type="button" class="specgit-button is-link" onClick={() => note.commentInstead()}>
            {SUGGEST_WORDS.commentInstead}
          </button>
        </div>
      )}
    </div>
  );
}

interface CardProps {
  env: CommentsTabEnv;
  note: NoteComments;
  thread: AnchoredThreadView;
  filter: ThreadFilter;
  selected: boolean;
  applying: boolean;
  waiting: boolean;
  offline: boolean;
  revisions: readonly RevisionView[];
  compact: boolean;
  screen: boolean;
}

function beforeWords(thread: AnchoredThreadView): string {
  const suggests = extractSuggestionFromComments(thread.displayComments, { includePending: thread.pending === true }) !== null;
  return suggests && thread.anchor?.quotedText ? thread.anchor.quotedText : anchorWords(thread.anchor);
}

function Card({ env, note, thread, filter, selected, applying, waiting, offline, revisions, compact, screen }: CardProps) {
  const reply = useWatch(note.subscribe, () => note.replyDraft(thread.id));
  const [replying, setReplying] = useState(false);
  const [confirming, setConfirming] = useState<null | "resolve" | "reopen">(null);
  const [leaving, setLeaving] = useState(false);
  const pause = useRef<ResolvePause | null>(null);
  pause.current ??= new ResolvePause((run, ms) => {
    const timer = window.setTimeout(run, ms);
    return () => window.clearTimeout(timer);
  });
  const sending = useRef(false);
  const releaseKeyboard = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      pause.current?.flush();
      releaseKeyboard.current?.();
    },
    [],
  );

  const quote = beforeWords(thread);
  const carried = carriedChip(thread);
  const suggests = extractSuggestionFromComments(thread.displayComments, { includePending: thread.pending === true }) !== null;
  const toggle = (): void => {
    if (confirming || offline) return;
    const action = thread.resolved ? "reopen" : "resolve";
    if (!leavesTheList(filter, action)) {
      void note.store.resolve(thread.id, action === "resolve");
      return;
    }
    setConfirming(action);
    pause.current?.start({
      fade: () => setLeaving(true),
      commit: () => {
        void note.store.resolve(thread.id, action === "resolve");
        setConfirming(null);
        setLeaving(false);
      },
    });
  };

  const send = async (): Promise<void> => {
    if (sending.current || offline) return;
    const body = note.replyDraft(thread.id);
    if (body.trim() === "") return;
    sending.current = true;
    note.clearReplyDraft(thread.id);
    setReplying(true);
    try {
      await note.postReply(thread.id, body);
    } catch (error) {
      note.setReplyDraft(thread.id, body);
      env.error(COMMENT_WORDS.replyFailedTitle, failureWords(error));
    } finally {
      sending.current = false;
      setReplying(false);
    }
  };

  const versions = offersVersion(thread, revisions, true) ? threadVersions(thread, revisions) : [];
  const canSend = canSendReply(reply, replying) && !offline;
  const classes = ["specgit-thread", compact ? "is-summary" : "", selected ? "is-active" : "", thread.resolved && !confirming ? "is-resolved" : "", thread.pending ? "is-pending" : "", confirming === "resolve" ? "is-confirming" : "", leaving ? "is-leaving" : ""];
  return (
    <div class={classes.filter(Boolean).join(" ")} data-thread-id={thread.id} data-resolving={confirming ?? undefined} onClick={() => (compact ? note.open(thread.id) : note.select(thread.id, screen ? "field" : "card"))}>
      <div class="specgit-thread-badges">
        {(thread.resolved || confirming === "resolve") && <span class="specgit-chip is-success">{resolvedBadge(thread)}</span>}
        {carried && <span class="specgit-chip is-muted">{carried}</span>}
        {thread.reanchorStatus === "outdated" && <span class="specgit-chip is-warning">{COMMENT_WORDS.outdated}</span>}
        {subjectChip(thread, "note") && <span class="specgit-chip is-muted">{subjectChip(thread, "note")}</span>}
        {thread.pending && <span class="specgit-chip is-muted">{COMMENT_WORDS.sendingBadge}</span>}
      </div>
      {quote && suggests && <p class="specgit-suggestion-label">{PLUGIN_COMMENT_WORDS.before}</p>}
      {quote && <blockquote class="specgit-thread-quote">{quote}</blockquote>}
      {thread.reanchorStatus === "outdated" && thread.nowReads !== undefined && (
        <p class="specgit-suggestion-label">{thread.nowReads === null ? COMMENT_WORDS.wordsRemoved : thread.nowReads === "" ? COMMENT_WORDS.wordsChanged : `${COMMENT_WORDS.nowReads} ${thread.nowReads}`}</p>
      )}
      {screen && quote && (
        <button
          type="button"
          class="specgit-button is-link specgit-show-in-note"
          data-testid="show-in-note"
          onClick={(event) => {
            event.stopPropagation();
            note.select(thread.id, "card");
          }}
        >
          {PLUGIN_COMMENT_WORDS.showInNote}
        </button>
      )}
      {waiting && (
        <div class="specgit-thread-note specgit-waiting">
          <span role="status" data-testid="waiting-for-save">
            {COMMENT_WORDS.waitingForSave}
          </span>
          <button
            type="button"
            class="specgit-button is-link"
            data-testid="cancel-waiting"
            onClick={(event) => {
              event.stopPropagation();
              note.cancelWaiting(thread.id);
            }}
          >
            {COMMENT_WORDS.cancel}
          </button>
        </div>
      )}
      {thread.reopenedEarlier && <p class="specgit-thread-note">{COMMENT_WORDS.reopenedEarlierNote}</p>}

      {(compact ? thread.displayComments.slice(0, 1) : thread.displayComments).map((comment, index) => {
        const divider = compact ? null : revisionDivider(thread.displayComments, index);
        const name = commenterName(comment.author) ?? COMMENT_WORDS.unknownAuthor;
        const rawUrl = divider === null ? null : (thread.segments?.find((segment) => segment.prNumber === divider)?.prUrl ?? null);
        const url = rawUrl ? safeExternalUrl(rawUrl, env.server) : null;
        return (
          <div key={comment.id}>
            {divider !== null && (
              <div class="specgit-revision">
                {url ? (
                  <a href={url} rel="noopener noreferrer" onClick={(event) => (event.stopPropagation(), env.openUrl(url), event.preventDefault())}>
                    {COMMENT_WORDS.revision(divider)}
                  </a>
                ) : (
                  <span>{COMMENT_WORDS.revision(divider)}</span>
                )}
              </div>
            )}
            <div class={`specgit-comment-row${comment.pending ? " is-pending" : ""}`}>
              <Face src={comment.author?.avatarUrl} name={commenterName(comment.author) ?? SOMEONE} />
              <div class="specgit-comment-main">
                <div class="specgit-comment-head">
                  <span class="specgit-comment-author">{name}</span>
                  {comment.isBot && <span class="specgit-chip">agent</span>}
                  <span class="specgit-comment-when">{comment.pending ? COMMENT_WORDS.sendingAuthor : timeAgo(comment.createdAt, env.now())}</span>
                </div>
                <CommentBody env={env} markdown={agentPrefixShown(comment.body, comment.author)} />
              </div>
            </div>
          </div>
        );
      })}

      {compact && thread.displayComments.length > 1 && <p class="specgit-thread-replies">{PLUGIN_COMMENT_WORDS.replies(thread.displayComments.length - 1)}</p>}

      {!compact && (
        <div class="specgit-thread-actions" onClick={(event) => event.stopPropagation()}>
          {offersApply(thread, env.canApply(note.path)) && (
            <button type="button" class="specgit-button" disabled={applying || thread.pending || offline} onClick={() => void note.applySuggestion(thread.id)}>
              {applying ? COMMENT_WORDS.applying : COMMENT_WORDS.apply}
            </button>
          )}
          {versions.length > 0 && (
            <button type="button" class="specgit-button" onClick={() => env.openUrl(versionUrl(note, versions[0]!.sha, versions[0]!.path))}>
              {COMMENT_WORDS.viewVersion}
            </button>
          )}
          <button type="button" class="specgit-button specgit-resolve" disabled={confirming !== null || thread.pending || offline} onClick={toggle}>
            {confirming === "resolve" ? COMMENT_WORDS.resolved : confirming === "reopen" ? COMMENT_WORDS.reopened : thread.resolved ? COMMENT_WORDS.reopen : COMMENT_WORDS.resolve}
          </button>
        </div>
      )}

      {!compact && canReply(thread, true) && (
        <form
          class="specgit-reply"
          data-send-scope
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <textarea
            rows={2}
            value={reply}
            placeholder={replying ? COMMENT_WORDS.replySending : COMMENT_WORDS.replyPlaceholder}
            disabled={replying}
            onInput={(event) => {
              note.setReplyDraft(thread.id, (event.target as HTMLTextAreaElement).value);
            }}
            onClick={() => note.select(thread.id, "field")}
            onFocus={(event) => {
              note.select(thread.id, "field");
              releaseKeyboard.current = keepAboveKeyboard(event.currentTarget, { reach: event.currentTarget.form });
            }}
          />
          <button type="submit" class={canSend ? "specgit-button is-primary" : "specgit-button"} data-send disabled={!canSend}>
            {COMMENT_WORDS.send}
          </button>
        </form>
      )}
    </div>
  );
}

function versionUrl(note: NoteComments, sha: string, path: string): string {
  return `https://github.com/${note.doc.repo}/blob/${sha}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function CommentBody({ env, markdown }: { env: CommentsTabEnv; markdown: string }) {
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    target.replaceChildren();
    return env.renderBody(target, markdown);
  }, [env, markdown]);
  return <div class="specgit-comment-body" ref={element} />;
}
