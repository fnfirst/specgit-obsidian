import { parseDocument, visit } from "yaml";
import { baseView } from "./base";
import { filterNodeToYamlData, isSafeKey, viewConfigToYamlData, type BaseDocumentSpec, type BaseViewConfig } from "./base-schema";

const WRITTEN = "\u0000written";

export type BaseSaidPath = Array<string | number>;

const isMapping = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined);

function words(value: unknown, into: string[] = []): string[] {
  if (value === null || typeof value !== "object") into.push(String(value).toLowerCase());
  else {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (!Array.isArray(value)) into.push(`${key}:`);
      words(inner, into);
    }
  }
  return into;
}

function carries(form: unknown, data: unknown): boolean {
  if (data === null || data === undefined) return true;
  if (form === undefined) return false;
  const left = words(form);
  return words(data).every((word) => {
    const at = left.indexOf(word);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

function say<T>(data: unknown, read: T, form: (read: NonNullable<T>) => unknown = (value) => value): T {
  const written = read === undefined || read === null ? undefined : form(read);
  return carries(written, data) ? read : ({ [WRITTEN]: data, read } as unknown as T);
}

function sayEach<T>(data: unknown, read: Record<string, T> | undefined, form?: (read: NonNullable<T>) => unknown): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(isMapping(data) ? data : {})) {
    const said = isSafeKey(key) ? say<T | undefined>(value, own(read, key), form) : undefined;
    if (said !== undefined) out[key] = said;
  }
  return out;
}

function sayView(data: Record<string, unknown>, view: BaseViewConfig): BaseViewConfig {
  const written = viewConfigToYamlData(view);
  const out: Record<string, unknown> = { ...view };
  delete out.summaries;
  const summaries = sayEach(data.summaries, view.summaries);
  if (Object.keys(summaries).length > 0) out.summaries = summaries;
  for (const [key, value] of Object.entries(data)) {
    if (!isSafeKey(key) || key === "name" || key === "type" || key === "summaries" || own(view.extra, key) !== undefined) continue;
    const said = say(value, (view as unknown as Record<string, unknown>)[key], () => written[key]);
    if (said !== undefined) out[key] = said;
  }
  return out as unknown as BaseViewConfig;
}

const isSection = (value: unknown): boolean => value === null || value === undefined || isMapping(value);
const isViewData = (view: unknown): boolean => isMapping(view) && isSection(view.summaries) && [view.name, view.type].every((value) => value === undefined || typeof value !== "object");

export function saidBase(raw: string, spec: BaseDocumentSpec): BaseDocumentSpec | null {
  const document = parseDocument(baseView(raw));
  let aliased = false;
  visit(document, {
    Alias: () => {
      aliased = true;
      return visit.BREAK;
    },
  });
  const root: unknown = aliased ? null : ((document.toJS() as unknown) ?? {});
  if (!isMapping(root)) return null;
  const views: unknown = root.views ?? [];
  if (![root.formulas, root.properties, root.summaries].every(isSection) || !Array.isArray(views) || !views.every(isViewData)) return null;
  return {
    ...spec,
    filters: say(root.filters, spec.filters, filterNodeToYamlData),
    formulas: sayEach(root.formulas, spec.formulas),
    properties: sayEach(root.properties, spec.properties, ({ extra, ...known }) => ({ ...extra, ...known })),
    summaries: sayEach(root.summaries, spec.summaries),
    views: spec.views.map((view, index) => sayView(views[index] as Record<string, unknown>, view)),
  };
}

function asRead(value: unknown, there: unknown): unknown {
  if (Array.isArray(value)) return (value as unknown[]).map((item, index) => asRead(item, (there as unknown[] | undefined)?.[index]));
  if (!isMapping(value)) return value;
  if (Object.prototype.hasOwnProperty.call(value, WRITTEN)) return there ?? value.read;
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, inner]) => [key, asRead(inner, isMapping(there) ? own(there, key) : undefined)] as const)
      .filter(([, inner]) => inner !== undefined),
  );
}

export const readBase = (said: BaseDocumentSpec, there?: unknown): BaseDocumentSpec => asRead(said, there) as BaseDocumentSpec;

export function saidLeaves(said: BaseDocumentSpec): Array<[BaseSaidPath, unknown]> {
  const under = (at: BaseSaidPath, values: object | undefined): Array<[BaseSaidPath, unknown]> =>
    Object.entries(values ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [[...at, key], value]);
  return [
    ...under([], { filters: said.filters, ...said.extra }),
    ...under(["formulas"], said.formulas),
    ...under(["properties"], said.properties),
    ...under(["summaries"], said.summaries),
    ...said.views.flatMap((view, index) => [
      ...under(["views", index], { ...view, ...view.extra, name: undefined, type: undefined, summaries: undefined, extra: undefined }),
      ...under(["views", index, "summaries"], view.summaries),
    ]),
  ];
}
