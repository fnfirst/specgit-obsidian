import type { App, BasesViewRegistration, EventRef } from "obsidian";
import { BASE_VIEW_NAMES, type BaseViewKind, takenLine } from "./words";

interface Controller {
  view?: unknown;
  error?: string | null;
  viewContainerEl?: HTMLElement;
  removeChild?(child: unknown): void;
  clearError?(): void;
  update?(): void;
}

interface BasesCore {
  registerView(id: string, registration: BasesViewRegistration): void;
  deregisterView(id: string): void;
  getRegistration(id: string): BasesViewRegistration | null;
}

interface CorePlugins {
  getPluginById(id: string): { enabled: boolean; instance?: Partial<BasesCore> } | null;
  on(name: "change", run: () => void): EventRef;
}

const MARK = "specgit";
const KINDS = Object.keys(BASE_VIEW_NAMES) as BaseViewKind[];
const corePlugins = (app: App): CorePlugins | undefined => (app as unknown as { internalPlugins?: CorePlugins }).internalPlugins;

function basesCore(app: App): BasesCore | null {
  const found = corePlugins(app)?.getPluginById("bases");
  const core = found?.enabled ? found.instance : undefined;
  return core?.registerView && core.deregisterView && core.getRegistration ? (core as BasesCore) : null;
}

export function takenViewsLine(app: App): string | null {
  const core = basesCore(app);
  if (!core) return null;
  const taken = KINDS.filter((kind) => {
    const held = core.getRegistration(kind);
    return held !== null && !(MARK in held);
  });
  return taken.length === 0 ? null : takenLine(taken.map((kind) => BASE_VIEW_NAMES[kind]));
}

export function holdBaseViews(app: App, make: (kind: BaseViewKind) => BasesViewRegistration, isOurs: (view: unknown) => boolean): { claim(): void; release(): void; on(run: () => void): EventRef | null } {
  const ours = new Map<string, BasesViewRegistration>(KINDS.map((kind) => [kind, Object.assign(make(kind), { [MARK]: true })]));
  let patched: { core: BasesCore; wrapper: BasesCore["registerView"]; own: PropertyDescriptor | undefined } | null = null;
  let released = false;

  const controllers = (): Controller[] => app.workspace.getLeavesOfType("bases").flatMap((leaf) => (leaf.view as { controller?: Controller }).controller ?? []);
  const redraw = (controller: Controller): void => {
    controller.clearError?.();
    controller.update?.();
  };
  const clear = (kind: string | null): void => {
    for (const controller of controllers()) {
      const view = controller.view as { type?: string } | null | undefined;
      if (!view || !isOurs(view) || (kind !== null && view.type !== kind)) continue;
      controller.removeChild?.(view);
      controller.view = null;
      controller.viewContainerEl?.empty();
      window.setTimeout(() => redraw(controller), 0);
    }
  };

  const patch = (core: BasesCore): void => {
    if (patched?.core === core) return;
    const own = Object.getOwnPropertyDescriptor(core, "registerView");
    const original: BasesCore["registerView"] = core.registerView.bind(core);
    const wrapper = function (this: BasesCore, id: string, registration: BasesViewRegistration): void {
      const mine = ours.get(id);
      if (!released && mine && registration !== mine && this.getRegistration(id) === mine) {
        this.deregisterView(id);
        clear(id);
      }
      original(id, registration);
    };
    core.registerView = wrapper;
    patched = { core, wrapper, own };
  };

  return {
    claim() {
      const core = released ? null : basesCore(app);
      if (!core) return;
      patch(core);
      let added = false;
      for (const [kind, registration] of ours) {
        if (core.getRegistration(kind) !== null) continue;
        core.registerView(kind, registration);
        added = true;
      }
      if (!added) return;
      for (const controller of controllers()) if (!controller.view && controller.error === "view") redraw(controller);
    },
    release() {
      released = true;
      if (!patched) return;
      const { core, wrapper, own } = patched;
      if (core.registerView === wrapper) {
        if (own) Object.defineProperty(core, "registerView", own);
        else delete (core as Partial<BasesCore>).registerView;
      }
      for (const [kind, registration] of ours) if (core.getRegistration(kind) === registration) core.deregisterView(kind);
      clear(null);
    },
    on: (run) => corePlugins(app)?.on("change", run) ?? null,
  };
}
