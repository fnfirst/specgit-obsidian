export interface OpenEntry {
  key: string;
  value: unknown;
}

interface TextWidget {
  type: string;
  inputEl: HTMLElement;
  value: string;
  _saving: boolean;
  setValue(value: string): void;
}

interface NumberWidget {
  type: string;
  inputEl: HTMLInputElement;
}

export interface DateWidget {
  type: string;
  inputEl: HTMLInputElement;
  value: string;
  dirty: boolean;
  date: unknown;
  parse(value: string): void;
  format(date: unknown): string;
  setValue(value: string): void;
}

interface CheckboxWidget {
  type: string;
  checkboxEl: HTMLInputElement;
  setValue(value: unknown): void;
}

interface Multiselect {
  inputEl: HTMLElement;
  rootEl: HTMLElement;
  values: unknown[];
  elements: HTMLElement[];
  changeCallback: (values: unknown[]) => void;
  renderValues(): void;
  addElement(value: unknown): unknown;
}

export interface ListWidget {
  type: string;
  multiselect: Multiselect;
  setValue(value: unknown): void;
}

export interface PropertyRow {
  entry: OpenEntry;
  valueEl: HTMLElement;
  rendered: unknown;
  typeInfo?: { inferred?: { type?: unknown } };
  renderProperty(entry: OpenEntry, force?: boolean): void;
}

export interface PropertiesEditor {
  containerEl: HTMLElement;
  rendered: unknown[];
  properties: OpenEntry[];
  owner: { getFile(): { path: string } | null };
  synchronize(values: Record<string, unknown> | null): void;
  save(): void;
}

type SaveFrontmatter = (values: Record<string, unknown>) => void;

export interface NoteView {
  file: { path: string };
  dirty: boolean;
  metadataEditor: PropertiesEditor;
  editor?: { cm?: { state?: { readOnly?: boolean } } };
  getViewData(): string;
  saveFrontmatter: SaveFrontmatter;
}

interface SidePane {
  file: { path: string } | null;
  modifyingFile: { path: string } | null;
  frontmatter?: Record<string, unknown> | null;
  saveFrontmatter: SaveFrontmatter;
}

export type Field =
  | { kind: "text"; widget: TextWidget }
  | { kind: "number"; widget: NumberWidget }
  | { kind: "date"; widget: DateWidget }
  | { kind: "checkbox"; widget: CheckboxWidget }
  | { kind: "list"; widget: ListWidget };

const object = (value: unknown): value is object => typeof value === "object" && value !== null;

const has = <Shape>(value: unknown, checks: { [Key in keyof Shape]?: (found: unknown) => boolean }): value is Shape =>
  object(value) && Object.entries(checks as Record<string, (found: unknown) => boolean>).every(([key, check]) => check((value as Record<string, unknown>)[key]));

const aFunction = (found: unknown): boolean => typeof found === "function";
const aString = (found: unknown): boolean => typeof found === "string";
const aBoolean = (found: unknown): boolean => typeof found === "boolean";
const element = (found: unknown): boolean => object(found) && aFunction((found as { contains?: unknown }).contains) && "ownerDocument" in found;

export const isEditor = (value: unknown): value is PropertiesEditor =>
  has<PropertiesEditor>(value, {
    containerEl: element,
    rendered: Array.isArray,
    properties: Array.isArray,
    owner: (owner) => has<PropertiesEditor["owner"]>(owner, { getFile: aFunction }),
    synchronize: aFunction,
    save: aFunction,
  });

export const isNoteView = (value: unknown): value is NoteView =>
  has<NoteView>(value, {
    file: (file) => has<NoteView["file"]>(file, { path: aString }),
    dirty: aBoolean,
    metadataEditor: isEditor,
    getViewData: aFunction,
    saveFrontmatter: aFunction,
  });

export const isSidePane = (value: unknown): value is SidePane => has<SidePane>(value, { saveFrontmatter: aFunction }) && "modifyingFile" in value && !("getViewData" in value);

export const isRow = (value: unknown): value is PropertyRow =>
  has<PropertyRow>(value, {
    entry: (entry) => has<OpenEntry>(entry, { key: aString }) && "value" in (entry as object),
    valueEl: element,
    rendered: object,
    renderProperty: aFunction,
  });

const isMultiselect = (value: unknown): boolean =>
  has<Multiselect>(value, { inputEl: element, rootEl: element, values: Array.isArray, elements: Array.isArray, changeCallback: aFunction, renderValues: aFunction, addElement: aFunction });

export function fieldOf(rendered: unknown): Field | null {
  if (!has<{ type: string }>(rendered, { type: aString })) return null;
  if (rendered.type === "text") return has<TextWidget>(rendered, { inputEl: element, value: aString, _saving: aBoolean, setValue: aFunction }) ? { kind: "text", widget: rendered } : null;
  if (rendered.type === "number") return has<NumberWidget>(rendered, { inputEl: element }) ? { kind: "number", widget: rendered } : null;
  if (rendered.type === "date" || rendered.type === "datetime") {
    return has<DateWidget>(rendered, { inputEl: element, value: aString, dirty: aBoolean, parse: aFunction, format: aFunction, setValue: aFunction }) ? { kind: "date", widget: rendered } : null;
  }
  if (rendered.type === "checkbox") return has<CheckboxWidget>(rendered, { checkboxEl: element, setValue: aFunction }) ? { kind: "checkbox", widget: rendered } : null;
  return has<ListWidget>(rendered, { multiselect: isMultiselect, setValue: aFunction }) ? { kind: "list", widget: rendered } : null;
}
