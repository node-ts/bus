import type * as TS from 'typescript'

const MAX_NAME_DEPTH = 10

/**
 * Whether a class is abstract, so a message is never one of it, but of a class that extends it
 */
export const isAbstract = (
  ts: typeof TS,
  declaration: TS.ClassLikeDeclaration
): boolean =>
  (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Abstract) !== 0

/**
 * Works out the `$name` of messages from their source, without running it
 */
export class MessageNameReader {
  constructor(
    private readonly ts: typeof TS,
    private readonly checker: TS.TypeChecker
  ) {}

  /**
   * Works out the value of a `$name` or `NAME` property
   * @returns the name, `not-set` if the property is only declared, or `undefined` if it can't be worked out
   */
  resolveName(nameProperty: TS.Symbol): string | 'not-set' | undefined {
    const { ts } = this
    const type = this.checker.getTypeOfSymbol(nameProperty)
    if (type.isStringLiteral()) {
      return type.value
    }
    for (const declaration of nameProperty.declarations ?? []) {
      if (
        (ts.isPropertyDeclaration(declaration) ||
          ts.isPropertyAssignment(declaration) ||
          ts.isVariableDeclaration(declaration)) &&
        declaration.initializer
      ) {
        return this.evaluateString(declaration.initializer, 0)
      }
    }
    return 'not-set'
  }

  /**
   * Follows an import or re-export to what it's of
   */
  resolveAlias(symbol: TS.Symbol): TS.Symbol {
    return symbol.flags & this.ts.SymbolFlags.Alias
      ? this.checker.getAliasedSymbol(symbol)
      : symbol
  }

  private evaluateString(
    expression: TS.Expression,
    depth: number
  ): string | undefined {
    const { ts } = this
    if (depth > MAX_NAME_DEPTH) {
      return undefined
    }
    if (ts.isStringLiteralLike(expression)) {
      return expression.text
    }
    if (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    ) {
      return this.evaluateString(expression.expression, depth + 1)
    }
    const type = this.checker.getTypeAtLocation(expression)
    if (type.isStringLiteral()) {
      return type.value
    }
    if (
      ts.isIdentifier(expression) ||
      ts.isPropertyAccessExpression(expression)
    ) {
      const symbol = this.checker.getSymbolAtLocation(expression)
      const declaration = symbol && this.resolveAlias(symbol).valueDeclaration
      if (
        declaration &&
        (ts.isPropertyDeclaration(declaration) ||
          ts.isVariableDeclaration(declaration)) &&
        declaration.initializer
      ) {
        return this.evaluateString(declaration.initializer, depth + 1)
      }
    }
    return undefined
  }
}
