import { parseYaml } from "obsidian";
import { type ParsedBase, sameBaseTextWith } from "../shared/review-flow";

const MAX_ALIAS_EXPANSIONS = 100;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isEmptyYaml(clean: string): boolean {
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) return false;
  }
  return true;
}

function normalizeParsed(root: Record<string, unknown>): Record<string, unknown> | null {
  const seen = new WeakSet<object>();
  const weight = new WeakMap<object, number>();
  const inStack = new WeakSet<object>();
  const normalized = new WeakMap<object, unknown>();
  let aliasExpansions = 0;

  const walk = (node: unknown): unknown => {
    if (node instanceof Date) return Number.isNaN(node.getTime()) ? null : node.toISOString();
    if (node === null || typeof node !== "object") return node;
    if (seen.has(node)) {
      if (inStack.has(node)) {
        aliasExpansions = MAX_ALIAS_EXPANSIONS + 1;
        return null;
      }
      aliasExpansions += weight.get(node) ?? 1;
      if (aliasExpansions > MAX_ALIAS_EXPANSIONS) return null;
      return normalized.get(node);
    }
    seen.add(node);
    inStack.add(node);
    let subWeight = 1;
    let out: unknown;
    if (Array.isArray(node)) {
      const list: readonly unknown[] = node;
      const items: unknown[] = [];
      for (const item of list) {
        const next = walk(item);
        if (aliasExpansions > MAX_ALIAS_EXPANSIONS) return null;
        items.push(next);
        if (item !== null && typeof item === "object" && !(item instanceof Date)) {
          subWeight = Math.min(MAX_ALIAS_EXPANSIONS + 1, subWeight + (weight.get(item) ?? 1));
        }
      }
      out = items;
    } else if (isPlainObject(node)) {
      const obj: Record<string, unknown> = {};
      for (const key of Object.keys(node)) {
        const val = node[key];
        const next = walk(val);
        if (aliasExpansions > MAX_ALIAS_EXPANSIONS) return null;
        Object.defineProperty(obj, key, { value: next, enumerable: true, writable: true, configurable: true });
        if (val !== null && typeof val === "object" && !(val instanceof Date)) {
          subWeight = Math.min(MAX_ALIAS_EXPANSIONS + 1, subWeight + (weight.get(val) ?? 1));
        }
      }
      out = obj;
    } else {
      out = node;
    }
    inStack.delete(node);
    weight.set(node, subWeight);
    normalized.set(node, out);
    return out;
  };

  const result = walk(root);
  if (aliasExpansions > MAX_ALIAS_EXPANSIONS || !isPlainObject(result)) return null;
  return result;
}

export function parseBaseWith(text: string, parse: (yaml: string) => unknown): ParsedBase {
  const clean = (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n?/g, "\n");
  if (isEmptyYaml(clean)) return { value: null };
  try {
    const parsed: unknown = parse(clean);
    if (!isPlainObject(parsed)) return null;
    const value = normalizeParsed(parsed);
    return value === null ? null : { value };
  } catch {
    return null;
  }
}

const parseBase = (text: string): ParsedBase => parseBaseWith(text, parseYaml);

export const isValidBaseYaml = (text: string): boolean => parseBase(text) !== null;

export const sameBaseText = (a: string, b: string): boolean => sameBaseTextWith(a, b, parseBase);
