import {
  DynamicModule,
  Inject,
  MiddlewareConsumer,
  Module,
  NestModule,
  Optional,
  Provider,
  RequestMethod,
  Type,
} from '@nestjs/common';
import { TypeOrmModule, getDataSourceToken } from '@nestjs/typeorm';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { DataSource } from 'typeorm';
import {
  TicketAccess,
  TicketAccessInterceptor,
  validateTicketAccess,
} from './config/ticket-access';
import { ScheduleModule } from '@nestjs/schedule';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { MailerModule } from '@nestjs-modules/mailer';

import {
  EscalatedModuleOptions,
  ESCALATED_OPTIONS,
  ESCALATED_THROTTLER_STORAGE,
  defaultOptions,
} from './config/escalated.config';
import { escalatedRepositoryProviders } from './config/connection';
import { guestRoutesEnabled, widgetRoutesEnabled } from './config/route-switches';
import { EscalatedI18nModule } from './i18n';
import { NewsletterModule } from './services/newsletter/newsletter.module';

// Entities
import {
  Ticket,
  TicketStatus,
  Reply,
  Attachment,
  TicketActivity,
  Tag,
  Department,
  TicketLink,
  TicketSubjectLink,
  TicketFollower,
  SatisfactionRating,
  SlaPolicy,
  EscalationRule,
  RuleExecution,
  BusinessSchedule,
  Holiday,
  AgentProfile,
  AgentCapacity,
  Skill,
  AgentSkill,
  CannedResponse,
  Macro,
  SideConversation,
  SideConversationReply,
  Role,
  Permission,
  ApiToken,
  ExtensionCode,
  Webhook,
  WebhookDelivery,
  AuditLog,
  CustomField,
  CustomFieldValue,
  CustomObject,
  CustomObjectRecord,
  EscalatedSettings,
  SavedView,
  KbCategory,
  KbArticle,
  ChatSession,
  ChatRoutingRule,
  Contact,
  GuestVerification,
  TwoFactor,
  SsoMessageId,
  Workflow,
  WorkflowLog,
  InboundEmail,
  Automation,
  ImportJob,
  ImportSourceMap,
  EscalatedPlugin,
  PluginStoreRecord,
  TicketRead,
  CustomerPresence,
  AgentNotification,
} from './entities';

// Services
import {
  TicketService,
  ReplyService,
  SlaService,
  EscalationService,
  RuleFireLog,
  ReportingService,
  MacroService,
  CannedResponseService,
  CustomFieldService,
  CustomObjectService,
  KnowledgeBaseService,
  WebhookService,
  AgentService,
  RoleService,
  ApiTokenService,
  SideConversationService,
  SatisfactionRatingService,
  TwoFactorService,
  ImportService,
  ImportJobService,
  SavedViewService,
  SettingsService,
  DataRetentionService,
  TicketLinkService,
  TicketSubjectService,
  AuditLogService,
  DepartmentService,
  TagService,
  SkillService,
  BusinessScheduleService,
  ChatSessionService,
  ChatRoutingService,
  AttachmentService,
  ContactService,
  WorkflowEngineService,
  WorkflowExecutorService,
  WorkflowRunnerService,
  WorkflowAdminService,
  GuestAccessService,
  GuestTicketsService,
  MobileGuestTicketsService,
  EmailService,
  TicketMailRecipients,
  InboundEmailSettings,
  AgentReplyAddresses,
  InboundReplyReopener,
  AgentEmailReplyService,
  PostmarkInboundParser,
  MailgunInboundParser,
  SESInboundParser,
  SnsSignatureVerifier,
  InboundRouterService,
  AutomationService,
  WidgetOriginsService,
} from './services';

import {
  WorkflowListener,
  EmailListener,
  TicketMailListener,
  RecordCustomActionInternalNoteListener,
} from './listeners';
import { TicketActionRegistry } from './services/ticket-action-registry.service';
import { InboundEmailController } from './controllers/inbound-email.controller';
import { StaffApiGuard, ValidateTokenGuard } from './guards/staff-api.guard';
import { StaffApiController } from './controllers/api/staff.controller';
import { ApiAuthController } from './controllers/api/auth.controller';
import {
  ExtensionApiController,
  ExtensionConsentController,
} from './controllers/browser-extensions.controller';
import { MobileGuestController } from './controllers/api/mobile-guest.controller';
import { InboundWebhookSignatureGuard } from './guards/inbound-webhook-signature.guard';

// Controllers
import { AgentTicketController } from './controllers/agent/ticket.controller';
import { AgentMacroController } from './controllers/agent/macro.controller';
import { AgentSideConversationController } from './controllers/agent/side-conversation.controller';
import { AgentSavedViewController } from './controllers/agent/saved-view.controller';
import { AgentTicketLinkController } from './controllers/agent/ticket-link.controller';
import { AgentTicketSubjectController } from './controllers/agent/ticket-subject.controller';
import { AdminSlaController } from './controllers/admin/sla.controller';
import { AdminAgentController } from './controllers/admin/agent.controller';
import { AdminSettingsController } from './controllers/admin/settings.controller';
import {
  AdminCustomFieldController,
  AdminCustomObjectController,
} from './controllers/admin/custom-field.controller';
import { AdminWebhookController } from './controllers/admin/webhook.controller';
import { AdminApiTokenController } from './controllers/admin/api-token.controller';
import { AdminImportController } from './controllers/admin/import.controller';
import { AdminMacroController } from './controllers/admin/macro.controller';
import { AdminWorkflowController } from './controllers/admin/workflow.controller';
import { GuestController } from './controllers/guest.controller';
import { AdminSkillController } from './controllers/admin/skill.controller';
import { AdminKnowledgeBaseController } from './controllers/admin/knowledge-base.controller';
import { TwoFactorController } from './controllers/two-factor.controller';
import { SsoController } from './controllers/sso.controller';
import { SsoSettingsController } from './controllers/admin/sso-settings.controller';
import { McpSettingsController } from './controllers/admin/mcp-settings.controller';
import { McpConnectionController } from './controllers/agent/mcp-connection.controller';
import { McpController } from './mcp/mcp.controller';
import { McpEndpointGuard } from './mcp/mcp-endpoint.guard';
import { McpServer } from './mcp/mcp-server';
import { McpSettings } from './mcp/mcp-settings';
import { McpToolDeps } from './mcp/mcp-tools';
import { TicketPresenter } from './mcp/ticket-presenter';
import { SsoService } from './services/sso.service';
import { SsoMessageIdsService } from './services/sso-message-ids.service';
import { TwoFactorGate, TwoFactorRedirectFilter } from './access/two-factor-gate';
import { AdminAutomationController } from './controllers/admin/automation.controller';
import { CustomerTicketController } from './controllers/customer/ticket.controller';
import { CustomerKnowledgeBaseController } from './controllers/customer/knowledge-base.controller';
import { WidgetController } from './controllers/widget/widget.controller';
import { AgentChatController } from './controllers/agent/chat.controller';
import { AgentPanelController } from './controllers/agent/agent-panel.controller';
import { TicketReadsService } from './services/ticket-reads.service';
import { CustomerPresenceService } from './services/customer-presence.service';
import { AgentStatusService } from './services/agent-status.service';
import {
  AGENT_NOTIFICATION_BROADCASTER,
  AgentNotificationsService,
} from './services/agent-notifications.service';
import { AgentNotificationsListener } from './listeners/agent-notifications.listener';
import { MentionService } from './services/mention.service';
import { AttachmentController } from './controllers/agent/attachment.controller';
import { WidgetChatController } from './controllers/widget/chat.controller';
import { WidgetScriptController } from './controllers/widget/widget-script.controller';

// Screens (ui.enabled)
import { uiEnabled } from './ui/ui-options';
import { UiDataService } from './ui/ui-data.service';
import { AiConnection } from './entities/ai-connection.entity';
import { AiRequest } from './entities/ai-request.entity';
import { AiSettings } from './services/ai/ai-settings';
import { AiSecrets } from './services/ai/ai-secrets';
import { AiHttpClient } from './services/ai/ai-http';
import { AiDrivers } from './services/ai/ai-drivers';
import { TicketContext } from './services/ai/ticket-context';
import { AiAssistService } from './services/ai/ai-assist.service';
import { AiAssistSettingsController } from './controllers/admin/ai-assist-settings.controller';
import { AgentAiAssistController } from './controllers/agent/ai-assist.controller';
import { AgentInboxService } from './ui/agent-inbox.service';
import { AgentUiController } from './ui/controllers/agent-ui.controller';
import { CustomerUiController } from './ui/controllers/customer-ui.controller';
import { AdminUiController } from './ui/controllers/admin-ui.controller';
import { AdminSettingsUiController } from './ui/controllers/admin-settings-ui.controller';
import { AdminTicketsUiController } from './ui/controllers/admin-tickets-ui.controller';
import { AdminConfigUiController } from './ui/controllers/admin-config-ui.controller';
import { AdminImportUiController } from './ui/controllers/admin-import-ui.controller';
import { AdminReportsUiController } from './ui/controllers/admin-reports-ui.controller';
import { AdminOperationsUiController } from './ui/controllers/admin-operations-ui.controller';
import { AdminReportExportController } from './controllers/admin/report-export.controller';
import {
  AdminKnowledgeBaseUiController,
  CustomerKnowledgeBaseUiController,
} from './ui/controllers/knowledge-base-ui.controller';
import { GuestUiController } from './ui/controllers/guest-ui.controller';
import { resolveEmbed } from './ui/embed';
import { mountControllers } from './ui/embed-routes';
import { mountAdminRoutes } from './ui/routes';
import { EscalatedAdminNavigation } from './ui/admin-navigation';
import { AdminPluginsUiController } from './ui/controllers/admin-plugins-ui.controller';
import {
  PluginHttpController,
  PluginEndpointCsrfGuard,
} from './controllers/plugin-http.controller';

// Plugins
import {
  PLUGIN_REGISTRY_PLUGINS,
  PluginRegistry,
  registerPlugins,
} from './plugins/plugin-registry.service';
import { PluginStoreService } from './plugins/plugin-store.service';
import { PLUGIN_REGISTRY } from './plugins/plugin-definition';
import { PluginDomainService } from './plugins/plugin-domain.service';
import { PluginEventsListener } from './plugins/plugin-events.listener';

// Middleware
import { WidgetCorsMiddleware, routesOf } from './middleware/widget-cors.middleware';
import { GuestPrivacyHeadersMiddleware } from './middleware/guest-privacy-headers.middleware';
import { EscalatedSessionMiddleware } from './access/escalated-session.middleware';

// Guards
import { ApiTokenGuard } from './guards/api-token.guard';
import { PermissionsGuard } from './guards/permissions.guard';
import { AccessControlService } from './access/access-control.service';
import { AccessFeatureGuard } from './access/access-feature.guard';
import { GuestAccessGuard } from './guards/guest-access.guard';
import { PublicSubmitThrottleGuard } from './guards/public-submit-throttle.guard';
import { GuestThrottleGuard } from './guards/guest-throttle.guard';
import { MobileGuestGrantGuard } from './guards/mobile-guest-grant.guard';

// Interceptors
import { AuditLogInterceptor } from './interceptors/audit-log.interceptor';

// Scheduling
import { EscalatedSchedulerService } from './scheduling/escalated-scheduler.service';
import { ImapPollService } from './scheduling/imap-poll.service';
import { SchedulerHeartbeatService } from './scheduling/scheduler-heartbeat.service';
import { EscalatedSetupCheck } from './config/setup-check';

// Gateway
import { EscalatedGateway } from './gateway/escalated.gateway';

const entities = [
  Ticket,
  TicketStatus,
  Reply,
  Attachment,
  TicketActivity,
  Tag,
  Department,
  TicketLink,
  TicketSubjectLink,
  TicketFollower,
  SatisfactionRating,
  SlaPolicy,
  EscalationRule,
  RuleExecution,
  BusinessSchedule,
  Holiday,
  AgentProfile,
  AgentCapacity,
  Skill,
  AgentSkill,
  CannedResponse,
  Macro,
  SideConversation,
  SideConversationReply,
  Role,
  Permission,
  ApiToken,
  ExtensionCode,
  Webhook,
  WebhookDelivery,
  AuditLog,
  CustomField,
  CustomFieldValue,
  CustomObject,
  CustomObjectRecord,
  EscalatedSettings,
  SavedView,
  KbCategory,
  KbArticle,
  ChatSession,
  ChatRoutingRule,
  Contact,
  GuestVerification,
  TwoFactor,
  SsoMessageId,
  Workflow,
  WorkflowLog,
  InboundEmail,
  Automation,
  ImportJob,
  ImportSourceMap,
  EscalatedPlugin,
  PluginStoreRecord,
  TicketRead,
  CustomerPresence,
  AgentNotification,
  AiConnection,
  AiRequest,
];

const services = [
  AccessControlService,
  SsoService,
  SsoMessageIdsService,
  TicketService,
  ReplyService,
  SlaService,
  EscalationService,
  RuleFireLog,
  ReportingService,
  MacroService,
  CannedResponseService,
  CustomFieldService,
  CustomObjectService,
  KnowledgeBaseService,
  TicketReadsService,
  CustomerPresenceService,
  AgentStatusService,
  AgentNotificationsService,
  MentionService,
  WebhookService,
  AgentService,
  RoleService,
  ApiTokenService,
  McpSettings,
  TicketPresenter,
  McpToolDeps,
  McpServer,
  McpEndpointGuard,
  SideConversationService,
  SatisfactionRatingService,
  TwoFactorService,
  ImportService,
  ImportJobService,
  SavedViewService,
  SettingsService,
  DataRetentionService,
  TicketLinkService,
  TicketSubjectService,
  AuditLogService,
  DepartmentService,
  TagService,
  SkillService,
  BusinessScheduleService,
  ChatSessionService,
  ChatRoutingService,
  AttachmentService,
  ContactService,
  WorkflowEngineService,
  WorkflowExecutorService,
  WorkflowRunnerService,
  WorkflowAdminService,
  GuestAccessService,
  GuestTicketsService,
  MobileGuestTicketsService,
  EmailService,
  TicketMailRecipients,
  InboundEmailSettings,
  AgentReplyAddresses,
  InboundReplyReopener,
  AgentEmailReplyService,
  PostmarkInboundParser,
  MailgunInboundParser,
  SESInboundParser,
  SnsSignatureVerifier,
  InboundRouterService,
  AutomationService,
  WidgetOriginsService,
  PluginStoreService,
  PluginDomainService,
  PluginRegistry,
  AiSettings,
  AiSecrets,
  AiHttpClient,
  AiDrivers,
  TicketContext,
  AiAssistService,
];

const controllers = [
  AgentTicketController,
  AgentMacroController,
  AgentSideConversationController,
  AgentSavedViewController,
  AgentTicketLinkController,
  AgentTicketSubjectController,
  AdminSlaController,
  AdminAgentController,
  AdminSettingsController,
  AdminCustomFieldController,
  AdminCustomObjectController,
  AdminWebhookController,
  AdminApiTokenController,
  AdminImportController,
  AdminMacroController,
  AdminSkillController,
  AdminKnowledgeBaseController,
  TwoFactorController,
  SsoController,
  SsoSettingsController,
  AiAssistSettingsController,
  AgentAiAssistController,
  McpSettingsController,
  McpConnectionController,
  McpController,
  AdminAutomationController,
  AdminWorkflowController,
  AdminReportExportController,
  CustomerTicketController,
  CustomerKnowledgeBaseController,
  WidgetController,
  GuestController,
  AgentChatController,
  AgentPanelController,
  WidgetChatController,
  WidgetScriptController,
  AttachmentController,
  InboundEmailController,
  ApiAuthController,
  StaffApiController,
  ExtensionApiController,
  MobileGuestController,
  PluginHttpController,
];

/** The admin controllers mounted under the embed prefix (empty while embedding is off). */
export const ESCALATED_EMBEDDED_CONTROLLERS = 'ESCALATED_EMBEDDED_CONTROLLERS';

@Module({})
export class EscalatedModule implements NestModule {
  constructor(
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options?: EscalatedModuleOptions,
    @Optional()
    @Inject(ESCALATED_EMBEDDED_CONTROLLERS)
    private readonly embeddedControllers: Type<unknown>[] = [],
  ) {}

  /**
   * CORS for embedding the widget on other sites, on every widget and widget
   * chat route (not on `embed.js`, which is public to every origin).
   */
  configure(consumer: MiddlewareConsumer): void {
    if (widgetRoutesEnabled(this.options)) {
      consumer
        .apply(WidgetCorsMiddleware)
        .forRoutes(...routesOf(WidgetController, WidgetChatController));
    }
    // Guest privacy headers on every mobile guest answer, guard refusals too.
    consumer.apply(GuestPrivacyHeadersMiddleware).forRoutes(...routesOf(MobileGuestController));
    // A session for two-factor and SSO when the host mounts none, and the SSO
    // session user as req.user (see EscalatedSessionMiddleware). It acts on
    // Escalated's paths only, and is inert while both are off or the host has
    // its own session. Mounted once (the "all" wildcard) rather than per
    // route, so it adds no route of its own.
    consumer.apply(EscalatedSessionMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
    // The host's middleware for the embedded admin (ui.embed.middleware), on
    // those routes only. Nothing is applied while embedding is off.
    const embed = resolveEmbed(this.options);
    if (embed?.middleware.length && this.embeddedControllers?.length) {
      consumer.apply(...embed.middleware).forRoutes(...this.embeddedControllers);
    }
  }

  static forRoot(options: EscalatedModuleOptions = {}): DynamicModule {
    const mergedOptions = { ...defaultOptions, ...options };
    validateTicketAccess(mergedOptions);

    const optionsProvider: Provider = {
      provide: ESCALATED_OPTIONS,
      useValue: mergedOptions,
    };

    // Build the ticket action registry from config at bootstrap, mirroring the
    // singleton registration used by the other host frameworks.
    // Plugins are validated at boot: a malformed one, or two sharing a slug,
    // fails here rather than on first use.
    const pluginsProvider: Provider = {
      provide: PLUGIN_REGISTRY_PLUGINS,
      useValue: registerPlugins(mergedOptions.plugins ?? []),
    };

    const ticketActionRegistryProvider: Provider = {
      provide: TicketActionRegistry,
      useFactory: (opts: EscalatedModuleOptions) => {
        const registry = new TicketActionRegistry();
        for (const action of opts.ticketActions?.actions ?? []) {
          registry.register(action);
        }
        return registry;
      },
      inject: [ESCALATED_OPTIONS],
    };

    const conditionalProviders: Provider[] = [];
    const conditionalControllers: any[] = [...controllers];

    // WebSocket gateway (opt-in)
    if (mergedOptions.enableWebsockets) {
      conditionalProviders.push(EscalatedGateway, {
        provide: AGENT_NOTIFICATION_BROADCASTER,
        useExisting: EscalatedGateway,
      });
    }

    // The shared screens' own routes (headless when off, the default).
    if (uiEnabled(mergedOptions)) {
      conditionalControllers.push(
        ExtensionConsentController,
        AgentUiController,
        CustomerUiController,
        AdminUiController,
        AdminSettingsUiController,
        AdminTicketsUiController,
        AdminConfigUiController,
        AdminImportUiController,
        AdminReportsUiController,
        AdminOperationsUiController,
        AdminKnowledgeBaseUiController,
        CustomerKnowledgeBaseUiController,
        GuestUiController,
        AdminPluginsUiController,
      );
    }

    // The optional public route groups are registered only while their
    // switch is on (both default on): `widget.enabled`, `guest.routesEnabled`.
    const switchedOff = new Set<unknown>([
      ...(widgetRoutesEnabled(mergedOptions)
        ? []
        : [WidgetController, WidgetChatController, WidgetScriptController]),
      ...(guestRoutesEnabled(mergedOptions) ? [] : [GuestController, GuestUiController]),
    ]);
    const registered = conditionalControllers.filter((c) => !switchedOff.has(c));

    // Embedding the admin in the host's admin panel (optional; ADR
    // 2026-11-05-embeddable-admin): the admin controllers move under the embed
    // prefix and the named routes follow. Off by default, when this is a no-op.
    const embed = resolveEmbed(mergedOptions);
    mountAdminRoutes(embed?.prefix ?? null);
    const mounted = mountControllers(registered, embed);

    return {
      module: EscalatedModule,
      imports: [
        // Registered against the host's chosen DataSource. Undefined is the
        // default one, so an unconfigured host is unchanged.
        TypeOrmModule.forFeature(entities, mergedOptions.connection),
        ScheduleModule.forRoot(),
        // Wildcards let WebhookService subscribe to `escalated.**`. Every event
        // name is dot-delimited and contains no `*`, so exact-name listeners
        // still match only their own event.
        EventEmitterModule.forRoot({ wildcard: true, delimiter: '.' }),
        EscalatedI18nModule.forRoot({
          fallbackLanguage: mergedOptions.fallbackLanguage,
          hostOverridesPath: mergedOptions.i18nOverridesPath,
        }),
        ...(mergedOptions.mail
          ? [
              MailerModule.forRoot({
                transport: mergedOptions.mail.transport as never,
                defaults: { from: mergedOptions.mail.from },
              }),
            ]
          : []),
        // Newsletter system (optional, disabled by default). When the flag is
        // false the module isn't added to imports — entities don't register
        // and services don't instantiate.
        ...(mergedOptions.enableNewsletters ? [NewsletterModule.forRoot(mergedOptions)] : []),
      ],
      controllers: mounted.controllers,
      providers: [
        optionsProvider,
        // Not ThrottlerModule: that one is global, so its limits and counters could
        // take the place of the host's own.
        { provide: ESCALATED_THROTTLER_STORAGE, useClass: ThrottlerStorageService },
        { provide: ESCALATED_EMBEDDED_CONTROLLERS, useValue: mounted.embedded },
        EscalatedAdminNavigation,
        {
          provide: TicketAccess,
          useFactory: (source: DataSource) => new TicketAccess(source, mergedOptions),
          inject: [getDataSourceToken(mergedOptions.connection)],
        },
        {
          provide: APP_INTERCEPTOR,
          useFactory: (access: TicketAccess) => new TicketAccessInterceptor(access),
          inject: [TicketAccess],
        },
        ticketActionRegistryProvider,
        pluginsProvider,
        { provide: PLUGIN_REGISTRY, useExisting: PluginRegistry },
        PluginEndpointCsrfGuard,
        // Aliases the default repository tokens onto the named DataSource, so
        // the package's 164 `@InjectRepository(X)` sites need no change. Empty
        // when no connection is configured.
        ...escalatedRepositoryProviders(entities, mergedOptions.connection),
        ...services,
        UiDataService,
        AgentInboxService,
        ...conditionalProviders,
        ApiTokenGuard,
        StaffApiGuard,
        ValidateTokenGuard,
        PermissionsGuard,
        AccessFeatureGuard,
        TwoFactorGate,
        // Sends a staff user who must pass two-factor to the challenge. Catches
        // only its own exception, so the host's errors are untouched.
        { provide: APP_FILTER, useClass: TwoFactorRedirectFilter },
        GuestAccessGuard,
        PublicSubmitThrottleGuard,
        GuestThrottleGuard,
        MobileGuestGrantGuard,
        InboundWebhookSignatureGuard,
        AuditLogInterceptor,
        EscalatedSchedulerService,
        ...(mergedOptions.inbound?.imap?.enabled ? [ImapPollService] : []),
        SchedulerHeartbeatService,
        EscalatedSetupCheck,
        WorkflowListener,
        EmailListener,
        TicketMailListener,
        RecordCustomActionInternalNoteListener,
        PluginEventsListener,
        AgentNotificationsListener,
      ],
      exports: [
        TicketAccess,
        SchedulerHeartbeatService,
        ...services,
        optionsProvider,
        // For the exported guards that count, when a host puts one on its own route.
        ESCALATED_THROTTLER_STORAGE,
        ticketActionRegistryProvider,
        EscalatedAdminNavigation,
        TypeOrmModule,
      ],
    };
  }
}
