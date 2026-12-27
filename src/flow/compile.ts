// RFC 0006 Slice 2: unified flow compiler dispatcher (`"ts" | "mcp"`).

import type { Capability } from "../util/capabilities.js";
import type { FlowDocument, NormalizedFlowDocument } from "./schema.js";
import type { FlowStalenessAssessment } from "./staleness.js";
import type { LocatorContractReport } from "./stability.js";
import { FlowCompileError, type CompileCommonOptions } from "./compile-shared.js";
import { compileFlowToTs } from "./compile-ts.js";
import { compileFlowToMcp, type McpFlowDescriptor } from "./compile-mcp.js";

export type CompileTarget = "ts" | "mcp";

export interface CompileFlowOptions extends CompileCommonOptions {
  target: CompileTarget;
  /** Optional custom runner function name. */
  functionName?: string;
  /** Optional custom MCP tool name (used when `target === "mcp"`). */
  toolName?: string;
}

export interface CompileFlowResult {
  target: CompileTarget;
  code: string;
  suggestedFilename: string;
  warnings: string[];
  descriptor?: McpFlowDescriptor;
  derivedCapabilities: Capability[];
  stability: LocatorContractReport;
  staleness: FlowStalenessAssessment;
}

/** Compile a validated FlowDocument to the requested target (`"ts"` or `"mcp"`). */
export function compileFlow(
  doc: FlowDocument | NormalizedFlowDocument,
  options: CompileFlowOptions,
): CompileFlowResult {
  if (options.target === "ts") {
    const res = compileFlowToTs(doc, {
      ...(options.strictStability !== undefined
        ? { strictStability: options.strictStability }
        : {}),
      ...(options.allowLowStability !== undefined
        ? { allowLowStability: options.allowLowStability }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxAgeDays !== undefined ? { maxAgeDays: options.maxAgeDays } : {}),
      ...(options.functionName !== undefined ? { functionName: options.functionName } : {}),
    });
    return {
      target: "ts",
      code: res.code,
      suggestedFilename: res.suggestedFilename,
      warnings: res.warnings,
      derivedCapabilities: res.derivedCapabilities,
      stability: res.stability,
      staleness: res.staleness,
    };
  }
  if (options.target === "mcp") {
    const res = compileFlowToMcp(doc, {
      ...(options.strictStability !== undefined
        ? { strictStability: options.strictStability }
        : {}),
      ...(options.allowLowStability !== undefined
        ? { allowLowStability: options.allowLowStability }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxAgeDays !== undefined ? { maxAgeDays: options.maxAgeDays } : {}),
      ...(options.functionName !== undefined ? { functionName: options.functionName } : {}),
      ...(options.toolName !== undefined ? { toolName: options.toolName } : {}),
    });
    return {
      target: "mcp",
      code: res.code,
      suggestedFilename: res.suggestedFilename,
      warnings: res.warnings,
      descriptor: res.descriptor,
      derivedCapabilities: res.derivedCapabilities,
      stability: res.stability,
      staleness: res.staleness,
    };
  }
  throw new FlowCompileError(
    "unsupported-target",
    `unsupported compile target "${String(options.target)}" (expected "ts" or "mcp")`,
  );
}
