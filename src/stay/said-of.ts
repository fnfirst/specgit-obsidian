import { isBasePath } from "../mapping";
import { forBase } from "../shared/review-flow";
import type { StayPorts } from "./types";

export const saidOf = (ports: Pick<StayPorts, "liveBases">, path: string, words: string): string => forBase(words, ports.liveBases?.() === true && isBasePath(path));
