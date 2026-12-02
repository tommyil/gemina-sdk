// Full generated client surface (APIs, models, runtime).
export * from './generated';

// Hand-written convenience layer.
export { GeminaClient, GeminaChatConversation, DEFAULT_BASE_URL } from './helpers';
export type {
  ConversationOptions,
  DocumentSource,
  GeminaClientApis,
  GeminaClientOptions,
  IndexingWaitOptions,
  PollingOptions,
  ProcessDocumentOptions,
  SubmitDocumentOptions,
} from './helpers';
export {
  GeminaError,
  GeminaIndexingError,
  GeminaProcessingError,
  GeminaTimeoutError,
  GeminaWebhookVerificationError,
} from './errors';
export type { GeminaErrorResponse, GeminaIndexingReason, GeminaWebhookVerificationReason } from './errors';
export { unwrapWebhook, isExtractionCompleted, isWebhookTest } from './webhooks';
export type {
  ExtractionCompletedWebhookEvent,
  UnwrapWebhookOptions,
  WebhookEvent,
  WebhookHeaders,
  WebhookTestWebhookEvent,
} from './webhooks';
export { VERSION } from './version';
