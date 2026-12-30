// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * doc 域公共出口（`@openliri/office/doc`）。
 *
 * 生命周期（DocModule）、HTTP handlers、workflow seam 注册与 CronJobStore 装配仍留 app。
 */

export {
  detectOfficeCLI,
  buildOfficeCLIMcpConfig,
  getVersionConstraint,
  resolveNativeBinary,
} from './detection/OfficeCLIDetector';
export { parseOfficeCLIError } from './detection/OfficeCLIErrorParser';
export {
  registerOfficeCLIInstallPrompt,
  registerOAuth2SetupPrompt,
  registerVersionMismatchPrompt,
} from './detection/elicitationPrompts';

export { MCPRequestQueue } from './concurrency/MCPRequestQueue';
export { ExecutionGuardian } from './execution/ExecutionGuardian';

export { docMetrics } from './observability/OfficeMetrics';
export { OfficeAuditLogger } from './audit/OfficeAuditLogger';
export { DocChannelHandler } from './channel/DocChannelHandler';
export { DocOrchestrator } from './orchestration/DocOrchestrator';
export { DocumentGraph } from './document/DocumentGraph';
export {
  DocLifecycleService,
  shouldReconnectOfficeCli,
} from './DocLifecycleService';

export { TemplateEngine, BUILTIN_TEMPLATES } from './template/TemplateEngine';
export { TemplateMarketplace } from './template/TemplateMarketplace';
export { RemoteTemplateRegistry } from './template/RemoteTemplateRegistry';
export type {
  RemoteTemplateEntry,
  RemoteTemplateManifest,
  RemoteTemplateSummary,
  RemoteTemplateListResult,
  RemoteTemplateRegistryOptions,
} from './template/RemoteTemplateRegistry';

export {
  buildDocumentPreview,
  buildEmailConfirmation,
  buildCalendarCard,
} from './types/messageContent';
export { renderDocumentPreview } from './types/components';

export type {
  OfficeCLIInfo,
  OfficeCLIVersionConstraint,
  DocCapabilityReport,
  DocModuleStatus,
  MCPRequestType,
  MCPRequest,
  MCPResponse,
  DocumentNode,
  AuditEntry,
} from './types';

export type {
  DocFormat,
  DocOutlineNode,
  DocOutline,
  FilledOutline,
  OutlinePatch,
  PptRefineConfig,
  ImagePlaceholder,
} from './types/outline';
export { DEFAULT_PPT_CONFIG, validatePptConfig } from './types/outline';

export type { DocumentPreviewProps } from './types/components';
export type {
  DocumentPreviewData,
  EmailConfirmationData,
  CalendarCardData,
} from './types/messageContent';

export {
  buildOutline,
  fillContent,
  generateImages,
  compose,
  diffOutline,
  DocWorkflowProgressEmitter,
} from './workflow/DocWorkflow';
export type {
  BuildOutlineInput,
  FillContentOptions,
  GenerateImagesOptions,
  ComposeResult,
  RunDocWorkflowOptions,
  DocWorkflowProgressCallback,
} from './workflow/DocWorkflow';
export type {
  DocWorkflowProgressData,
  DocWorkflowStage,
  DocWorkflowStageStatus,
  DocWorkflowStageData,
  DocWorkflowNodeProgress,
} from './types/outline';
export {
  refineNode,
  refineOutline,
  refineTitle,
  refineBullets,
} from './workflow/PptRefiner';
export type { RefineResult, RefineViolation } from './workflow/PptRefiner';

export {
  parsePlaceholders,
  replacePlaceholders,
  deduplicatePlaceholders,
  buildPlaceholderText,
  generatePlaceholderId,
} from './placeholder/PlaceholderResolver';

export {
  DOC_PIPELINE_WORKFLOW,
  DOC_PROVIDER_ID,
  DocWorkflowProvider,
} from './workflow/DocWorkflowProvider';
export type { DocPipelineParams } from './workflow/DocWorkflowProvider';
export {
  DOC_ORCHESTRATOR_PROVIDER_ID,
  DocOrchestratorProvider,
} from './orchestration/DocOrchestratorProvider';
export { createDocPipelineTool } from './pipeline/DocPipelineTool';

export { recordSentMail, getSentMails } from './officeSentRecorder';
export type { SentMailEntry } from './officeSentRecorder';
