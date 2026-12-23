export const BRIDGE_CLIENT_FLOOR = 0xf0000000;

export const BASE_FILL_FLOOR = 2 ** 32;

export const isBaseFillClient = (client: number): boolean => client >= BASE_FILL_FLOOR;

export function personClientId(random: () => number = Math.random): number {
  return 1 + Math.floor(random() * (BRIDGE_CLIENT_FLOOR - 1));
}
