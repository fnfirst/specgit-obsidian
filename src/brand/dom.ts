export function isDomNode(value: unknown): value is Node {
  if (value === null || typeof value !== "object") return false;
  if (value instanceof Node) return true;
  const ctor = (value as { ownerDocument?: { defaultView?: { Node?: typeof Node } } }).ownerDocument?.defaultView?.Node;
  return typeof ctor === "function" && value instanceof ctor;
}

export function isHtmlElement(value: unknown): value is HTMLElement {
  if (value === null || typeof value !== "object") return false;
  if (value instanceof HTMLElement) return true;
  const ctor = (value as { ownerDocument?: { defaultView?: { HTMLElement?: typeof HTMLElement } } }).ownerDocument?.defaultView?.HTMLElement;
  return typeof ctor === "function" && value instanceof ctor;
}
