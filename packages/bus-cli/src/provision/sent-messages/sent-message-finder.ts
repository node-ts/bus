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
 * Importing a module runs its statements, so those of the exported one, and of the modules it imports, are read too.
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
  /**
   * The modules that run because the exported one imports them, itself included
   */
  private readonly modules = new Set<TS.SourceFile>()
  /**
   * Where a bus is configured
   */
  private readonly busSites: TS.Node[] = []
  /**
   * Where each of the project's own functions is called
   */
  private readonly callSites = new Map<TS.Node, TS.Node[]>()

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
    this.runModule(sourceFile)
    this.follow(exported)
    do {
      for (
        let node = this.toRead.pop();
        node !== undefined;
        node = this.toRead.pop()
      ) {
        this.readNode(node)
      }
    } while (this.readVariablesOfBuses())
    // A handler doesn't say which bus it's for, so what it sends could be known to the other one
    if (this.hasSeveralBuses(this.names.resolveAlias(exported))) {
      return { undecided: 'several-buses' }
    }
    return {
      messages: [...this.sentAt]
        .map(([name, sentAt]) => ({ name, sentAt: [...sentAt].sort() }))
        .sort((a, b) => (a.name < b.name ? -1 : 1))
    }
  }

  /**
   * Has the statements of a module read, since importing it runs them, such as `bus.withHandler(handler)`, and those of
   * the modules it imports
   */
  private runModule(module: TS.SourceFile): void {
    const { ts } = this
    if (this.modules.has(module) || !this.isOwnSource(module)) {
      return
    }
    this.modules.add(module)
    for (const statement of module.statements) {
      if (
        ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement)
      ) {
        this.importedModuleOf(statement).forEach(imported =>
          this.runModule(imported)
        )
      } else if (
        !ts.isVariableStatement(statement) &&
        !ts.isExportAssignment(statement) &&
        !ts.isDeclarationStatement(statement)
      ) {
        this.toRead.push(statement)
      }
    }
  }

  /**
   * The module that an import or export runs, if it does: one of only types is left out of the compiled code
   */
  private importedModuleOf(
    statement: TS.ImportDeclaration | TS.ExportDeclaration
  ): TS.SourceFile[] {
    const { ts } = this
    const { moduleSpecifier } = statement
    const clause = ts.isImportDeclaration(statement)
      ? statement.importClause
      : statement
    if (!moduleSpecifier || clause?.isTypeOnly) {
      return []
    }
    const names =
      clause && ts.isImportClause(clause)
        ? [
            clause,
            ...(clause.namedBindings && ts.isNamedImports(clause.namedBindings)
              ? clause.namedBindings.elements
              : [])
          ].flatMap(({ name }) => name ?? [])
        : []
    const importsOnlyTypes =
      !!names.length &&
      names.every(name => {
        const symbol = this.checker.getSymbolAtLocation(name)
        return (
          symbol &&
          !(this.names.resolveAlias(symbol).flags & ts.SymbolFlags.Value)
        )
      })
    return importsOnlyTypes
      ? []
      : (
          this.checker.getSymbolAtLocation(moduleSpecifier)?.declarations ?? []
        ).filter(declaration => ts.isSourceFile(declaration))
  }

  /**
   * Has the variables read that a bus which was read is configured further through, such as
   * `const withHandlers = bus.withHandler(handler)`, since that changes the bus itself
   * @returns whether there were any
   */
  private readVariablesOfBuses(): boolean {
    const { ts } = this
    for (const { statements } of this.modules) {
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) {
          continue
        }
        for (const variable of statement.declarationList.declarations) {
          const start =
            variable.initializer && this.startOf(variable.initializer)
          if (
            start &&
            start !== variable.initializer &&
            ts.isIdentifier(start) &&
            !this.read.has(variable) &&
            this.isBusConfiguration(start) &&
            this.declarationOf(start).some(bus => this.read.has(bus))
          ) {
            this.toRead.push(variable)
          }
        }
      }
    }
    return !!this.toRead.length
  }

  /**
   * What a chain of calls and members starts with, such as `bus` of `bus.withHandler(a).withHandler(b)`
   */
  private startOf(expression: TS.Expression): TS.Expression {
    const { ts } = this
    return ts.isCallExpression(expression) ||
      ts.isPropertyAccessExpression(expression)
      ? this.startOf(expression.expression)
      : expression
  }

  private isBusConfiguration(expression: TS.Expression): boolean {
    const symbol = this.checker.getTypeAtLocation(expression).getSymbol()
    return (
      symbol?.getName() === 'BusConfiguration' &&
      !!symbol.declarations?.some(declaration =>
        this.isFrom(BUS_CORE, declaration)
      )
    )
  }

  private declarationOf(name: TS.Identifier): TS.Declaration[] {
    const symbol = this.checker.getSymbolAtLocation(name)
    return symbol ? (this.names.resolveAlias(symbol).declarations ?? []) : []
  }

  /**
   * Whether the code that was read configures more than one bus: in more than one place, or in a function that's called
   * from more than one, such as a helper that several buses share
   */
  private hasSeveralBuses(exported: TS.Symbol): boolean {
    const { ts } = this
    const exportedFunctions = (exported.declarations ?? []).map(declaration =>
      ts.isVariableDeclaration(declaration)
        ? declaration.initializer
        : declaration
    )
    const isRunAgain = (node: TS.Node, seen: TS.Node[] = []): boolean => {
      const within = ts.findAncestor(node.parent, ancestor =>
        ts.isFunctionLike(ancestor)
      )
      if (
        !within ||
        seen.includes(within) ||
        // Each call of the exported function configures the same bus
        exportedFunctions.includes(within as TS.Expression | TS.Declaration)
      ) {
        return false
      }
      const calls = this.callSites.get(within) ?? []
      // A callback has no calls of its own, and runs where it's written
      return (
        calls.length > 1 || isRunAgain(calls[0] ?? within, [...seen, within])
      )
    }
    return (
      this.busSites.length > 1 || this.busSites.some(site => isRunAgain(site))
    )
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
    if (declaration && this.isOwnSource(declaration)) {
      this.callSites.set(declaration, [
        ...(this.callSites.get(declaration) ?? []),
        call
      ])
    }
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
      this.busSites.push(call)
      return
    }
    if (
      type === 'BusModule' &&
      method.startsWith('forRoot') &&
      this.isFrom(BUS_NESTJS, declaration)
    ) {
      this.busSites.push(call)
      return
    }
    const [message] = call.arguments
    if (
      !message ||
      !SENDERS[type]?.includes(method) ||
      !this.isFrom(BUS_CORE, declaration) ||
      (ts.isPropertyAccessExpression(call.expression) &&
        this.isFromAnotherPackage(call.expression.expression))
    ) {
      return
    }
    for (const name of this.messageNamesOf(message)) {
      const sentAt = this.sentAt.get(name) ?? new Set()
      this.sentAt.set(name, sentAt.add(this.locationOf(call)))
    }
  }

  /**
   * Whether an expression is a bus that another package exports, which lists its own messages
   */
  private isFromAnotherPackage(
    expression: TS.Expression,
    seen: TS.Node[] = []
  ): boolean {
    const { ts } = this
    if (ts.isPropertyAccessExpression(expression)) {
      return this.isFromAnotherPackage(expression.expression, seen)
    }
    if (!ts.isIdentifier(expression)) {
      return false
    }
    return this.declarationOf(expression).some(declaration => {
      if (seen.includes(declaration)) {
        return false
      }
      if (!this.isOwnSource(declaration)) {
        return (
          ts.isVariableDeclaration(declaration) || ts.isSourceFile(declaration)
        )
      }
      let variable: TS.Node = declaration
      // `const { auditBus } = clients`
      while (ts.isBindingElement(variable)) {
        variable = variable.parent.parent
      }
      return (
        ts.isVariableDeclaration(variable) &&
        !!variable.initializer &&
        this.isFromAnotherPackage(variable.initializer, [...seen, declaration])
      )
    })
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
