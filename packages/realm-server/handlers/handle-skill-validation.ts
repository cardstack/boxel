import { SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  SkillValidation,
  ValidateSkillsInput,
} from '../realm-procedures/procedures/validate-skills.ts';

// `GET /_skill-validation?realm=…[&refresh=true]`: the codec `serve` runs
// `validateSkills` with, once `monitoringAuthorization` has identified the
// monitor. It hands the work the query as sent, and answers the result as a
// JSON:API resource named by the realm.
export const skillValidationCodec: ServeCodec<
  ValidateSkillsInput,
  SkillValidation,
  ServiceRequester
> = {
  target: serverTarget,
  input: async (ctxt) => ({
    realm: ctxt.URL.searchParams.get('realm') ?? undefined,
    refresh: ctxt.URL.searchParams.get('refresh') === 'true',
  }),
  async encode(ctxt, { realm, attributes, ageSeconds }) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'skill-validation',
            id: realm,
            attributes: { ...attributes, ageSeconds },
          },
        }),
        {
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
};
