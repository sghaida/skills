import {
  getLeadingCommentRanges,
  getTrailingCommentRanges,
  isExportAssignment,
  isExportDeclaration,
  isJSDocNodeKind,
  isToken,
  SyntaxKind,
  type Node,
  type SourceFile,
} from "typescript/ast";

/** Holds per-file source, export documentation, and comment marker counts. */
export interface FileHealth {
  source_lines: number;
  exported_declarations: number;
  documented_exports: number;
  todos: number;
  fixmes: number;
}

/** Counts each comment range once, even when adjacent tokens share trivia. */
function countTrivia(node: Node, source: SourceFile, counted: Set<number>, health: FileHealth): void {
  const start = node.getFullStart();
  const end = node.getStart(source);
  if (start >= end) return;
  const { text } = source;
  const ranges = [...(getLeadingCommentRanges(text, start) ?? []), ...(getTrailingCommentRanges(text, start) ?? [])];
  for (const range of ranges) countMarkers(text, range, end, counted, health);
}

/** Counts TODO and FIXME markers in one comment range. */
function countMarkers(
  text: string,
  range: { pos: number; end: number },
  end: number,
  counted: Set<number>,
  health: FileHealth,
): void {
  if (range.end > end || counted.has(range.pos)) return;
  counted.add(range.pos);
  for (const [marker] of text.slice(range.pos, range.end).matchAll(/\b(TODO|FIXME)\b/gi)) {
    if (marker.toUpperCase() === "TODO") health.todos++;
    else health.fixmes++;
  }
}

/** Counts documented exports and work markers without treating literal text as comments. */
export function measureFileHealth(source: SourceFile): FileHealth {
  const { text } = source;
  const health: FileHealth = {
    source_lines: text.length === 0 ? 0 : source.getLineAndCharacterOfPosition(text.length - 1).line + 1,
    exported_declarations: 0,
    documented_exports: 0,
    todos: 0,
    fixmes: 0,
  };
  for (const statement of source.statements) {
    if (isExportDeclaration(statement) || isExportAssignment(statement) ||
        statement.getModifiers()?.some(({ kind }) => kind === SyntaxKind.ExportKeyword)) {
      health.exported_declarations++;
      if (statement.jsDoc?.length) health.documented_exports++;
    }
  }
  if (!/\b(?:TODO|FIXME)\b/i.test(text)) return health;
  const counted = new Set<number>();
  /** Counts markers in token trivia once, even when adjacent tokens share comment ranges. */
  function visit(node: Node): void {
    if (isJSDocNodeKind(node.kind)) return;
    if (isToken(node)) {
      countTrivia(node, source, counted, health);
      return;
    }
    for (const child of node.getChildren(source)) visit(child);
  }
  visit(source);
  return health;
}
