/**
 * doc 模块入口（app 装配面）
 *
 * 业务实现已迁至 `@openliri/office-doc`；本文件保留：
 * - `DocModule` 生命周期（依赖 app 的 ToolManager / WorkflowEngine / MCP 服务）
 * - HTTP handlers（依赖 app 的 auth / 运行时单例）
 * - 对包内公共 API 的转出（保持既有 `@modules/doc` 消费者不变）
 */

export { DocModule } from './DocModule';

export * from '@openliri/office-doc';

// HTTP API handlers
export {
  handleDocStatus,
  handleOfficeCLIStatus,
  handleOfficeCLIInstall,
  handleOfficeCLICancel,
  handleDocCapabilities,
  handleDocDetect,
  handleDocRemoteTemplatesList,
  handleDocRemoteTemplateInstall,
  handleDocRemoteTemplateUninstall,
  handleDocUndo,
  handleDocEdit,
  handleDocHistory,
  handleDocGraph,
  handleDocDownload,
  handleDocExport,
  handleDocPrint,
  handleDocCreate,
  handleDocRename,
  handleDocDelete,
  handleDocUpload,
  handleMailStatus,
  handleCalendarStatus,
  handleMailConfig,
  handleMailConfigRead,
  handleMailConfigDelete,
  handleMailSend,
  handleMailInbox,
  handleMailDetail,
  handleMailAttachmentDownload,
  handleMailSent,
  handleMailSearch,
  handleMailPatchRead,
  handleMailDelete,
  handleMailRefresh,
  handleCalendarList,
  handleCalendarAdd,
  handleCalendarUpdate,
  handleCalendarDelete,
  handleCalendarExport,
  handleCalendarMerged,
  handleCalendarUpdateStatus,
  handleCalendarBatchStatus,
  handleCalendarOverdueCheck,
} from './api/officeHandlers';

export {
  handleDocEditSessionCreate,
  handleDocEditSessionGet,
  handleDocEditSessionFormFields,
  handleDocEditSessionOverlays,
  handleDocEditSessionRebase,
  handleDocPdfFormFieldsByPath,
  handleDocEditSessionApplyOperation,
  handleDocEditSessionUndo,
  handleDocEditSessionRedo,
  handleDocEditSessionCommit,
  handleDocEditSessionDiscard,
} from './api/officeEditSessionHandlers';
