// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC = dirname(fileURLToPath(import.meta.url))
const ENTRY = join(SRC, "index.ts")

/**
 * `client.data`, `client.feed` and the others are reached through the client,
 * so an app has no use for the names of their classes.
 */
const NAMESPACES = "client/"

/** The declarations of `src/index.ts` and what it imports, emitted in memory. */
function declarations(): ts.Program {
  const configPath = join(SRC, "../tsconfig.json")
  const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config,
    ts.sys,
    dirname(configPath),
  )
  const emitted = new Map<string, string>()
  ts.createProgram([ENTRY], {
    ...options,
    outDir: SRC,
    declarationMap: false,
    emitDeclarationOnly: true,
  }).emit(undefined, (path, text) => emitted.set(path, text))

  const host = ts.createCompilerHost(options)
  const { fileExists, readFile, getSourceFile } = host
  host.fileExists = (path) =>
    emitted.has(path) || (!path.startsWith(SRC) && fileExists(path))
  host.readFile = (path) => emitted.get(path) ?? readFile(path)
  host.getSourceFile = (path, languageVersion) => {
    const text = emitted.get(path)
    return text === undefined
      ? getSourceFile(path, languageVersion)
      : ts.createSourceFile(path, text, languageVersion, true)
  }
  return ts.createProgram([ENTRY.replace(/\.ts$/, ".d.ts")], options, host)
}

function referencedName(node: ts.Node): ts.Node | undefined {
  if (ts.isTypeReferenceNode(node)) return node.typeName
  if (ts.isExpressionWithTypeArguments(node)) return node.expression
  if (ts.isImportTypeNode(node)) return node.qualifier
  return undefined
}

/** The lib's own types an exported declaration names, `index.ts` does not. */
function unexportedTypes(program: ts.Program): string[] {
  const checker = program.getTypeChecker()
  const resolve = (symbol: ts.Symbol): ts.Symbol =>
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol
  const ownFile = (symbol: ts.Symbol): string | undefined => {
    const path = symbol.declarations?.[0]?.getSourceFile().fileName
    return path?.startsWith(SRC) ? relative(SRC, path) : undefined
  }

  const [entry] = program
    .getRootFileNames()
    .map((path) => program.getSourceFile(path))
  const entrySymbol = entry && checker.getSymbolAtLocation(entry)
  if (!entrySymbol) throw new Error("src/index.ts has no declarations")
  const exported = new Set(checker.getExportsOfModule(entrySymbol).map(resolve))

  const missing = new Set<string>()
  // A Set visits what is added to it while it is being iterated.
  const reachable = new Set(exported)
  for (const symbol of reachable) {
    const visit = (node: ts.Node): void => {
      const name = referencedName(node)
      const found = name && checker.getSymbolAtLocation(name)
      const type = found && resolve(found)
      const file = type && ownFile(type)
      if (type && file && !(type.flags & ts.SymbolFlags.TypeParameter)) {
        reachable.add(type)
        if (!exported.has(type) && !file.startsWith(NAMESPACES)) {
          missing.add(type.name)
        }
      }
      ts.forEachChild(node, visit)
    }
    if (ownFile(symbol)) symbol.declarations?.forEach(visit)
  }
  return [...missing].sort()
}

describe("@snaha/swarm-id", () => {
  it("exports every type its API names", () => {
    expect(unexportedTypes(declarations())).toEqual([])
  })
})
