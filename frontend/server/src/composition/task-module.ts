import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import type { Clock, IdGenerator, Logger } from '../domain/shared/ports.js'
import { NotFoundError, UnauthorizedError, ValidationError, isAppError } from '../domain/shared/errors.js'
import type { Project, Workspace } from '../domain/task/entities.js'
import type { ProjectRepositoryPort, TaskRepositoryPort, WorkspaceRepositoryPort } from '../domain/task/ports.js'
import type { AuthPort } from '../infrastructure/auth/supabase-auth.js'
import { makeAuthMiddleware } from '../infrastructure/http/middleware/auth.js'
import { CreateWorkspaceUseCase } from '../application/use-cases/create-workspace.js'
import { CreateProjectUseCase } from '../application/use-cases/create-project.js'
import { CreateTaskUseCase } from '../application/use-cases/create-task.js'
import { ListTasksUseCase } from '../application/use-cases/list-tasks.js'
import { UpdateTaskUseCase } from '../application/use-cases/update-task.js'
import { InMemoryWorkspaceRepository, InMemoryProjectRepository, InMemoryTaskRepository } from '../infrastructure/task/in-memory-task-repositories.js'
import { InMemoryExpenseRepository } from '../infrastructure/persistence/in-memory-expense-repository.js'
import type { ExpenseRepositoryPort } from '../domain/vyon-os/ports.js'

export type TaskPaywallGuard = {
  assertCanCreateProject(userId: string): Promise<void>
  assertCanCreateTask(userId: string): Promise<void>
}

export type TaskModuleDeps = {
  readonly clock: Clock
  readonly idGenerator: IdGenerator
  readonly logger: Logger
  readonly auth?: AuthPort
  readonly authRequired?: boolean
  readonly workspaces?: WorkspaceRepositoryPort
  readonly projects?: ProjectRepositoryPort
  readonly tasks?: TaskRepositoryPort
  readonly expenses?: ExpenseRepositoryPort
  readonly paywall?: TaskPaywallGuard
}

export type TaskModule = {
  readonly router: express.Router
  readonly workspaces: WorkspaceRepositoryPort
  readonly projects: ProjectRepositoryPort
  readonly tasks: TaskRepositoryPort
  readonly expenses: ExpenseRepositoryPort
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>

const ah =
  (fn: AsyncHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next)
  }

function resolveUserId(req: Request, authRequired: boolean): string {
  const id = req.authUser?.id
  if (id) return id
  if (authRequired) throw new UnauthorizedError('Se requiere un token válido.')

  // shortcut: sin auth, solo para desarrollo y tests; el header no es una identidad verificada.
  const header = req.headers['x-user-id']
  if (typeof header === 'string' && header.length > 0) return header
  throw new ValidationError('Se requiere un token válido o x-user-id.')
}

async function requireOwnedWorkspace(
  workspaceId: string,
  workspaces: WorkspaceRepositoryPort,
  userId: string,
): Promise<Workspace> {
  const workspace = await workspaces.findById(workspaceId)
  if (!workspace || workspace.ownerId !== userId) {
    throw new NotFoundError('Workspace no encontrado.')
  }
  return workspace
}

async function requireOwnedProject(
  projectId: string,
  projects: ProjectRepositoryPort,
  workspaces: WorkspaceRepositoryPort,
  userId: string,
): Promise<Project> {
  const project = await projects.findById(projectId)
  if (!project) throw new NotFoundError('Proyecto no encontrado.')
  await requireOwnedWorkspace(project.workspaceId, workspaces, userId)
  return project
}

const description = z.string().nullable().optional()
const createWorkspaceSchema = z.object({ name: z.string().min(1), description })
const createProjectSchema = z.object({ name: z.string().min(1), description })
const createTaskSchema = z.object({
  title: z.string().min(1),
  description,
  status: z.string().optional(),
  priority: z.string().optional(),
  assigneeId: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
})
const updateTaskSchema = createTaskSchema.partial().extend({ position: z.number().int().optional() })

/**
 * Módulo HTTP del dominio task (MECL-071). La autorización por workspace se hace
 * aquí porque el store de Supabase usa service role y bypasea RLS.
 */
export function createTaskModule(deps: TaskModuleDeps): TaskModule {
  const auth = deps.auth
  const authRequired = deps.authRequired ?? false
  const workspaces = deps.workspaces ?? new InMemoryWorkspaceRepository()
  const projects = deps.projects ?? new InMemoryProjectRepository()
  const tasks = deps.tasks ?? new InMemoryTaskRepository()
  const expenses = deps.expenses ?? new InMemoryExpenseRepository()

  const createWorkspaceUC = new CreateWorkspaceUseCase(workspaces, deps.clock, deps.idGenerator)
  const createProjectUC = new CreateProjectUseCase(projects, workspaces, deps.clock, deps.idGenerator)
  const createTaskUC = new CreateTaskUseCase(tasks, projects, deps.clock, deps.idGenerator)
  const listTasksUC = new ListTasksUseCase(tasks)
  const updateTaskUC = new UpdateTaskUseCase(tasks, deps.clock)

  const router = express.Router()
  router.use(makeAuthMiddleware(auth ?? { authenticate: async () => null }, authRequired))
  router.use(express.json({ limit: '1mb' }))

  router.post(
    '/workspaces',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const input = createWorkspaceSchema.parse(req.body)
      const result = await createWorkspaceUC.execute({ ownerId: userId, name: input.name, description: input.description })
      if (!result.ok) {
        res.status(result.error.status).json(result.error.toJSON())
        return
      }
      res.status(201).json(result.value)
    }),
  )

  router.get(
    '/workspaces',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      res.json({ workspaces: await workspaces.listByOwner(userId) })
    }),
  )

  router.post(
    '/workspaces/:workspaceId/projects',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      await requireOwnedWorkspace(req.params.workspaceId as string, workspaces, userId)
      await deps.paywall?.assertCanCreateProject(userId)
      const input = createProjectSchema.parse(req.body)
      const result = await createProjectUC.execute({ workspaceId: req.params.workspaceId as string, name: input.name, description: input.description })
      if (!result.ok) {
        res.status(result.error.status).json(result.error.toJSON())
        return
      }
      res.status(201).json(result.value)
    }),
  )

  router.get(
    '/workspaces/:workspaceId/projects',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      await requireOwnedWorkspace(req.params.workspaceId as string, workspaces, userId)
      res.json({ projects: await projects.listByWorkspace(req.params.workspaceId as string) })
    }),
  )

  router.post(
    '/projects/:projectId/tasks',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const project = await requireOwnedProject(req.params.projectId as string, projects, workspaces, userId)
      await deps.paywall?.assertCanCreateTask(userId)
      const input = createTaskSchema.parse(req.body)
      const result = await createTaskUC.execute({ ...input, workspaceId: project.workspaceId, projectId: project.id })
      if (!result.ok) {
        res.status(result.error.status).json(result.error.toJSON())
        return
      }
      res.status(201).json(result.value)
    }),
  )

  router.get(
    '/projects/:projectId/tasks',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      await requireOwnedProject(req.params.projectId as string, projects, workspaces, userId)
      const rawLimit = req.query.limit
      const limit = rawLimit === undefined ? undefined : Number(rawLimit)
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
        throw new ValidationError('limit debe ser un entero positivo.')
      }
      const result = await listTasksUC.execute({ projectId: req.params.projectId as string, limit })
      if (!result.ok) {
        res.status(result.error.status).json(result.error.toJSON())
        return
      }
      res.json(result.value)
    }),
  )

  router.patch(
    '/tasks/:taskId',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const existing = await tasks.findById(req.params.taskId as string)
      if (!existing) throw new NotFoundError('Tarea no encontrada.')
      await requireOwnedWorkspace(existing.workspaceId, workspaces, userId)
      const input = updateTaskSchema.parse(req.body)
      const result = await updateTaskUC.execute({ taskId: req.params.taskId as string, ...input })
      if (!result.ok) {
        res.status(result.error.status).json(result.error.toJSON())
        return
      }
      res.json(result.value)
    }),
  )

  router.delete(
    '/workspaces/:workspaceId',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const workspaceId = req.params.workspaceId as string
      await requireOwnedWorkspace(workspaceId, workspaces, userId)
      await workspaces.delete(workspaceId)
      res.status(204).end()
    }),
  )

  router.delete(
    '/projects/:projectId',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const projectId = req.params.projectId as string
      await requireOwnedProject(projectId, projects, workspaces, userId)
      await projects.delete(projectId)
      res.status(204).end()
    }),
  )

  router.delete(
    '/tasks/:taskId',
    ah(async (req, res) => {
      const userId = resolveUserId(req, authRequired)
      const taskId = req.params.taskId as string
      const existing = await tasks.findById(taskId)
      if (!existing) throw new NotFoundError('Tarea no encontrada.')
      await requireOwnedWorkspace(existing.workspaceId, workspaces, userId)
      await tasks.delete(taskId)
      res.status(204).end()
    }),
  )

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      const error = new ValidationError('Payload inválido', err.issues)
      res.status(error.status).json(error.toJSON())
      return
    }
    if (isAppError(err)) {
      res.status(err.status).json(err.toJSON())
      return
    }
    deps.logger.error('task module error', { error: err instanceof Error ? err.message : String(err) })
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } })
  })

  return { router, workspaces, projects, tasks, expenses }
}
