import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type * as TS from 'typescript'
import { isAbstract, MessageNameReader } from '../../type-script'

/**
 * A message that a bus' code sends or publishes
 */
export interface SentMessage {
  /**
   * The message's `$name`
   */
  name: string

  /**
   * Where it's sent, each as `<file>:<line>`
   */
  sentAt: string[]
}

/**
 * What the code of a bus sends, or why that can't be told
 */
export type SentMessages =
  | { messages: SentMessage[] }
  | { undecided: 'export-not-found' | 'several-buses' }

const BUS_CORE = '@node-ts/bus-core'
const BUS_NESTJS = '@node-ts/bus-nestjs'

/**
 * The methods that send a message to its topic, by the type that declares them. `reply()` isn't one, since a reply goes
 * straight to a queue.
 */
const SENDERS: { [type: string]: string[] | undefined } = {
  BusSender: ['send', 'publish'],
  BusInstance: ['send', 'publish']
}

/**
 * Finds the messages that the code of an exported bus configuration sends, with the type checker.
 *
 * It starts at the export and follows every name to what it's declared as, through the project's own files. So it reads
 * the handlers and workflows the bus is given, and what they use, but not tests, unused code or the code of another
 * service. A message is only found when its type says exactly which one it is, so that what's found is really sent:
 * a parameter that could be one of several messages is passed over.
 *
 * Several services can share a class, and each use some of it. So a method is only read once something is found to call it,
 * or if something outside the project does, such as the bus or a framework.
 */
export class SentMessageFinder {
  private readonly checker: TS.TypeChecker
  private readonly names: MessageNameReader
  private readonly read = new Set<TS.Node>()
  private readonly toRead: TS.Node[] = []
  private readonly sentAt = new Map<string, Set<string>>()
  private readonly packageNames = new Map<string, string | undefined>()
  /**
   * The methods of the classes read so far that nothing is known to call, by name
   */
  private readonly uncalled = new Map<string, TS.Node[]>()
  /**
   * The names of the members of the project's own interfaces and abstract classes that are used
   */
  private readonly usedSignatures = new Set<string>()
  private busCount = 0

  /**
   * @param cwd the directory that paths are shown relative to
   */
  constructor(
    private readonly ts: typeof TS,
    private readonly program: TS.Program,
    private readonly cwd: string
  ) {
    this.checker = program.getTypeChecker()
    this.names = new MessageNameReader(ts, this.checker)
  }

  /**
   * @param fileName the module that exports the bus configuration
   * @param exportName the name it's exported under, such as `default`
   */
  find(fileName: string, exportName: string): SentMessages {
    const sourceFile = this.program.getSourceFile(fileName)
    const module = sourceFile && this.checker.getSymbolAtLocation(sourceFile)
    const exported =
      module &&
      this.checker
        .getExportsOfModule(module)
        .find(symbol => symbol.getName() === exportName)
    if (!exported) {
      return { undecided: 'export-not-found' }
    }
    this.follow(exported)
    for (
      let node = this.toRead.pop();
      node !== undefined;
      node = this.toRead.pop()
    ) {
      this.readNode(node)
    }
    // A handler doesn't say which bus it's for, so what it sends could be known to the other one
    if (this.busCount > 1) {
      return { undecided: 'several-buses' }
    }
    return {
      messages: [...this.sentAt]
        .map(([name, sentAt]) => ({ name, sentAt: [...sentAt].sort() }))
        .sort((a, b) => (a.name < b.name ? -1 : 1))
    }
  }

  private readNode(node: TS.Node): void {
    const { ts } = this
    if (this.read.has(node)) {
      return
    }
    this.read.add(node)
    if (ts.isHeritageClause(node)) {
      if (node.token === ts.SyntaxKind.ExtendsKeyword) {
        node.types.forEach(({ expression }) => this.readNode(expression))
      }
      return
    }
    if (ts.isTypeNode(node)) {
      return
    }
    if (ts.isCallExpression(node)) {
      this.readCall(node)
    }
    if (ts.isClassLike(node)) {
      node.modifiers?.forEach(modifier => this.readNode(modifier))
      node.heritageClauses?.forEach(clause => this.readNode(clause))
      node.members.forEach(member => this.readMember(node, member))
      return
    }
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      this.followName(node)
      return
    }
    ts.forEachChild(node, child => this.readNode(child))
  }

  /**
   * Reads a member of a class, or keeps it for when something is found to call it
   */
  private readMember(owner: TS.ClassLikeDeclaration, member: TS.Node): void {
    const { ts } = this
    const isFunction =
      ts.isMethodDeclaration(member) ||
      ts.isAccessor(member) ||
      (ts.isPropertyDeclaration(member) &&
        !!member.initializer &&
        ts.isFunctionLike(member.initializer))
    if (!isFunction) {
      this.readNode(member)
      return
    }
    const name = member.name.getText()
    if (
      ts.getDecorators(member)?.length ||
      this.usedSignatures.has(name) ||
      this.isCalledFromOutside(owner, name)
    ) {
      this.readNode(member)
      return
    }
    this.uncalled.set(name, [...(this.uncalled.get(name) ?? []), member])
  }

  /**
   * Whether the bus or a framework calls a method: it's a handler's, a class workflow's, whose methods are named in text, or
   * one of a type from another package that the class implements or extends
   */
  private isCalledFromOutside(
    owner: TS.ClassLikeDeclaration,
    name: string
  ): boolean {
    if (name === 'handle') {
      return true
    }
    return (owner.heritageClauses ?? [])
      .flatMap(({ types }) => [...types])
      .map(type => this.checker.getTypeAtLocation(type))
      .some(type =>
        [name, 'configureWorkflow'].some(member =>
          this.checker
            .getPropertyOfType(type, member)
            ?.declarations?.some(declaration => !this.isOwnSource(declaration))
        )
      )
  }

  private followName(name: TS.Identifier | TS.PrivateIdentifier): void {
    const { ts } = this
    const { parent } = name
    const symbol =
      ts.isShorthandPropertyAssignment(parent) && parent.name === name
        ? this.checker.getShorthandAssignmentValueSymbol(parent)
        : this.checker.getSymbolAtLocation(name)
    if (!symbol) {
      return
    }
    // `handlers.reserveRoom` only uses the one, whether handlers is an object or all of a module
    const isMemberAccess =
      ts.isPropertyAccessExpression(parent) && parent.expression === name
    this.follow(symbol, !isMemberAccess)
  }

  /**
   * Whether a declaration is in the project's own source, rather than compiled or in an installed package
   */
  private isOwnSource(declaration: TS.Node): boolean {
    const { isDeclarationFile, fileName } = declaration.getSourceFile()
    return !isDeclarationFile && !fileName.includes('/node_modules/')
  }

  /**
   * Has what a name is declared as read, if that's in the project's own source
   * @param usesAll whether every member of the module or object it names is used
   */
  private follow(named: TS.Symbol, usesAll = true): void {
    const { ts } = this
    const symbol = this.names.resolveAlias(named)
    for (const declaration of symbol.declarations ?? []) {
      if (!this.isOwnSource(declaration)) {
        continue
      }
      if (ts.isSourceFile(declaration)) {
        if (usesAll && !this.read.has(declaration)) {
          this.read.add(declaration)
          this.checker
            .getExportsOfModule(symbol)
            .forEach(exported => this.follow(exported))
        }
        continue
      }
      if (
        ts.isInterfaceDeclaration(declaration) ||
        ts.isTypeAliasDeclaration(declaration)
      ) {
        continue
      }
      if (
        ts.isMethodSignature(declaration) ||
        ts.isPropertySignature(declaration) ||
        (ts.isMethodDeclaration(declaration) && !declaration.body)
      ) {
        // Any class read that has it could be the one that's called
        const name = declaration.name.getText()
        this.usedSignatures.add(name)
        this.toRead.push(...(this.uncalled.get(name) ?? []))
        this.uncalled.delete(name)
        continue
      }
      if (
        !usesAll &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        ts.isObjectLiteralExpression(declaration.initializer)
      ) {
        continue
      }
      let toRead: TS.Node = declaration
      // `const { reserveRoom } = createHandlers()`
      while (ts.isBindingElement(toRead)) {
        toRead = toRead.parent.parent
      }
      if (!this.read.has(toRead)) {
        this.toRead.push(toRead)
      }
    }
  }

  private readCall(call: TS.CallExpression): void {
    const { ts } = this
    const declaration = this.checker.getResolvedSignature(call)?.declaration
    if (
      !declaration ||
      !(
        ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration)
      )
    ) {
      return
    }
    const { parent } = declaration
    if (!ts.isClassDeclaration(parent) && !ts.isInterfaceDeclaration(parent)) {
      return
    }
    const type = parent.name?.text ?? ''
    const method = declaration.name.getText()
    if (
      type === 'Bus' &&
      method === 'configure' &&
      this.isFrom(BUS_CORE, declaration)
    ) {
      this.busCount++
      return
    }
    if (
      type === 'BusModule' &&
      method.startsWith('forRoot') &&
      this.isFrom(BUS_NESTJS, declaration)
    ) {
      this.busCount++
      return
    }
    const [message] = call.arguments
    if (
      !message ||
      !SENDERS[type]?.includes(method) ||
      !this.isFrom(BUS_CORE, declaration)
    ) {
      return
    }
    for (const name of this.messageNamesOf(message)) {
      const sentAt = this.sentAt.get(name) ?? new Set()
      this.sentAt.set(name, sentAt.add(this.locationOf(call)))
    }
  }

  /**
   * The `$name` of each message that an expression certainly can be
   */
  private messageNamesOf(expression: TS.Expression): string[] {
    const { ts } = this
    if (
      ts.isParenthesizedExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    ) {
      return this.messageNamesOf(expression.expression)
    }
    if (ts.isConditionalExpression(expression)) {
      return [expression.whenTrue, expression.whenFalse].flatMap(branch =>
        this.messageNamesOf(branch)
      )
    }
    if (ts.isIdentifier(expression)) {
      const declaration =
        this.checker.getSymbolAtLocation(expression)?.valueDeclaration
      // `const event = isFull ? new RoomFull() : new RoomReserved()`
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        !declaration.type &&
        declaration.initializer &&
        ts.isConditionalExpression(declaration.initializer) &&
        ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const
      ) {
        return this.messageNamesOf(declaration.initializer)
      }
    }
    const name = this.messageNameOf(this.checker.getTypeAtLocation(expression))
    return name === undefined ? [] : [name]
  }

  /**
   * The `$name` of a message type, unless it could be one of several, such as a union, a type parameter or `Message`
   */
  private messageNameOf(type: TS.Type): string | undefined {
    const { ts } = this
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) {
      return undefined
    }
    const isOfAbstractClass = type
      .getSymbol()
      ?.declarations?.some(
        declaration =>
          ts.isClassLike(declaration) && isAbstract(ts, declaration)
      )
    const nameProperty = this.checker.getPropertyOfType(type, '$name')
    if (isOfAbstractClass || !nameProperty) {
      return undefined
    }
    const name = this.names.resolveName(nameProperty)
    return name === 'not-set' ? undefined : name
  }

  private locationOf(node: TS.Node): string {
    const sourceFile = node.getSourceFile()
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart())
    const path = relative(this.cwd, sourceFile.fileName).split('\\').join('/')
    return `${path}:${line + 1}`
  }

  /**
   * Whether a declaration is in a package, wherever that is installed
   */
  private isFrom(packageName: string, declaration: TS.Node): boolean {
    return (
      this.packageNameOf(dirname(declaration.getSourceFile().fileName)) ===
      packageName
    )
  }

  /**
   * The name in the nearest package.json that has one, since a folder of a package can have a package.json of its own
   */
  private packageNameOf(directory: string): string | undefined {
    if (this.packageNames.has(directory)) {
      return this.packageNames.get(directory)
    }
    const manifest = join(directory, 'package.json')
    const own = existsSync(manifest)
      ? (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name
      : undefined
    const parent = dirname(directory)
    const name =
      own ?? (parent === directory ? undefined : this.packageNameOf(parent))
    this.packageNames.set(directory, name)
    return name
  }
}
