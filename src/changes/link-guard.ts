import { type App, type Editor, MarkdownView, type Plugin, type TAbstractFile, TFile, type Workspace } from "obsidian";

interface LinkChange {
  reference: { original: string; position: { start: { offset: number }; end: { offset: number } } };
  change: string;
}

interface LinkChanges {
  keys(): Iterable<unknown>;
  get(path: unknown): unknown;
}

interface Splice {
  from: number;
  to: number;
  insert: string;
}

interface Move {
  done: Promise<boolean>;
  moved: boolean | null;
  from: readonly string[];
  at: number;
  origin: Promise<string | null>;
  crossedFolders: boolean;
  started: number;
  since: number;
}

interface Followed {
  move: Move;
  until: number;
  gone: ReadonlyMap<string, TFile>;
  stood: ReadonlySet<string>;
}

interface LinkGuardPorts {
  synced(path: string): boolean;
  renameOutcome(from: string): Promise<boolean> | null;
  endUndoStep?(path: string): void;
}

const SAME_MOVE_MS = 2_000;
const UNANSWERED_MS = 60_000;
const FOLLOWED_MS = 120_000;
const READ_ONLY_MS = 500;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const INLINE_LINK = /(\]\()(<[^<>\n]*>|(?:[^\s()<]|\([^\s()]*\))+)(?=(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\))/g;
const DEFINITION = /^( {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*)(<[^<>\n]*>|\S+)/gm;
const FENCE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})(.*)$/;
const NEW_BLOCK = /^[ \t]*(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|\|)/;
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const UNSAFE_IN_LINK = /[ ()<>#?%]/g;

const isRelative = (url: string): boolean => url !== "" && !url.startsWith("/") && !url.startsWith("#") && !SCHEME.test(url);

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);

const bare = (destination: string): string => destination.replace(/^<(.*)>$/, "$1");

function codeSpans(chunk: string, at: number): [number, number][] {
  const runs = [...chunk.matchAll(/`+/g)];
  const spans: [number, number][] = [];
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!;
    const escaped = /\\*$/.exec(chunk.slice(0, open.index))![0].length % 2;
    const length = open[0].length - escaped;
    const end = length === 0 ? -1 : runs.findIndex((run, j) => j > i && run[0].length === length);
    if (end < 0) continue;
    spans.push([at + open.index, at + runs[end]!.index + length]);
    i = end;
  }
  return spans;
}

function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let fence: { marks: string; from: number } | null = null;
  let [offset, prose] = [0, -1];
  let [indented, afterBlank, inList] = [false, true, false];
  const endProse = (to: number): void => {
    if (prose >= 0) ranges.push(...codeSpans(text.slice(prose, to), prose));
    prose = -1;
  };
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    const [, marks, rest = ""] = FENCE.exec(line) ?? [];
    if (fence) {
      if (marks?.startsWith(fence.marks) && rest.trim() === "") {
        ranges.push([fence.from, end]);
        fence = null;
      }
    } else if (marks && !(marks.startsWith("`") && rest.includes("`"))) {
      endProse(offset);
      fence = { marks, from: offset };
    } else if (line.trim() === "") {
      endProse(offset);
      afterBlank = true;
    } else {
      indented = /^(?: {4}|\t)/.test(line) && !inList && (afterBlank || indented);
      if (indented || NEW_BLOCK.test(line)) endProse(offset);
      if (indented) ranges.push([offset, end]);
      else if (prose < 0) prose = offset;
      if (!/^\s/.test(line)) inList = LIST_ITEM.test(line);
      afterBlank = false;
    }
    offset = end + 1;
  }
  if (fence) ranges.push([fence.from, text.length]);
  else endProse(text.length);
  return ranges;
}

const isIn = (ranges: [number, number][], at: number): boolean => ranges.some(([from, to]) => at >= from && at < to);

const splice = (text: string, splices: readonly Splice[]): string => [...splices].sort((a, b) => b.from - a.from).reduce((next, one) => next.slice(0, one.from) + one.insert + next.slice(one.to), text);

function linkSplices(text: string, changes: readonly LinkChange[]): Splice[] {
  const code = codeRanges(text);
  const found: Splice[] = [];
  const moved: LinkChange[] = [];
  for (const one of changes) {
    const { start, end } = one.reference.position;
    if (text.slice(start.offset, end.offset) === one.reference.original && !isIn(code, start.offset)) found.push({ from: start.offset, to: end.offset, insert: one.change });
    else moved.push(one);
  }
  const isTaken = (from: number, to: number): boolean => found.some((one) => from < one.to && one.from < to);
  for (const original of new Set(moved.map((one) => one.reference.original))) {
    const wanted = moved.filter((one) => one.reference.original === original).sort((a, b) => a.reference.position.start.offset - b.reference.position.start.offset);
    const copies: number[] = [];
    for (let at = text.indexOf(original); at !== -1; at = text.indexOf(original, at + 1)) if (!isIn(code, at) && !isTaken(at, at + original.length)) copies.push(at);
    if (copies.length !== 1 && copies.length !== wanted.length) continue;
    copies.forEach((from, n) => found.push({ from, to: from + original.length, insert: wanted[n]!.change }));
  }
  return found;
}

function destinations(text: string): { from: number; destination: string }[] {
  const code = codeRanges(text);
  return [INLINE_LINK, DEFINITION].flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const from = match.index + match[1]!.length;
      return isIn(code, from) ? [] : [{ from, destination: match[2]! }];
    }),
  );
}

function urlOf(link: string): string | undefined {
  const [first] = destinations(link);
  return first && bare(first.destination);
}

const headingOf = (url: string | undefined): string => /[?#].*/.exec(url ?? "")?.[0] ?? "";

function lands(notePath: string, url: string): { path: string; tail: string } | null {
  if (!isRelative(url)) return null;
  const cut = url.search(/[?#]/);
  let target: string;
  try {
    target = decodeURIComponent(cut === -1 ? url : url.slice(0, cut));
  } catch {
    return null;
  }
  const parts = notePath.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (part !== "." && part !== "") parts.push(part);
  }
  return { path: parts.join("/"), tail: cut === -1 ? "" : url.slice(cut) };
}

function linkFrom(notePath: string, target: string): string {
  const here = notePath.split("/").slice(0, -1);
  const there = target.split("/");
  let same = 0;
  while (same < here.length && same < there.length - 1 && here[same] === there[same]) same++;
  const parts = [...here.slice(same).map(() => ".."), ...there.slice(same)];
  if (parts[0] !== "..") parts.unshift(".");
  return parts.join("/").replace(UNSAFE_IN_LINK, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function isPlaced(one: unknown): one is LinkChange {
  const { change, reference } = (one ?? {}) as Partial<LinkChange>;
  if (typeof change !== "string" || typeof reference?.original !== "string" || reference.original === "") return false;
  return typeof reference.position?.start?.offset === "number" && typeof reference.position.end?.offset === "number";
}

interface LinkHost {
  updateInternalLinks?: unknown;
}

function pickLinkHost(app: App): { host: LinkHost; obsidians: (...all: unknown[]) => unknown } | null {
  for (const candidate of [app.metadataCache, app.fileManager]) {
    const host = candidate as object as LinkHost | null | undefined;
    const obsidians = host?.updateInternalLinks;
    if (host && typeof obsidians === "function") return { host, obsidians: obsidians as (...all: unknown[]) => unknown };
  }
  return null;
}

export function guardLinkUpdates(plugin: Plugin, ports: LinkGuardPorts): void {
  const { vault } = plugin.app;
  const workspace = plugin.app.workspace as Workspace | undefined;
  let said = false;
  const sayUnknown = (): void => {
    if (!said) console.warn("specgit: Obsidian's link update has changed, so specgit leaves it alone.");
    said = true;
  };
  const picked = pickLinkHost(plugin.app);
  if (!picked) return sayUnknown();
  const { host, obsidians } = picked;

  const moves = new WeakMap<TFile, Move>();
  const renamedAt = new WeakMap<object, number>();
  const vacated = new Map<string, { file: TFile; at: number }>();
  const followed = new Map<TFile, Followed>();
  const looking = new Set<TFile>();
  const readOnly = new Set<TFile>();
  let renames = 0;
  let unloaded = false;

  const answerTo = (move: Move): Promise<boolean | null> =>
    new Promise((resolve) => {
      const timer = window.setTimeout(() => resolve(null), Math.max(0, move.started + UNANSWERED_MS - Date.now()));
      void move.done.then((moved) => {
        window.clearTimeout(timer);
        resolve(moved);
      });
    });

  const fileAt = (at: { path: string } | null): TAbstractFile | null => at && vault.getAbstractFileByPath(at.path);

  const onlyTheNotesMove = (note: TFile, move: Move, held: ReadonlySet<string>, { reference, change }: LinkChange): boolean => {
    const [url, newUrl] = [urlOf(reference.original), urlOf(change)];
    if (url === undefined || headingOf(url) !== headingOf(newUrl)) return false;
    if (fileAt(lands(note.path, url))) return true;
    const goes = newUrl === undefined ? null : fileAt(lands(note.path, newUrl));
    if (!held.has(url) || (goes !== null && (renamedAt.get(goes) ?? 0) > move.at)) return false;
    return move.from.some((from) => {
      const stayed = fileAt(lands(from, url));
      return stayed !== null && (renamedAt.get(stayed) ?? 0) <= move.at;
    });
  };

  const heldAt = async (move: Move): Promise<ReadonlySet<string>> => new Set(destinations((await move.origin) ?? "").map(({ destination }) => bare(destination)));

  const notTheServers = async (note: TFile, move: Move, changes: LinkChange[]): Promise<LinkChange[]> => {
    const held = await heldAt(move);
    return changes.filter((one) => !onlyTheNotesMove(note, move, held, one));
  };

  const forgetOld = (): void => {
    for (const [path, one] of vacated) if (Date.now() - one.at > FOLLOWED_MS) vacated.delete(path);
    for (const [file, { until }] of followed) if (Date.now() > until) followed.delete(file);
  };

  const repairs = (text: string, notePath: string, { gone, stood }: Followed): Splice[] =>
    destinations(text).flatMap(({ from, destination }) => {
      const url = bare(destination);
      const at = stood.has(url) ? null : lands(notePath, url);
      const target = at && vault.getAbstractFileByPath(at.path) === null ? gone.get(at.path) : undefined;
      if (!at || !target || vault.getAbstractFileByPath(target.path) !== target) return [];
      const angle = url === destination ? 0 : 1;
      return [{ from: from + angle, to: from + destination.length - angle, insert: `${linkFrom(notePath, target.path)}${at.tail}` }];
    });

  const editorOf = (file: TFile): Editor | null => {
    if (!workspace) return null;
    const views = [workspace.getActiveViewOfType(MarkdownView), ...workspace.getLeavesOfType("markdown").map((leaf) => leaf.view)];
    return views.find((view): view is MarkdownView => view instanceof MarkdownView && view.file === file && view.getMode?.() !== "preview")?.editor ?? null;
  };

  const isReadOnly = (editor: Editor): boolean => (editor as object as { cm?: { state?: { readOnly?: boolean } } }).cm?.state?.readOnly === true;

  const editIn = (editor: Editor, file: TFile, changes: readonly Splice[]): void => {
    ports.endUndoStep?.(file.path);
    editor.transaction({ changes: changes.map(({ from, to, insert }) => ({ from: editor.offsetToPos(from), to: editor.offsetToPos(to), text: insert })) });
    ports.endUndoStep?.(file.path);
  };

  const awayFromCaret = (editor: Editor, splices: readonly Splice[]): Splice[] => {
    const selected = editor.listSelections().map(({ anchor, head }) => [editor.posToOffset(anchor), editor.posToOffset(head)].sort((a, b) => a - b));
    return splices.filter(({ from, to }) => !selected.some(([low, high]) => low! <= to && high! > from));
  };

  const ledAway = (text: string, notePath: string, changes: LinkChange[]): Splice[] => {
    const named = changes.flatMap(({ change }) => lands("", (urlOf(change) ?? "").replace(/^(?:\.{1,2}\/)+/, ""))?.path || []);
    return destinations(text).flatMap(({ from, destination }) => {
      const url = bare(destination);
      const at = lands(notePath, url);
      const target = at && fileAt(at) === null ? vacated.get(at.path)?.file : undefined;
      if (!at || !target || !named.some((name) => `/${target.path}`.endsWith(`/${name}`))) return [];
      const angle = url === destination ? 0 : 1;
      return [{ from: from + angle, to: from + destination.length - angle, insert: `${linkFrom(notePath, target.path)}${at.tail}` }];
    });
  };

  const write = async (file: TFile, changes: LinkChange[]): Promise<void> => {
    if (changes.length === 0) return;
    const editor = editorOf(file);
    if (!editor || isReadOnly(editor)) return void (await vault.process(file, (text) => splice(text, linkSplices(text, changes))));
    const text = editor.getValue();
    const found = linkSplices(text, changes);
    const all = [...found, ...awayFromCaret(editor, ledAway(text, file.path, changes)).filter((one) => !found.some(({ from, to }) => one.from < to && from < one.to))];
    if (all.length > 0) editIn(editor, file, all);
  };

  const repairInEditor = (editor: Editor, file: TFile, watched: Followed): void => {
    const wanted = repairs(editor.getValue(), file.path, watched);
    if (wanted.length > 0 && isReadOnly(editor)) return lookOnceWritable(file);
    const free = awayFromCaret(editor, wanted);
    if (free.length === 0) return;
    editIn(editor, file, free);
    if (free.length === wanted.length) followed.delete(file);
  };

  const writeOnceAnswered = async (file: TFile, move: Move, changes: LinkChange[]): Promise<void> => {
    const others = await notTheServers(file, move, changes);
    const moved = await answerTo(move);
    if (!unloaded) await write(file, moved && move.crossedFolders ? others : changes);
  };

  const follow = async (file: TFile): Promise<void> => {
    const watched = followed.get(file);
    if (unloaded || !watched || Date.now() > watched.until || !ports.synced(file.path) || !/\.md$/i.test(file.path)) return;
    const open = editorOf(file);
    if (open) return repairInEditor(open, file, watched);
    const text = await vault.read(file);
    if (editorOf(file) || repairs(text, file.path, watched).length === 0) return;
    let wrote = false;
    await vault.process(file, (now) => {
      const found = repairs(now, file.path, watched);
      wrote = found.length > 0;
      return splice(now, found);
    });
    if (wrote) followed.delete(file);
  };

  const look = (file: TFile): void => void follow(file).catch(() => undefined);

  const lookOnceWritable = (file: TFile): void => {
    if (readOnly.has(file)) return;
    readOnly.add(file);
    window.setTimeout(() => {
      readOnly.delete(file);
      look(file);
    }, READ_ONLY_MS);
  };

  plugin.registerEvent(
    vault.on("rename", (file, oldPath) => {
      renamedAt.set(file, ++renames);
      if (!(file instanceof TFile)) return;
      forgetOld();
      vacated.set(oldPath, { file, at: Date.now() });
      const done = ports.renameOutcome(oldPath);
      if (done === null) return void moves.delete(file);
      const last = moves.get(file);
      const carried = last?.moved === null ? last : followed.get(file)?.move;
      followed.delete(file);
      const move: Move = {
        done: done.catch(() => false),
        moved: null,
        from: [...(carried?.from ?? []), oldPath],
        at: carried?.at ?? renames,
        origin: carried?.origin ?? vault.cachedRead(file).catch(() => null),
        crossedFolders: carried?.crossedFolders === true || folderOf(oldPath) !== folderOf(file.path),
        started: Date.now(),
        since: carried?.since ?? Date.now() - SAME_MOVE_MS,
      };
      moves.set(file, move);
      void move.done
        .then(async (moved) => {
          move.moved = moved;
          if (unloaded || !moved || !move.crossedFolders) return;
          const gone = new Map([...vacated].filter(([, one]) => one.at >= move.since).map(([path, one]) => [path, one.file]));
          const stood = await heldAt(move);
          if ((moves.get(file) ?? move) !== move) return;
          followed.set(file, { move, until: Date.now() + FOLLOWED_MS, gone, stood });
          look(file);
        })
        .catch(() => undefined);
    }),
  );
  plugin.registerEvent(
    vault.on("modify", (file) => {
      if (file instanceof TFile && followed.has(file)) look(file);
    }),
  );
  if (workspace) {
    plugin.registerEvent(
      workspace.on("editor-change", (_editor, { file }) => {
        if (!file || !followed.has(file) || looking.has(file)) return;
        looking.add(file);
        queueMicrotask(() => {
          looking.delete(file);
          look(file);
        });
      }),
    );
  }

  const owned = Object.prototype.hasOwnProperty.call(host, "updateInternalLinks");
  const guarded = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const passOn = (passed: unknown[]): unknown => obsidians.apply(this ?? host, passed);
    if (unloaded) return passOn(args);
    const changes = args.length === 1 ? (args[0] as Partial<LinkChanges> | null | undefined) : undefined;
    if (typeof changes?.keys !== "function" || typeof changes.get !== "function") {
      sayUnknown();
      return passOn(args);
    }
    const left = new Map<unknown, unknown>();
    let took = false;
    for (const path of changes.keys()) {
      const list = changes.get(path);
      const file = typeof path === "string" ? vault.getAbstractFileByPath(path) : null;
      const placed = file instanceof TFile && /\.md$/i.test(file.path) && ports.synced(file.path) && Array.isArray(list) ? list.filter(isPlaced) : [];
      if (!(file instanceof TFile) || placed.length === 0) {
        left.set(path, list);
        continue;
      }
      took = true;
      const unplaced = (list as unknown[]).filter((one) => !isPlaced(one));
      if (unplaced.length > 0) left.set(path, unplaced);
      const move = moves.get(file);
      if (move && move.moved === null && Date.now() - move.started < UNANSWERED_MS) {
        void writeOnceAnswered(file, move, placed).catch(() => undefined);
        continue;
      }
      const now = move?.moved && move.crossedFolders ? await notTheServers(file, move, placed) : placed;
      await write(file, now).catch(() => void left.set(path, [...now, ...unplaced]));
    }
    if (!took) return passOn(args);
    if (left.size === 0) return undefined;
    return passOn([{ keys: () => [...left.keys()], get: (path: unknown) => left.get(path) ?? null }]);
  };
  host.updateInternalLinks = guarded;

  plugin.register(() => {
    unloaded = true;
    followed.clear();
    if (host.updateInternalLinks !== guarded) return;
    if (owned) host.updateInternalLinks = obsidians;
    else delete host.updateInternalLinks;
  });
}
