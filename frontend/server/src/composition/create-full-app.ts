import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import compression from 'compression'
import { createHttpApp } from '../infrastructure/http/http-app.js'
import type { HttpAppDeps } from '../infrastructure/http/http-app.js'
import { requestContextMiddleware } from '../infrastructure/http/middleware/request-context.js'
import { notFoundHandler, errorHandler } from '../infrastructure/http/middleware/error-handler.js'
import { rateLimit } from '../infrastructure/http/middleware/rate-limit.js'
import { createBillingModule } from './billing-module.js'
import type { BillingModule, BillingModuleDeps } from './billing-module.js'
import { createTaskModule } from './task-module.js'
import type { TaskModule, TaskModuleDeps } from './task-module.js'
import { createContactModule } from './contact-module.js'
import { ProcessVoiceNoteUseCase } from '../application/use-cases/process-voice-note.js'
import { createVyonOsModule } from './vyon-os-module.js'
import { Paywall, PaywallDeniedError } from '../domain/billing/services/paywall.js'
import { verifyProState } from '../domain/billing/services/pro-state.js'
import { PLANS } from '../domain/billing/entities.js'

export type FullAppDeps = HttpAppDeps & {
  readonly billing?: Partial<Omit<BillingModuleDeps, 'clock' | 'idGenerator' | 'logger' | 'metrics'>>
  readonly task?: Partial<Omit<TaskModuleDeps, 'clock' | 'idGenerator' | 'logger'>>
}

export type FullApp = {
  readonly app: express.Express
  readonly billing: BillingModule
  readonly task: TaskModule
}

/**
 * Envuelve la app HTTP principal con los módulos de billing
 * (MECL-041..044) y task (MECL-071), sin modificar createHttpApp.
 */
export function createFullApp(deps: FullAppDeps): FullApp {
  const innerApp = createHttpApp({ ...deps, skipGlobalMiddleware: true })

  const billing = createBillingModule({
    clock: deps.clock,
    idGenerator: deps.idGenerator,
    logger: deps.logger,
    metrics: deps.metrics,
    auth: deps.auth,
    authRequired: deps.config.authRequired,
    ...deps.billing,
  })

  const paywall = new Paywall()
  // task repos are resolved inside createTaskModule; we mirror defaults for counting.
  const taskReposForCount = {
    workspaces: deps.task?.workspaces,
    projects: deps.task?.projects,
    tasks: deps.task?.tasks,
  }
  const task = createTaskModule({
    clock: deps.clock,
    idGenerator: deps.idGenerator,
    logger: deps.logger,
    auth: deps.auth,
    authRequired: deps.config.authRequired,
    ...deps.task,
    paywall: {
      async assertCanCreateProject(userId: string): Promise<void> {
        const now = deps.clock.now()
        const sub = await billing.subscriptions.findByUserId(userId)
        const repos = { workspaces: taskReposForCount.workspaces ?? task.workspaces, projects: taskReposForCount.projects ?? task.projects }
        const workspaces = await repos.workspaces.listByOwner(userId)
        let count = 0
        for (const ws of workspaces) count += (await repos.projects.listByWorkspace(ws.id)).length
        const decision = paywall.canCreateProject(sub, count, now)
        if (!decision.allowed) throw new PaywallDeniedError(decision)
      },
      async assertCanCreateTask(userId: string): Promise<void> {
        const now = deps.clock.now()
        const sub = await billing.subscriptions.findByUserId(userId)
        const state = verifyProState(sub, now)
        // Enforce per-plan task cap by checking total tasks across owned workspaces.
        const maxPerProject = (state.plan ? PLANS[state.plan].limits.maxTasksPerProject : PLANS.free.limits.maxTasksPerProject)
        if (maxPerProject === Number.POSITIVE_INFINITY) return
        const repos = { workspaces: taskReposForCount.workspaces ?? task.workspaces, projects: taskReposForCount.projects ?? task.projects, tasks: taskReposForCount.tasks ?? task.tasks }
        const workspaces = await repos.workspaces.listByOwner(userId)
        let count = 0
        for (const ws of workspaces) {
          for (const p of await repos.projects.listByWorkspace(ws.id)) count += (await repos.tasks.listByProject(p.id, maxPerProject + 1)).length
        }
        if (count >= maxPerProject) {
          throw new PaywallDeniedError({
            allowed: false,
            feature: 'unlimited_projects',
            label: 'Límite de tareas',
            currentPlan: state.plan,
            requiredPlan: 'pro',
            reason: `El plan ${state.plan ?? 'free'} permite ${maxPerProject} tareas por proyecto. Mejora a Pro para continuar.`,
            verification: state,
          })
        }
      },
    },
  })

  const vyonOs = createVyonOsModule({
    useCase: new ProcessVoiceNoteUseCase({
      workspaces: task.workspaces,
      projects: task.projects,
      tasks: task.tasks,
      expenses: task.expenses,
      clock: deps.clock,
      idGenerator: deps.idGenerator,
    }),
    auth: deps.auth,
    authRequired: deps.config.authRequired,
  })

  const contact = createContactModule({
    logger: deps.logger,
    supabaseUrl: deps.config.supabase.url,
    supabaseKey: deps.config.supabase.serviceRoleKey,
  })

  const app = express()
  app.disable('x-powered-by')
  app.set('etag', 'strong')
  app.use(helmet())
  app.use(compression())
  app.use(requestContextMiddleware(deps.logger, deps.metrics))
  app.use('/api/v1/transcription/stream', express.raw({ type: '*/*', limit: '50mb' }))
  app.use(express.json({ limit: '10mb', type: 'application/json' }))
  app.use(express.urlencoded({ extended: false }))

  // Empty origin means CORS is handled by the Lambda Function URL (avoids duplicate ACAO headers).
  const configuredOrigins = deps.config.corsOrigin.split(',').map((value) => value.trim()).filter(Boolean)
  if (configuredOrigins.length > 0) {
    const allowAnyOrigin = configuredOrigins.includes('*')
    app.use(cors(allowAnyOrigin ? { origin: true, credentials: false } : { origin: configuredOrigins, credentials: true }))
  }

  // Health probes stay public and unthrottled even when AUTH_REQUIRED=true.
  const generalRateLimit = rateLimit({ windowMs: 60_000, max: 600 })
  app.use('/api/v1', (req, res, next) => {
    if (req.path === '/health' || req.path === '/health/ready') return next()
    generalRateLimit(req, res, next)
  })

  app.use(innerApp)
  app.use('/api/v1/vyon-os', vyonOs.router)
  app.use('/api/v1', contact.router)
  app.use('/api/v1', task.router)
  app.use('/api/v1', billing.router)
  app.use(notFoundHandler)
  app.use(errorHandler)

  return { app, billing, task }
}
