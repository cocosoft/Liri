/** 实现下沉到 infra，供 app 与 tool-agent 共用同一判据（避免双份漂移）。 */
export {
  resolveModelRoutingFailure,
  type ModelRoutingFailure,
} from '@openliri/infra/utils/aiContract/modelRoutingGuard';
