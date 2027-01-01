import { taskModelRevision, type ServerSettings } from "@scarlet/shared";
import type { ScarletApi } from "./api";
import { computerApi } from "./computerApi";
import { trackSave } from "./pendingSaves";

// The engine applies patches in arrival order. In particular, tuning a model just after
// picking it sends two complete choices. Keep that order even across a Settings remount.
const writes = new WeakMap<ScarletApi, { pending?: ReturnType<ScarletApi["updateSettings"]> }>();

// Seed newly opened cards from the last confirmed settings for this engine. Every card
// still refreshes on entry. Never show an earlier choice while a save is in flight.
type SettingsRead = Awaited<ReturnType<ScarletApi["settings"]>>;
const snapshots = new WeakMap<ScarletApi, SettingsRead>();
export function lastSettings(client = computerApi()) {
  return writes.get(client)?.pending ? undefined : snapshots.get(client);
}

export function saveSettings(
  patch: (Partial<ServerSettings> & { initialProjectModel?: ServerSettings["defaultProjectModel"] }) | ((settings: ServerSettings) => Partial<ServerSettings>),
  client = computerApi(),
) {
  const prior = writes.get(client)?.pending;
  const send = () => typeof patch === "function"
    ? client.settings().then(({ settings }) => {
      const change = patch(settings);
      // A linked edit can land between the read and the write of a whole list.
      return change.taskModels || change.taskModelConfigurations
        ? client.updateSettings(change, taskModelRevision(settings))
        : client.updateSettings(change);
    })
    : client.updateSettings(patch);
  const save = trackSave(prior ? prior.then(send, send) : send());
  const revision = { pending: save };
  writes.set(client, revision);
  const clear = () => { if (writes.get(client) === revision) writes.set(client, {}); };
  void save.then(({ settings }) => {
    snapshots.set(client, { ...snapshots.get(client), settings });
    clear();
  }, clear);
  return save;
}

/** A card reopened during a save, or a slow refresh overtaken by one, must show the saved choice. */
export async function readSettings(client = computerApi()) {
  for (;;) {
    const revision = writes.get(client);
    if (revision?.pending) {
      await revision.pending.catch(() => undefined);
      continue;
    }
    const result = await client.settings();
    if (revision === writes.get(client)) {
      snapshots.set(client, result);
      return result;
    }
  }
}
