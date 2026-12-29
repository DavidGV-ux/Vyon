import { loadConfig } from '../infrastructure/config/config.js'
import { createLogger } from '../infrastructure/observability/logger.js'
import { SystemClock } from '../infrastructure/observability/clock.js'
import { UuidIdGenerator } from '../infrastructure/observability/id-generator.js'
import { createMetricsRegistry } from '../infrastructure/observability/metrics.js'
import { FileMasterPromptRepository } from '../infrastructure/prompt/file-prompt-repository.js'
import { InMemoryAnalysisRepository } from '../infrastructure/persistence/in-memory-analysis-repository.js'
import { DeterministicProvider } from '../infrastructure/ai/deterministic-provider.js'
import { AnthropicProvider } from '../infrastructure/ai/anthropic-provider.js'
import { OpenAICompatibleProvider } from '../infrastructure/ai/openai-compatible-provider.js'
import { InMemoryAnalysisCache } from '../infrastructure/ai/in-memory-analysis-cache.js'
import { WhisperTranscriber } from '../infrastructure/audio/whisper-transcriber.js'
import { SupabaseAuthAdapter, NoopAuthAdapter } from '../infrastructure/auth/supabase-auth.js'
import { createSupabaseStore } from '../infrastructure/persistence/supabase-store.js'
import {
  SupabaseSubscriptionRepository,
  SupabaseInvoiceRepository,
  SupabaseReceiptRepository,
  SupabasePaymentRepository,
  SupabaseAudioJobRepository,
} from '../infrastructure/persistence/supabase-billing-repositories.js'
import {
  SupabaseWorkspaceRepository,
  SupabaseProjectRepository,
  SupabaseTaskRepository,
} from '../infrastructure/persistence/supabase-task-repositories.js'
import {
  InMemoryWorkspaceRepository,
  InMemoryProjectRepository,
  InMemoryTaskRepository,
} from '../infrastructure/task/in-memory-task-repositories.js'
import { SupabaseExpenseRepository } from '../infrastructure/persistence/supabase-expense-repository.js'
import { InMemoryExpenseRepository } from '../infrastructure/persistence/in-memory-expense-repository.js'
import type { WorkspaceRepositoryPort, ProjectRepositoryPort, TaskRepositoryPort } from '../domain/task/ports.js'
import type { ExpenseRepositoryPort } from '../domain/vyon-os/ports.js'
import type { SubscriptionRepositoryPort } from '../domain/billing/ports.js'
import type { InvoiceRepositoryPort, ReceiptRepositoryPort } from '../domain/invoices/ports.js'
import type { PaymentRepositoryPort } from '../domain/payments/ports.js'
import type { AudioJobRepositoryPort } from '../domain/audio-jobs/ports.js'
import { TwilioWhatsAppProvider, MetaWhatsAppProvider, UnconfiguredMessagingProvider } from '../infrastructure/messaging/twilio-whatsapp-provider.js'
import { FileMessageTemplateRepository } from '../infrastructure/messaging/file-message-template-repository.js'
import { InMemoryEngagementRepository } from '../infrastructure/messaging/in-memory-engagement-repository.js'
import { SendWhatsAppMessageUseCase } from '../application/use-cases/send-whatsapp-message.js'
import { DispatchEngagementMessagesUseCase } from '../application/use-cases/dispatch-engagement-messages.js'
import { RetentionPolicy } from '../domain/messaging/services/retention-policy.js'
import { ReactivationSequence } from '../domain/messaging/services/reactivation-sequence.js'
import { TokenCostService } from '../domain/ai/services/token-cost.js'
import type { AiProviderPort } from '../domain/ai/ports.js'
import type { TranscriptionPort } from '../domain/ai/ports.js'
import type { AnalysisCachePort } from '../domain/ai/ports.js'
import type { MessagingProviderPort } from '../domain/messaging/ports.js'
import type { AuthPort } from '../infrastructure/auth/supabase-auth.js'
import type { AppConfig } from '../infrastructure/config/config.js'

export type BillingRepositories = {
  readonly subscriptions: SubscriptionRepositoryPort
  readonly invoices: InvoiceRepositoryPort
  readonly receipts: ReceiptRepositoryPort
  readonly payments: PaymentRepositoryPort
  readonly jobs: AudioJobRepositoryPort
}

export type TaskRepositories = {
  readonly workspaces: WorkspaceRepositoryPort
  readonly projects: ProjectRepositoryPort
  readonly tasks: TaskRepositoryPort
  readonly expenses: ExpenseRepositoryPort
}

export type Container = {
  readonly config: AppConfig
  readonly logger: ReturnType<typeof createLogger>
  readonly clock: SystemClock
  readonly idGenerator: UuidIdGenerator
  readonly metricsRegistry: ReturnType<typeof createMetricsRegistry>
  readonly promptRepository: FileMasterPromptRepository
  readonly aiProvider: AiProviderPort
  readonly transcription: TranscriptionPort
  readonly analysisRepository: InMemoryAnalysisRepository
  readonly analysisCache: AnalysisCachePort
  readonly tokenCost: TokenCostService
  readonly auth: AuthPort
  readonly billingRepositories: BillingRepositories | null
  readonly taskRepositories: TaskRepositories
  readonly messagingProvider: MessagingProviderPort
  readonly messageTemplateRepository: FileMessageTemplateRepository
  readonly engagementRepository: InMemoryEngagementRepository
  readonly retentionPolicy: RetentionPolicy
  readonly reactivationSequence: ReactivationSequence
  readonly sendWhatsAppMessage: SendWhatsAppMessageUseCase
  readonly dispatchEngagementMessages: DispatchEngagementMessagesUseCase
}

export function buildContainer(): Container {
  const config = loadConfig()
  const logger = createLogger(config.logLevel)
  const clock = new SystemClock()
  const idGenerator = new UuidIdGenerator()
  const metricsRegistry = createMetricsRegistry(config.metricsEnabled)

  const promptRepository = new FileMasterPromptRepository()

  let aiProvider: AiProviderPort
  if (config.ai.provider === 'anthropic') {
    aiProvider = new AnthropicProvider({ apiKey: config.ai.anthropic.apiKey, model: config.ai.anthropic.model })
  } else if (config.ai.provider === 'openai') {
    aiProvider = new OpenAICompatibleProvider({ apiKey: config.ai.openai.apiKey, baseUrl: config.ai.openai.baseUrl, model: config.ai.openai.model })
  } else {
    aiProvider = new DeterministicProvider()
  }

  const transcription: TranscriptionPort = new WhisperTranscriber({
    apiBase: config.whisper.apiBase,
    apiKey: config.whisper.apiKey || config.ai.openai.apiKey,
    model: config.whisper.model,
    language: config.whisper.language,
  })

  const analysisRepository = new InMemoryAnalysisRepository()
  const analysisCache = new InMemoryAnalysisCache({ maxEntries: config.ai.cacheMaxEntries, ttlMs: config.ai.cacheTtlMs })
  const tokenCost = new TokenCostService()

  const auth: AuthPort = config.supabase.url
    ? new SupabaseAuthAdapter(config.supabase.url, config.supabase.anonKey, logger)
    : new NoopAuthAdapter()

  // Con service role key la persistencia es real; sin ella se mantiene memoria (dev/tests).
  let billingRepositories: BillingRepositories | null = null
  let taskRepositories: TaskRepositories
  if (config.supabase.url && config.supabase.serviceRoleKey) {
    const store = createSupabaseStore(config.supabase.url, config.supabase.serviceRoleKey)
    billingRepositories = {
      subscriptions: new SupabaseSubscriptionRepository(store),
      invoices: new SupabaseInvoiceRepository(store),
      receipts: new SupabaseReceiptRepository(store),
      payments: new SupabasePaymentRepository(store),
      jobs: new SupabaseAudioJobRepository(store),
    }
    taskRepositories = {
      workspaces: new SupabaseWorkspaceRepository(store),
      projects: new SupabaseProjectRepository(store),
      tasks: new SupabaseTaskRepository(store),
      expenses: new SupabaseExpenseRepository(store),
    }
  } else {
    taskRepositories = {
      workspaces: new InMemoryWorkspaceRepository(),
      projects: new InMemoryProjectRepository(),
      tasks: new InMemoryTaskRepository(),
      expenses: new InMemoryExpenseRepository(),
    }
  }

  const messageTemplateRepository = new FileMessageTemplateRepository()

  let messagingProvider: MessagingProviderPort
  if (config.whatsapp.provider === 'meta' && config.whatsapp.meta.accessToken) {
    messagingProvider = new MetaWhatsAppProvider({
      accessToken: config.whatsapp.meta.accessToken,
      phoneNumberId: config.whatsapp.meta.phoneNumberId,
      apiBase: config.whatsapp.meta.apiBase,
      timeoutMs: config.whatsapp.twilio.timeoutMs,
    })
  } else if (config.whatsapp.provider === 'twilio' && (config.whatsapp.twilio.accountSid || config.whatsapp.twilio.messagingServiceSid)) {
    messagingProvider = new TwilioWhatsAppProvider({
      accountSid: config.whatsapp.twilio.accountSid,
      authToken: config.whatsapp.twilio.authToken,
      from: config.whatsapp.twilio.from,
      messagingServiceSid: config.whatsapp.twilio.messagingServiceSid || undefined,
      apiBase: config.whatsapp.twilio.apiBase,
      timeoutMs: config.whatsapp.twilio.timeoutMs,
    })
  } else {
    messagingProvider = new UnconfiguredMessagingProvider()
  }

  const engagementRepository = new InMemoryEngagementRepository()

  const retentionPolicy = new RetentionPolicy(config.whatsapp.retention.inactivityThresholdDays)
  const reactivationSequence = new ReactivationSequence(
    config.whatsapp.reactivation.delaysDays.map((delayDays, index) => ({ step: index + 1, kind: 'reactivation' as const, delayDays })),
  )

  const sendWhatsAppMessage = new SendWhatsAppMessageUseCase(
    messagingProvider,
    messageTemplateRepository,
    clock,
    idGenerator,
    logger,
    metricsRegistry.metrics,
  )

  const dispatchEngagementMessages = new DispatchEngagementMessagesUseCase(
    engagementRepository,
    retentionPolicy,
    reactivationSequence,
    sendWhatsAppMessage,
    { retentionEnabled: config.whatsapp.retention.enabled, reactivationEnabled: config.whatsapp.reactivation.enabled },
    clock,
    logger,
    metricsRegistry.metrics,
  )

  logger.info('container built', {
    provider: aiProvider.name,
    messaging: messagingProvider.name,
    authRequired: config.authRequired,
    persistence: billingRepositories ? 'supabase' : 'memory',
  })

  return {
    config,
    logger,
    clock,
    idGenerator,
    metricsRegistry,
    promptRepository,
    aiProvider,
    transcription,
    analysisRepository,
    analysisCache,
    tokenCost,
    auth,
    billingRepositories,
    taskRepositories,
    messagingProvider,
    messageTemplateRepository,
    engagementRepository,
    retentionPolicy,
    reactivationSequence,
    sendWhatsAppMessage,
    dispatchEngagementMessages,
  }
}
