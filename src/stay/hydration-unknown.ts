export interface HydrationUnknown {
  readonly unknown: true;
}

export const HYDRATION_UNKNOWN: HydrationUnknown = Object.freeze({ unknown: true as const });

export const isHydrationUnknown = (value: ReadonlySet<string> | HydrationUnknown): value is HydrationUnknown => !(value instanceof Set);
