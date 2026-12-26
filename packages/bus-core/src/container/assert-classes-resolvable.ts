import { ContainerNotRegistered, ContainerRegistrationsMissing } from '../error'
import { HandlerRegistry } from '../handler'
import { ClassConstructor } from '../util'
import { WorkflowRegistry } from '../workflow/registry/workflow-registry'
import { ContainerAdapter } from './container-adapter'

/**
 * Gets every class the bus resolves to handle messages, once each
 */
const classesToResolve = (
  handlerRegistry: HandlerRegistry,
  workflowRegistry: WorkflowRegistry
): ClassConstructor<unknown>[] => [
  ...new Set([
    // Typed as instances, but they're the classes
    ...(handlerRegistry.getClassHandlers() as unknown as ClassConstructor<unknown>[]),
    ...workflowRegistry.getClassWorkflows()
  ])
]

/**
 * Checks a bus without a container can construct its class handlers and workflows, which it does with no arguments
 * @throws ContainerNotRegistered for the first whose constructor takes arguments
 */
export const assertConstructibleWithoutContainer = (
  handlerRegistry: HandlerRegistry,
  workflowRegistry: WorkflowRegistry
): void => {
  const classWithArguments = classesToResolve(
    handlerRegistry,
    workflowRegistry
  ).find(type => type.length > 0)
  if (classWithArguments) {
    throw new ContainerNotRegistered(classWithArguments.name)
  }
}

/**
 * Checks the container can resolve every class handler and workflow, if its adapter can tell, without resolving any.
 * A class whose check throws is reported with the others, since the bus can't rely on it being resolved.
 * @throws ContainerRegistrationsMissing listing every class it can't resolve
 */
export const assertContainerResolvesClasses = async (
  container: ContainerAdapter | undefined,
  handlerRegistry: HandlerRegistry,
  workflowRegistry: WorkflowRegistry
): Promise<void> => {
  if (!container?.isRegistered) {
    return
  }
  const missing: { className: string; error?: unknown }[] = []
  for (const type of classesToResolve(handlerRegistry, workflowRegistry)) {
    try {
      if (!(await container.isRegistered(type))) {
        missing.push({ className: type.name })
      }
    } catch (error) {
      missing.push({ className: type.name, error })
    }
  }
  if (missing.length) {
    throw new ContainerRegistrationsMissing(missing)
  }
}
