import { EMPTY_BLOB_SHA1, EMPTY_BLOB_SHA256, gitBlobShaOfText } from "../changes/blob-sha";
import { BLANK_BASE_SHAS, BLANK_CANVAS_SHAS } from "./outbound-pass";

const TRIVIAL_BOILERPLATE_SHAS: ReadonlySet<string> = new Set([
  EMPTY_BLOB_SHA1,
  EMPTY_BLOB_SHA256,
  ...BLANK_CANVAS_SHAS,
  ...BLANK_BASE_SHAS,
  ...[
    "\n",
    "\r\n",
    '{"nodes": [], "edges": []}',
    '{"nodes": [], "edges": []}\n',
    '{\n  "nodes": [],\n  "edges": []\n}\n',
    '{\n  "nodes": [],\n  "edges": []\n}\r\n',
    '{\n\t"nodes": [],\n\t"edges": []\n}\n',
    '{\n\t"nodes": [],\n\t"edges": []\n}\r\n',
    '{\n\t"nodes":[],\n\t"edges":[]\n}',
    '{\n\t"nodes":[],\n\t"edges":[]\n}\n',
  ].flatMap((text) => [gitBlobShaOfText(text, "sha1"), gitBlobShaOfText(text, "sha256")]),
]);

export const isBoilerplateBlob = (blob: string | null, extra?: (sha: string) => boolean): boolean => blob === null || TRIVIAL_BOILERPLATE_SHAS.has(blob) || extra?.(blob) === true;
