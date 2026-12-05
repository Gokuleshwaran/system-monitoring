// Redaction applied to every log line before it is written (E4-4). The implementation is shared with the API
// (`@smd/shared-types`), so that the two cannot drift apart (CLAUDE.md section 8).
export { redactText, redactValue } from '@smd/shared-types';
