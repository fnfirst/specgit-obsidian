export interface PropertyCase {
  name: string;
  base: string;
  mine: string;
  theirs: string;
  merged: string;
  asks: ReadonlyArray<{ property: string; mine: string; theirs: string }>;
}

const note = (properties: string[], ...body: string[]): string => `---\n${properties.join("\n")}\n---\n\n${(body.length > 0 ? body : ["Body."]).join("\n\n")}\n`;

export const PROPERTY_CASES: readonly PropertyCase[] = [
  {
    name: "two properties next to each other, one each",
    base: note(["status: draft", "due: 2026-01-01"]),
    mine: note(["status: done", "due: 2026-01-01"]),
    theirs: note(["status: draft", "due: 2026-02-01"]),
    merged: note(["status: done", "due: 2026-02-01"]),
    asks: [],
  },
  {
    name: "quotes and comments stay with the side that did not change the property",
    base: note(["# plan", 'title: "Launch"', "status: draft # stage", "owner: 'sam'"]),
    mine: note(["# plan", 'title: "Launch"', "status: review # stage", "owner: 'sam'"]),
    theirs: note(["# plan", 'title: "Launch plan"', "status: draft # stage", "owner: 'sam'"]),
    merged: note(["# plan", 'title: "Launch plan"', "status: review # stage", "owner: 'sam'"]),
    asks: [],
  },
  {
    name: "one adds a property and the other removes one",
    base: note(["status: draft", "owner: sam"]),
    mine: note(["status: draft", "owner: sam", "due: 2026-01-01"]),
    theirs: note(["status: draft"]),
    merged: note(["status: draft", "due: 2026-01-01"]),
    asks: [],
  },
  {
    name: "a property and a paragraph each",
    base: note(["status: draft", "due: 2026-01-01"], "First passage.", "Middle passage.", "Last passage."),
    mine: note(["status: done", "due: 2026-01-01"], "First passage, mine.", "Middle passage.", "Last passage."),
    theirs: note(["status: draft", "due: 2026-02-01"], "First passage.", "Middle passage.", "Last passage, theirs."),
    merged: note(["status: done", "due: 2026-02-01"], "First passage, mine.", "Middle passage.", "Last passage, theirs."),
    asks: [],
  },
  {
    name: "a number written with other digits is a change",
    base: note(["version: 1.1", "owner: sam"]),
    mine: note(["version: 1.10", "owner: sam"]),
    theirs: note(["version: 1.1", "owner: kim"]),
    merged: note(["version: 1.10", "owner: kim"]),
    asks: [],
  },
  {
    name: "the same property, two values",
    base: note(["status: draft", "due: 2026-01-01"]),
    mine: note(["status: done", "due: 2026-01-01"]),
    theirs: note(["status: blocked", "due: 2026-01-01"]),
    merged: note(["status: done", "due: 2026-01-01"]),
    asks: [{ property: "status", mine: "status: done", theirs: "status: blocked" }],
  },
  {
    name: "the same property among others that merge",
    base: note(["owner: sam", "status: draft", "due: 2026-01-01"]),
    mine: note(["owner: kim", "status: done", "due: 2026-01-01"]),
    theirs: note(["owner: sam", "status: blocked", "due: 2026-02-01"]),
    merged: note(["owner: kim", "status: done", "due: 2026-02-01"]),
    asks: [{ property: "status", mine: "status: done", theirs: "status: blocked" }],
  },
  {
    name: "removed on one side and changed on the other",
    base: note(["owner: sam", "status: draft"]),
    mine: note(["owner: sam"]),
    theirs: note(["owner: sam", "status: blocked"]),
    merged: note(["owner: sam"]),
    asks: [{ property: "status", mine: "", theirs: "status: blocked" }],
  },
  {
    name: "two properties changed two ways",
    base: note(["status: draft", "owner: sam", "due: 2026-01-01"]),
    mine: note(["status: done", "owner: sam", "due: 2026-03-01"]),
    theirs: note(["status: blocked", "owner: sam", "due: 2026-02-01"]),
    merged: note(["status: done", "owner: sam", "due: 2026-03-01"]),
    asks: [
      { property: "status", mine: "status: done", theirs: "status: blocked" },
      { property: "due", mine: "due: 2026-03-01", theirs: "due: 2026-02-01" },
    ],
  },
];
