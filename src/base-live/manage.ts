import { type Plugin, TFile } from "obsidian";
import { BASE_LIMITS, BaseStore } from "../disk/bases";
import { docKey, type DocumentRef, isBasePath } from "../mapping";
import { device } from "../network/device";
import { keptAs, type Left, LiveFile, type LivePorts, NOT_LIVE, type Waiting } from "./live-bases";
import { Told } from "./told";

const AGREED_PREFIX = "specgit-live-agreed";

export function setUpLiveBases(plugin: Plugin, ports: LivePorts): void {
  const { app } = plugin;
  const files = new Map<string, LiveFile>();
  const waiting = new Map<string, Waiting>();
  const agreed = new BaseStore(ports.storage, BASE_LIMITS, Date.now, AGREED_PREFIX);
  const endings = new Map<string, number>();
  const failures = new Map<string, number>();
  const lefts = new Map<string, Left>();
  const told = new Told(ports);
  const shown = new Set<string>();
  const forget = (path: string): void => {
    ports.gate.waiting.delete(path);
    waiting.get(path)?.drop();
    waiting.delete(path);
  };
  const showLocal = (path: string, doc: DocumentRef | null): void => {
    const now = ports.status.get(path);
    if (doc === null) {
      if (shown.delete(path) && now !== undefined) ports.status.set(path, null);
      return;
    }
    shown.add(path);
    const paused = ports.connections.isPausedOffline(doc, ports.status.stayOn());
    if (now?.phase === "local" && now.away !== true && now.choosing !== true && (now.paused === true) === paused) return;
    ports.status.set(path, { ...NOT_LIVE, phase: "local", ...(paused ? { paused: true } : {}) });
  };
  const settle = (path: string): void => {
    for (const one of files.values()) if (one.isRenaming(path)) return;
    const doc = ports.documentFor(path);
    const wanted = doc !== null && ports.signedIn() && ports.connections.wants(doc);
    const file = app.vault.getFileByPath(path);
    const open = ports.panes.paths().includes(path) && file !== null;
    const live = files.get(path);
    const pressed = wanted && open && ports.connections.consumeRetry(doc);
    if (live) {
      if (wanted && docKey(doc) === live.key) return open ? live.stay() : live.leave();
      live.end("dropped");
      if (wanted) return;
    }
    if (!wanted || ports.status.stayOn()) told.answered(path);
    if (pressed) told.pressed(path);
    if (!wanted || !open || file === null) {
      forget(path);
      return showLocal(path, open ? doc : null);
    }
    const before = waiting.get(path);
    if ((!pressed && before?.ready() === false) || ports.model.vault() === null) return;
    const decided = before?.decided() ?? null;
    const handed = before?.handOver() ?? null;
    forget(path);
    shown.add(path);
    const made: LiveFile = new LiveFile(
      path,
      file,
      doc,
      ports,
      agreed,
      endings,
      lefts,
      (rest) => {
        files.delete(made.path);
        if (rest) waiting.set(made.path, rest);
      },
      () => check(),
      failures,
      told,
      decided,
    );
    files.set(path, made);
    made.start(handed);
  };
  let place = ports.place();
  const startElsewhere = (): void => {
    place = ports.place();
    for (const file of [...files.values()]) file.end("dropped");
    for (const path of [...waiting.keys()]) forget(path);
    for (const known of [lefts, endings, failures]) known.clear();
  };
  const check = (): void => {
    if (ports.place() !== place) return startElsewhere();
    const here = ports.panes.paths().filter(isBasePath);
    for (const path of new Set([...here, ...files.keys(), ...waiting.keys(), ...shown])) settle(path);
  };
  let queued = false;
  let stopped = false;
  const soon = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!stopped) check();
    });
  };
  const stops = [
    ports.panes.onPanes(soon),
    device.subscribe(() => files.forEach((file) => file.lineChanged())),
    ports.connections.subscribe(check),
    ports.onSettings(check),
    ports.model.subscribe(soon),
    ports.model.onLooked(() => files.forEach((file) => file.seen())),
  ];
  plugin.registerEvent(app.vault.on("modify", (file) => (files.get(file.path) ?? waiting.get(file.path))?.modified()));
  plugin.registerEvent(
    app.vault.on("delete", (file) => {
      if (!(file instanceof TFile)) return;
      files.get(file.path)?.end("dropped");
      forget(file.path);
      told.answered(file.path);
      agreed.forget(file.path);
      lefts.delete(file.path);
    }),
  );
  plugin.registerEvent(
    app.vault.on("rename", (file, from) => {
      if (!(file instanceof TFile) || !isBasePath(from)) return;
      const to = file.path;
      const doc = isBasePath(to) ? ports.documentFor(to) : null;
      const kept = agreed.read(from);
      agreed.forget(from);
      if (doc && kept.status === "found") agreed.write(to, { ...kept.base, doc: keptAs(place, doc) });
      const asked = waiting.get(from);
      const live = files.get(from);
      if (!live) {
        const before = ports.documentFor(from);
        if (before !== null && doc !== null) ports.connections.move(before, doc);
        if (asked && doc !== null && asked.renamed(file, doc)) {
          waiting.delete(from);
          waiting.set(to, asked);
          ports.gate.move(from, to);
          shown.add(to);
        } else told.answered(from);
      }
      forget(from);
      const left = lefts.get(from);
      lefts.delete(from);
      if (left) lefts.set(to, left);
      if (!live) return soon();
      files.get(to)?.end("dropped");
      ports.gate.move(from, to);
      files.delete(from);
      files.set(to, live);
      void live.renamed(from, file, doc);
    }),
  );
  plugin.register(() => {
    stopped = true;
    stops.forEach((stop) => stop());
    files.forEach((file) => file.quit());
    files.clear();
    [...waiting.keys()].forEach(forget);
  });
  app.workspace.onLayoutReady(check);
}
