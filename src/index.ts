// Module
export { EscalatedModule } from './escalated.module';

// Contracts
export { TicketSubject } from './contracts/ticket-subject.interface';

// Config
export {
  EscalatedModuleOptions,
  ESCALATED_OPTIONS,
  userKeyType,
  userIdColumn,
  userIdColumnType,
  UserId,
  UserKeyType,
} from './config';

// Entities
export * from './entities';
export {
  STATUS_CATEGORIES,
  StatusCategory,
  SYSTEM_STATUS_SLUGS,
  statusCategory,
  isSolvedStatus,
} from './entities/status-category';

// Services
export * from './services';

// DTOs
export * from './dto';

// Guards
export * from './guards';

// Events
export * from './events/escalated.events';

// MCP server (docs/mcp.md)
export { McpServer, MCP_PROTOCOL_VERSIONS, MCP_SERVER_NAME } from './mcp/mcp-server';
export {
  McpSettings,
  MCP_ENABLED,
  MCP_ALLOW_CUSTOMER_REPLIES,
  MCP_ALLOW_TICKET_UPDATES,
  MCP_TOKEN_NAME_PREFIX,
} from './mcp/mcp-settings';
export { McpTool, McpToolDeps, mcpTools } from './mcp/mcp-tools';
export type { McpCallContext } from './mcp/mcp-tools';
export { TicketPresenter } from './mcp/ticket-presenter';
export { JsonRpcError, ToolError } from './mcp/json-rpc';
export { McpEndpointGuard } from './mcp/mcp-endpoint.guard';

// Interceptors
export { AuditLogInterceptor, AuditAction } from './interceptors/audit-log.interceptor';

// i18n
export { EscalatedI18nModule, EscalatedI18nOptions, ChainedI18nLoader } from './i18n';

export {
  TicketAccess,
  TicketActor,
  AccountIdentity,
  AccountReference,
} from './config/ticket-access';
export { TicketAccessAndRouting1791918000000 } from './migrations/1791918000000-TicketAccessAndRouting';
export { WidgetTicketMetadata1792281600000 } from './migrations/1792281600000-WidgetTicketMetadata';
export { WidgetChatVisitorToken1792368000000 } from './migrations/1792368000000-WidgetChatVisitorToken';
export { SlaBreachFlags1792454400000 } from './migrations/1792454400000-SlaBreachFlags';
export { SlaWarningFlags1792540800000 } from './migrations/1792540800000-SlaWarningFlags';
export { VerifiedGuestAccess1792627200000 } from './migrations/1792627200000-VerifiedGuestAccess';
export { EscalationRuleContract1792713600000 } from './migrations/1792713600000-EscalationRuleContract';
export { BusinessSchedulePrecedence1792800000000 } from './migrations/1792800000000-BusinessSchedulePrecedence';
export { TicketStatusCategories1792886400000 } from './migrations/1792886400000-TicketStatusCategories';
export { CustomFieldsAndObjects1792972800000 } from './migrations/1792972800000-CustomFieldsAndObjects';
export { ImportJobs1793059200000 } from './migrations/1793059200000-ImportJobs';
export { HashApiTokens1793145600000 } from './migrations/1793145600000-HashApiTokens';
export { ChatVisitorTokenExpiry1793232000000 } from './migrations/1793232000000-ChatVisitorTokenExpiry';
export { Plugins1793318400000 } from './migrations/1793318400000-Plugins';
export { RolesAndPermissions1793404800000 } from './migrations/1793404800000-RolesAndPermissions';
export { TwoFactor1793491200000 } from './migrations/1793491200000-TwoFactor';
export { SsoMessageIds1793577600000 } from './migrations/1793577600000-SsoMessageIds';
export { AgentPanelData1793664000000 } from './migrations/1793664000000-AgentPanelData';
export { AiAssist1793750400000 } from './migrations/1793750400000-AiAssist';
export { McpServer1793836800000 } from './migrations/1793836800000-McpServer';
export { InboundDeliveryKey1793923200000 } from './migrations/1793923200000-InboundDeliveryKey';
export { ExtensionConsent1794009600000 } from './migrations/1794009600000-ExtensionConsent';
export * from './access';
export * from './events/event-names';

// Setup check
export { EscalatedSetupCheck, SetupProblem, setupProblems } from './config/setup-check';
export { missingUserMessage } from './config/request-user';

// Recurring jobs
export { EscalatedSchedulerService } from './scheduling/escalated-scheduler.service';
export {
  SchedulerHeartbeatService,
  SchedulerStatus,
  SCHEDULED_JOBS,
  SCHEDULER_HEARTBEAT_SETTING,
  SCHEDULER_STALE_AFTER_MINUTES,
} from './scheduling/scheduler-heartbeat.service';

// Widget embedding
export { WidgetCorsMiddleware } from './middleware/widget-cors.middleware';
export { WIDGET_EMBED_ORIGIN, embedOrigin } from './config/widget-embed';

// Screens (ui.enabled)
export {
  EscalatedUiHostUser,
  EscalatedUiOptions,
  EscalatedUiRoleChange,
  EscalatedUiUser,
  EscalatedUiUserPage,
  EscalatedUiUserQuery,
  InertiaPageObject,
} from './ui/ui-options';
export { InertiaPage, InertiaRedirect, inertia, redirect, back } from './ui/inertia';
export { EscalatedUi, InertiaInterceptor, InertiaReplyFilter } from './ui/inertia.interceptor';
export { InertiaErrorFilter, ERROR_PAGE_MESSAGES } from './ui/inertia-error-page';
export { defaultRootView, escapeHtml, ROUTE_HELPER, scriptJson } from './ui/root-view';
export { escalatedRoutes } from './ui/routes';

// Embedding the admin in the host's own admin panel (optional; docs/embedding-admin.md)
export {
  embedAdmin,
  embedFrameAncestors,
  frameAncestorsDirective,
  isEmbeddedRequest,
  resolveEmbed,
  type EscalatedEmbedGuard,
  type EscalatedEmbedMiddleware,
  type EscalatedEmbedMode,
  type EscalatedEmbedOptions,
  type ResolvedEmbed,
} from './ui/embed';
export {
  adminNavigation,
  EscalatedAdminNavigation,
  ADMIN_NAVIGATION_ITEMS,
  type EscalatedNavigationItem,
} from './ui/admin-navigation';

// Plugins
export * from './plugins/plugin-definition';
export {
  PluginRegistry,
  PluginListing,
  PLUGIN_LIFECYCLE_ACTIONS,
} from './plugins/plugin-registry.service';
export { PluginStoreService } from './plugins/plugin-store.service';
