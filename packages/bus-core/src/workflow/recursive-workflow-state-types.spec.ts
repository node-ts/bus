import { defineCommand, MessageOf } from '@node-ts/bus-messages'
import { compileExample } from '../test/compile-example'
import { defineWorkflow } from './define-workflow'
import { Workflow, WorkflowMapper } from './workflow'
import { WorkflowState } from './workflow-state'
import { WorkflowStateChange } from './workflow-state-change'

interface Category {
  name: string
  parent?: Category
}

interface Menu {
  title: string
  children: Menu[]
}

interface Employee {
  name: string
  department?: Department
}

interface Department {
  title: string
  head?: Employee
  staff: Employee[]
}

interface Tree<TValue> {
  value: TValue
  children: Tree<TValue>[]
}

type Rule =
  { type: 'all'; rules: Rule[] } | { type: 'equals'; expected: string }

interface EndlessList<TValue> {
  value?: TValue
  next?: EndlessList<TValue[]>
}

class ListingState extends WorkflowState {
  static NAME =
    '@node-ts/bus-core/recursive-workflow-state-types-spec-listing-state'
  $name = ListingState.NAME

  listingId: string
  category?: Category
  menu?: Menu
  employee?: Employee
  tree?: Tree<{ label: string }>
  rule?: Rule
  endless?: EndlessList<string>
  oneOrMany?: Category | Category[]
  anyObject?: object | { label: string }
}

const ListingCreated = defineCommand(
  '@node-ts/bus-core/recursive-workflow-state-types-spec-listing-created'
)<{ listingId: string; category: Category; rule: Rule }>()
type ListingCreated = MessageOf<typeof ListingCreated>

/** Another type with the same fields as Category, as a message from another package has */
interface CategoryDto {
  name: string
  parent?: CategoryDto
}
declare const categoryDto: () => CategoryDto

const literals = () => ({
  category: { name: 'a', parent: { name: 'b', parent: { name: 'c' } } },
  menu: { title: 'a', children: [{ title: 'b', children: [] }] },
  employee: {
    name: 'a',
    department: { title: 'b', staff: [{ name: 'c' }] }
  },
  tree: {
    value: { label: 'a' },
    children: [{ value: { label: 'b' }, children: [] }]
  },
  rule: {
    type: 'all' as const,
    rules: [{ type: 'equals' as const, expected: 'a' }]
  },
  oneOrMany: [{ name: 'a', parent: { name: 'b' } }],
  anyObject: { anything: 1 }
})

class ListingWorkflow extends Workflow<ListingState> {
  configureWorkflow(
    mapper: WorkflowMapper<ListingState, ListingWorkflow>
  ): void {
    mapper
      .withState(ListingState)
      .startedBy(ListingCreated, 'onlyId')
      .when(ListingCreated, 'recursiveField')
      .when(ListingCreated, 'unionField')
      .when(ListingCreated, 'literalFields')
      .when(ListingCreated, 'otherType')
      .when(ListingCreated, 'wholeState')
      .when(ListingCreated, 'partialState')
      .when(ListingCreated, 'stateChange')
      .when(ListingCreated, 'complete')
      // @ts-expect-error the category's parent has no nmae
      .when(ListingCreated, 'misspeltField')
  }

  onlyId({ listingId }: ListingCreated) {
    return { listingId }
  }

  async recursiveField({ category }: ListingCreated) {
    return { category }
  }

  unionField({ rule }: ListingCreated) {
    return { rule }
  }

  literalFields() {
    return literals()
  }

  otherType() {
    return { category: categoryDto() }
  }

  wholeState({ listingId }: ListingCreated, state: ListingState) {
    return { ...state, listingId }
  }

  partialState({ listingId }: ListingCreated): Partial<ListingState> {
    return { listingId }
  }

  async stateChange({
    category
  }: ListingCreated): Promise<WorkflowStateChange<ListingState>> {
    return { category }
  }

  complete({ category }: ListingCreated) {
    return this.completeWorkflow({ category })
  }

  misspeltField() {
    return { category: { name: 'a', parent: { name: 'b', nmae: 'b' } } }
  }
}

const DECLARATIONS = `
import { defineCommand } from '@node-ts/bus-messages'
import { defineWorkflow, WorkflowState } from '../index'

interface Category { name: string; parent?: Category }
interface Menu { title: string; children: Menu[] }
interface Employee { name: string; department?: { title: string; staff: Employee[] } }
interface Tree<TValue> { value: TValue; children: Tree<TValue>[] }
type Rule = { type: 'all'; rules: Rule[] } | { type: 'equals'; expected: string }
interface MisspeltCategory { name: string; parent?: MisspeltCategory; nmae?: string }
declare const misspeltCategory: MisspeltCategory

class ListingState extends WorkflowState {
  $name = 'listing'
  listingId: string
  category?: Category
  menu?: Menu
  employee?: Employee
  tree?: Tree<{ label: string }>
  rule?: Rule
}
const ListingCreated = defineCommand('listing-created')<{ category: Category }>()
const workflow = defineWorkflow(ListingState)
`

/**
 * Interfaces that each link to some of the others
 * @param name What the interfaces' names start with
 * @param options.fields More fields for each of them
 * @param options.lastFields More fields for the last one
 * @param options.count How many interfaces there are
 * @param options.links How many others each links to
 */
const linkedTypes = (
  name: string,
  { fields = '', lastFields = '', count = 15, links = 4 } = {}
): string =>
  Array.from({ length: count }, (_, i) => {
    const linkFields = Array.from(
      { length: links },
      (_, link) => `link${link + 1}?: ${name}${(i * links + link + 1) % count}`
    )
    const members = [...linkFields, fields, i === count - 1 ? lastFields : '']
    return `interface ${name}${i} { ${members.filter(Boolean).join('; ')} }`
  }).join('\n')

// ts-jest fails the suite if the code outside compileExample doesn't compile
describe('Workflows with a recursive state', () => {
  // Each example compiles bus-core's source
  jest.setTimeout(60_000)

  describe('when handlers are valid', () => {
    it('should compile them', () => {
      const workflow = defineWorkflow(ListingState)

      workflow.startedBy(ListingCreated, ({ listingId }) => ({ listingId }))
      workflow.startedBy(ListingCreated, ({ category }) => ({ category }))
      workflow.startedBy(ListingCreated, async ({ rule }) => ({ rule }))
      workflow.startedBy(ListingCreated, () => literals())
      workflow.startedBy(ListingCreated, () => ({ category: categoryDto() }))
      workflow.startedBy(
        ListingCreated,
        ({ listingId }): Partial<ListingState> => ({ listingId })
      )

      workflow.when(ListingCreated, ({ listingId }) => ({ listingId }))
      workflow.when(ListingCreated, ({ category }) => ({ category }))
      workflow.when(ListingCreated, async ({ rule }) => ({ rule }))
      workflow.when(ListingCreated, () => literals())
      workflow.when(ListingCreated, () => ({ category: categoryDto() }))
      workflow.when(ListingCreated, ({ listingId }): Partial<ListingState> => ({
        listingId
      }))
      workflow.when(
        ListingCreated,
        { lookup: ({ listingId }) => listingId, mapsTo: 'listingId' },
        ({ listingId }, state) => ({ ...state, listingId })
      )
      workflow.when(ListingCreated, ({ category }, _state, ctx) =>
        ctx.complete({ category })
      )

      expect(workflow.name).toEqual(ListingState.NAME)
      expect(ListingWorkflow).toBeDefined()
    })

    it.each([
      ['exactOptionalPropertyTypes', { exactOptionalPropertyTypes: true }],
      ['noUncheckedIndexedAccess', { noUncheckedIndexedAccess: true }]
    ])('should compile them with %s', (_, overrides) => {
      const example = `
        workflow
          .startedBy(ListingCreated, ({ category }) => ({ listingId: '1', category }))
          .when(ListingCreated, (_message, state) => ({ ...state, listingId: '1' }))
        workflow.when(ListingCreated, (): Partial<ListingState> => ({ listingId: '1' }))
        workflow.when(ListingCreated, () => ({ menu: { title: 'a', children: [{ title: 'b', children: [] }] } }))
      `
      expect(
        compileExample(__dirname, `${DECLARATIONS}${example}`, overrides)
      ).toEqual([])
    })

    it('should compile them for a state of many types that link to each other', () => {
      const example = `
        ${linkedTypes('Linked', { fields: 'name?: string' })}
        ${linkedTypes('LinkedDto', { fields: 'name: string' })}
        class LinkedState extends WorkflowState { $name = 'linked'; id: string; linked?: Linked0 }
        declare const linkedDto: LinkedDto0
        defineWorkflow(LinkedState)
          .startedBy(ListingCreated, () => ({ id: '1' }))
          .when(ListingCreated, (): Partial<LinkedState> => ({ id: '1' }))
        defineWorkflow(LinkedState).when(ListingCreated, () => ({ linked: linkedDto }))
      `
      expect(compileExample(__dirname, `${DECLARATIONS}${example}`)).toEqual([])
    })
  })

  describe('when a handler returns fields that are not in the state', () => {
    it.each([
      [
        'a type that refers to itself',
        "{ category: { name: 'a', parent: { name: 'b', nmae: 'b' } } }",
        '"category.parent.nmae"'
      ],
      [
        'an array',
        "{ menu: { title: 'a', children: [{ title: 'b', children: [], titel: 'b' }] } }",
        '"menu.children[].titel"'
      ],
      [
        'a second type',
        "{ employee: { name: 'a', department: { title: 'b', staff: [{ name: 'c', nmae: 'c' }] } } }",
        '"employee.department.staff[].nmae"'
      ],
      [
        'a generic',
        "{ tree: { value: { label: 'a' }, children: [{ value: { label: 'a', lable: 'a' }, children: [] }] } }",
        '"tree.children[].value.lable"'
      ],
      [
        'a union, without its valid fields',
        "{ rule: { type: 'all' as const, rules: [], ruels: [] } }",
        '"rule.ruels"'
      ],
      [
        'a recursive type of its own, only where it is nearest',
        '{ category: misspeltCategory }',
        '"category.nmae"'
      ],
      [
        'several fields',
        "{ listngId: '1', category: { name: 'a', parent: { name: 'b', nmae: 'b' } } }",
        '"listngId" | "category.parent.nmae"'
      ]
    ])('should name the path in %s', (_, returned, paths) => {
      const errors = compileExample(
        __dirname,
        `${DECLARATIONS}workflow.startedBy(ListingCreated, >>>() => (${returned}))`
      )
      expect(errors).toEqual([
        {
          text: expect.stringContaining(
            `'Fields that are not in the workflow state': ${paths}; }`
          ),
          isAtMarker: true
        }
      ])
    })

    it('should name the path in many types that link to each other', () => {
      const example = `
        ${linkedTypes('Linked')}
        ${linkedTypes('LinkedDto', { lastFields: 'extra: string' })}
        class LinkedState extends WorkflowState { $name = 'linked'; linked?: Linked0 }
        declare const linkedDto: LinkedDto0
        defineWorkflow(LinkedState).startedBy(ListingCreated, >>>() => ({ linked: linkedDto }))
      `
      expect(compileExample(__dirname, `${DECLARATIONS}${example}`)).toEqual([
        {
          text: expect.stringMatching(
            /'Fields that are not in the workflow state': "linked\.[^"]+\.extra"/
          ),
          isAtMarker: true
        }
      ])
    })

    it('should name the path deep inside spreads of a state of many linked types', () => {
      const path = Array.from({ length: 7 }, () => 'link1')
      const spread = (value: string, depth: number): string =>
        depth === path.length
          ? `{ ...${value}, typo: 1 }`
          : `{ ...${value}, ${path[depth]}: ${spread(`${value}!.${path[depth]}`, depth + 1)} }`
      const example = `
        ${linkedTypes('Linked', { count: 40, links: 8 })}
        class LinkedState extends WorkflowState { $name = 'linked'; linked?: Linked0 }
        defineWorkflow(LinkedState).when(ListingCreated, >>>(_message, state) => ({ linked: ${spread('state.linked', 0)} }))
      `
      expect(compileExample(__dirname, `${DECLARATIONS}${example}`)).toEqual([
        {
          text: expect.stringContaining(
            `'Fields that are not in the workflow state': "linked.${path.join('.')}.typo"; }`
          ),
          isAtMarker: true
        }
      ])
    })
  })
})
