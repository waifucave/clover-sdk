import { CONVERSATION_MODELS } from "./conversation.ts";
import { DECISION_MODELS } from "./decision.ts";
import { IMAGE_MODELS } from "./image.ts";
import { SPEECH_MODELS } from "./speech.ts";
import { VOICE_MODELS } from "./voice.ts";
import { specialtyFamilies, type SpecialtyFamily, type SpecialtyIdentity, type SpecialtyKind } from "./specialty.ts";

const lists = { decision: DECISION_MODELS, image: IMAGE_MODELS, voice: VOICE_MODELS, speech: SPEECH_MODELS, conversation: CONVERSATION_MODELS };
export type SpecialtyModel<K extends SpecialtyKind> = (typeof lists)[K][number];

/** Families in picker order for one kind, separate from the language model catalog. */
export function specialtyFamiliesOf(kind: SpecialtyKind): readonly SpecialtyFamily[] {
  return specialtyFamilies[kind];
}

/** Provider rows newest first, retaining catalog order for routes to the same model. */
export function specialtyModelsOfFamily<K extends SpecialtyKind>(kind: K, familyId: string): SpecialtyModel<K>[] {
  const ids = specialtyFamiliesOf(kind).find((f) => f.id === familyId)?.canonicalModelIds ?? [];
  const rows: readonly SpecialtyModel<K>[] = lists[kind];
  return rows.filter((m) => m.modelFamily === familyId)
    .sort((a, b) => ids.indexOf(a.canonicalModelId) - ids.indexOf(b.canonicalModelId));
}

/** Routes to the same model at other providers of this kind, in catalog order. */
export function specialtyAlternatives<K extends SpecialtyKind>(kind: K, model: Pick<SpecialtyIdentity, "canonicalModelId"> & { provider: string }): SpecialtyModel<K>[] {
  const rows: readonly SpecialtyModel<K>[] = lists[kind];
  return rows.filter((m) => m.canonicalModelId === model.canonicalModelId && m.provider !== model.provider);
}
