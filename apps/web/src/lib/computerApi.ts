import type { ScarletApi } from "./api";
import { api, localApi } from "./client";

/**
 * Settings is always this computer's, also when it opens over a project on another one. The project keeps `api`, its
 * connection and all it has under way, and what a computer holds for every project (its settings, models, skills and
 * styles) is asked of `computerApi`: this computer while Settings is open, and the project's otherwise.
 */
let thisComputer = false;

export const computerApi = (): ScarletApi => thisComputer ? localApi() : api;
export const showsThisComputer = () => thisComputer;
/** Only `showThisComputer` (stores/computerScope.ts) sets it, with the lists that go with it. */
export const setThisComputer = (on: boolean) => { thisComputer = on; };

/** For a read on its way: whether the lists on screen are still those of the computer it asked. */
export function sameComputer() {
  const asked = thisComputer, client = api;
  return () => asked === thisComputer && client === api;
}
