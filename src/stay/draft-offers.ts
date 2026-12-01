import type { Looked } from "../changes/model";
import type { NoticeHandle } from "../notices";
import { sameLogin } from "../shared/review-flow";
import { type Draft, draftWriter, type StayDrafts } from "./draft-state";
import type { StayState } from "./state";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

const offerKey = (draft: Pick<Draft, "branch" | "blob">): string => `${draft.branch}\0${draft.blob ?? ""}`;

export interface TeammateOfferContext {
  ports: Pick<StayPorts, "policy" | "login" | "aware" | "openStatus" | "notify" | "lookAgain">;
  state: StayState;
  settleNow(path: string): Promise<void>;
}

export class TeammateOffers {
  private readonly toldOffer = new Map<string, string>();
  private initial: Map<string, string> | null = null;
  private readonly initialOffered = new Set<string>();
  private readonly accepted = new Map<string, string>();
  private offerNotice: NoticeHandle | null = null;
  private offerSaid = 0;

  constructor(private readonly ctx: TeammateOfferContext) {}

  stop(): void {
    this.offerNotice?.hide();
    this.offerNotice = null;
    this.accepted.clear();
  }

  offer(path: string, draft: Draft | null): void {
    if (!draft || draft.blob === null || this.ctx.ports.policy() === "everyone") return;
    const key = offerKey(draft);
    if (this.toldOffer.get(path) === key) return;
    this.toldOffer.set(path, key);
    this.initialOffered.add(path);
  }

  policyFor(path: string, draft: Pick<Draft, "blob">): StayDrafts {
    if (draft.blob !== null && this.accepted.get(path) === draft.blob) return "everyone";
    return this.ctx.ports.policy();
  }

  noteInitial(_looked: Looked, _drafts: NonNullable<Looked["drafts"]>): void {
    if (this.initial !== null) return;
    this.initial = new Map();
  }

  private remove(path: string, keepTold = false): boolean {
    if (!keepTold) this.toldOffer.delete(path);
    if (!this.initialOffered.delete(path)) return false;
    this.initial?.delete(path);
    return true;
  }

  private currentKeys(): string[] {
    const out: string[] = [];
    for (const path of this.initialOffered) {
      const key = this.toldOffer.get(path);
      out.push(key !== undefined ? `${path}\0${key}` : path);
    }
    return out;
  }

  private syncNotice(allowOpen: boolean): void {
    const count = this.initialOffered.size;
    this.lowerTold(count);
    if (count === 0) {
      this.offerNotice?.hide();
      this.offerNotice = null;
      this.offerSaid = 0;
      return;
    }
    const aware = this.ctx.ports.aware();
    const words = aware ? DRAFT_SAID.offerTogether(count) : DRAFT_SAID.offerTogetherPlain(count);
    if (this.offerNotice?.shown()) {
      this.offerNotice(words);
      this.offerSaid = count;
      if (count > (this.ctx.state.data.offerTold ?? 0)) this.ctx.state.data.offerTold = count;
      return;
    }
    if (!allowOpen) {
      this.offerSaid = count;
      return;
    }
    if (this.offerNotice && count <= this.offerSaid) {
      this.offerSaid = count;
      return;
    }
    const dismissed = new Set(this.ctx.state.data.offerDismissed ?? []);
    const keys = this.currentKeys();
    if (dismissed.size > 0 && keys.every((key) => dismissed.has(key))) {
      this.offerSaid = count;
      return;
    }
    this.offerSaid = count;
    if (count <= (this.ctx.state.data.offerTold ?? 0)) return;
    this.ctx.state.data.offerTold = count;
    const action = aware ? { label: DRAFT_SAID.offerTogetherButton, run: () => this.ctx.ports.openStatus?.() } : { label: DRAFT_SAID.offerTogetherPlainButton, run: () => this.addAll() };
    this.offerNotice =
      this.ctx.ports.notify(words, action, {
        lasting: true,
        onDismiss: () => {
          const next = new Set([...(this.ctx.state.data.offerDismissed ?? []), ...this.currentKeys()]);
          this.ctx.state.data.offerDismissed = [...next];
          this.ctx.state.data.offerTold = Math.max(this.ctx.state.data.offerTold ?? 0, this.initialOffered.size);
          this.ctx.state.save();
        },
      }) ?? null;
  }

  tell(drafts: NonNullable<Looked["drafts"]>): void {
    const everyone = this.ctx.ports.policy() === "everyone";
    if (everyone) {
      for (const path of [...this.initialOffered]) this.remove(path);
      this.syncNotice(false);
      return;
    }
    const login = this.ctx.ports.login();
    for (const path of [...this.initialOffered]) {
      const draft = drafts.byPath.get(path);
      const gone = drafts.level && draft?.blob == null;
      const mineNow = draft !== undefined && sameLogin(draftWriter(draft), login);
      if (gone || mineNow) this.remove(path);
    }
    if (drafts.level && this.ctx.state.data.offerDismissed && this.ctx.state.data.offerDismissed.length > 0) {
      const active = new Set<string>();
      for (const [path, draft] of drafts.byPath) {
        if (draft.blob !== null) active.add(`${path}\0${offerKey(draft)}`);
      }
      const kept = this.ctx.state.data.offerDismissed.filter((key) => active.has(key));
      if (kept.length !== this.ctx.state.data.offerDismissed.length) {
        if (kept.length === 0) delete this.ctx.state.data.offerDismissed;
        else this.ctx.state.data.offerDismissed = kept;
      }
    }
    this.syncNotice(true);
  }

  private lowerTold(count: number): void {
    const { data } = this.ctx.state;
    if (data.offerTold !== undefined && count < data.offerTold) data.offerTold = count;
  }

  offered(): readonly string[] {
    return [...this.initialOffered];
  }

  drop(path: string, options?: { keepTold?: boolean; keepAccepted?: boolean }): void {
    if (options?.keepAccepted !== true) this.accepted.delete(path);
    if (!this.remove(path, options?.keepTold === true)) return;
    this.syncNotice(false);
  }

  addAll(): void {
    for (const path of [...this.initialOffered]) {
      const key = this.toldOffer.get(path);
      const sep = key?.indexOf("\0") ?? -1;
      const blob = sep >= 0 ? key!.slice(sep + 1) : "";
      if (blob !== "") this.accepted.set(path, blob);
      this.remove(path, true);
    }
    this.syncNotice(false);
    this.ctx.ports.lookAgain();
  }

  livened(isLive: (path: string) => boolean): void {
    for (const path of [...this.initialOffered]) if (isLive(path)) this.drop(path, { keepTold: true });
  }
}
