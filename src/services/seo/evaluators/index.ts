import { Evaluator } from './types';
import { technicalEvaluators } from './technical';
import { onPageEvaluators } from './onpage';
import { htmlEvaluators, contentEvaluators, linkEvaluators } from './htmlMeta';
import { mediaEvaluators } from './media';
import { schemaEvaluators } from './schema';

export * from './types';

/** ruleKey → the function that decides it. Manual rules and aliases have no entry of their own (aliases reuse their primary's). */
export const EVALUATORS: Record<string, Evaluator> = {
  ...technicalEvaluators,
  ...onPageEvaluators,
  ...htmlEvaluators,
  ...contentEvaluators,
  ...mediaEvaluators,
  ...linkEvaluators,
  ...schemaEvaluators,
};
