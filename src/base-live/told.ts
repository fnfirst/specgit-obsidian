import type { NoticeHandle } from "../notices";

export interface TellPorts {
  notify(path: string, words: string): void;
  tellChoice(path: string): Pick<NoticeHandle, "hide" | "shown">;
}

export class Told {
  private readonly questions = new Map<string, ReturnType<TellPorts["tellChoice"]>>();
  private readonly refusals = new Map<string, string>();

  constructor(private readonly ports: TellPorts) {}

  question(path: string): void {
    if (!this.questions.has(path)) this.questions.set(path, this.ports.tellChoice(path));
  }

  answered(path: string): void {
    this.questions.get(path)?.hide();
    this.questions.delete(path);
  }

  refused(path: string, words: string): void {
    if (this.refusals.get(path) === words) return;
    this.refusals.set(path, words);
    this.ports.notify(path, words);
  }

  pressed(path: string): void {
    this.refusals.delete(path);
  }

  connected(path: string): void {
    this.answered(path);
    this.refusals.delete(path);
  }

  renamed(from: string, to: string): void {
    const question = this.questions.get(from);
    if (question === undefined) return;
    const seen = question.shown();
    this.answered(from);
    if (seen) this.question(to);
    else this.questions.set(to, question);
  }
}
