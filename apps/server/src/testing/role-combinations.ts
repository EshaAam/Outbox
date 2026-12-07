import { ROLES, type Role } from '../config/config.js';

/** All 7 non-empty subsets of the three roles, in canonical order. */
export function allRoleCombinations(): Role[][] {
  const combos: Role[][] = [];
  for (let mask = 1; mask < 1 << ROLES.length; mask++) {
    combos.push(ROLES.filter((_, i) => (mask & (1 << i)) !== 0));
  }
  return combos;
}
