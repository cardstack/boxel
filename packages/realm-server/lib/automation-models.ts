import {
  param,
  query,
  separatedByCommas,
  type DBAdapter,
  type Expression,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  AUTOMATION_MODELS_SYSTEM_CARD,
  DEFAULT_RESOLVE_MODEL,
} from '@cardstack/runtime-common/automation-resolve-models';

// Whether an automation run's AI request may go to `model`: the default
// `realm.resolve` model, or a model the AI assistant offers, which is a
// model configuration the default system card lists. The list is read from
// the index on each request, so a model added to or dropped from the system
// card takes effect once the card is indexed.
export type AutomationModelCheck =
  | { ok: true }
  | { ok: false; status: 422 | 503; message: string };

export async function checkAutomationModel(
  dbAdapter: DBAdapter,
  virtualNetwork: VirtualNetwork,
  model: string,
): Promise<AutomationModelCheck> {
  if (model === DEFAULT_RESOLVE_MODEL) {
    return { ok: true };
  }
  let models = await automationModels(dbAdapter, virtualNetwork);
  if (!models) {
    return {
      ok: false,
      status: 503,
      message: `The realm server can't read the AI assistant's list of models, so an automation run can ask only ${DEFAULT_RESOLVE_MODEL}`,
    };
  }
  if (models.has(model)) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 422,
    message: `An automation run can't ask the model ${model}: realm.resolve asks ${DEFAULT_RESOLVE_MODEL} or a model the AI assistant offers (${[...models].sort().join(', ')})`,
  };
}

// The model ids of the model configurations the default system card links
// to, as its default and in its list, or undefined when the card isn't
// indexed on this server.
export async function automationModels(
  dbAdapter: DBAdapter,
  virtualNetwork: VirtualNetwork,
): Promise<Set<string> | undefined> {
  let cardURL: string;
  try {
    cardURL = virtualNetwork.toURL(AUTOMATION_MODELS_SYSTEM_CARD).href;
  } catch {
    return undefined;
  }
  let [card] = await query(dbAdapter, [
    "SELECT pristine_doc FROM boxel_index WHERE type = 'instance' AND is_deleted IS NOT TRUE AND file_alias =",
    param(cardURL),
  ]);
  if (!card) {
    return undefined;
  }
  let relationships = docOf(card.pristine_doc)?.relationships ?? {};
  let configurationURLs = new Set<string>();
  for (let [field, relationship] of Object.entries(relationships)) {
    if (
      field !== 'defaultModelConfiguration' &&
      !/^modelConfigurations\.\d+$/.test(field)
    ) {
      continue;
    }
    let link = record(relationship);
    let self = record(link.links).self ?? record(link.data).id;
    if (typeof self !== 'string' || !self) {
      continue;
    }
    try {
      configurationURLs.add(virtualNetwork.resolveURL(self, cardURL).href);
    } catch {
      // A link that names no realm this server knows lists no model here.
    }
  }
  let models = new Set<string>();
  if (configurationURLs.size === 0) {
    return models;
  }
  let rows = await query(dbAdapter, [
    "SELECT pristine_doc FROM boxel_index WHERE type = 'instance' AND is_deleted IS NOT TRUE AND file_alias IN (",
    ...separatedByCommas([...configurationURLs].map((url) => [param(url)])),
    ')',
  ] as Expression);
  for (let row of rows) {
    let modelId = docOf(row.pristine_doc)?.attributes?.modelId;
    if (typeof modelId === 'string' && modelId) {
      models.add(modelId);
    }
  }
  return models;
}

function docOf(value: unknown):
  | {
      attributes?: Record<string, unknown>;
      relationships?: Record<string, unknown>;
    }
  | undefined {
  let doc = typeof value === 'string' ? JSON.parse(value) : value;
  return doc && typeof doc === 'object' ? doc : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
