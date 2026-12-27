const PRESS_CLAIM_MS = 15_000;

const isButton = (element: Element | null): element is HTMLElement => element?.tagName === "BUTTON";

export class PressClaim {
  private held = true;
  private readonly at = Date.now();

  private readonly away = (event: Event): void => {
    if (!this.control.contains(event.target as Node | null)) this.drop();
  };

  private constructor(private readonly control: HTMLElement) {
    const doc = control.ownerDocument;
    doc.addEventListener("pointerdown", this.away, true);
    doc.addEventListener("focusin", this.away, true);
  }

  static of(control: Element | null): PressClaim | null {
    return isButton(control) ? new PressClaim(control) : null;
  }

  get fresh(): boolean {
    return this.held && Date.now() - this.at < PRESS_CLAIM_MS;
  }

  holds(element: Element | null): boolean {
    return this.fresh && element !== null && (element === this.control || this.control.contains(element));
  }

  spend(doc: Document): boolean {
    const held = this.held && this.control.ownerDocument === doc;
    this.drop();
    const active = doc.activeElement;
    return held && (active === this.control || active === null || active === doc.body);
  }

  drop(): void {
    this.held = false;
    const doc = this.control.ownerDocument;
    doc.removeEventListener("pointerdown", this.away, true);
    doc.removeEventListener("focusin", this.away, true);
  }
}

export function pressedControl(): PressClaim | null {
  return typeof activeDocument === "undefined" ? null : PressClaim.of(activeDocument.activeElement);
}
