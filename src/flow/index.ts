// RFC 0006 flow contract and compiler barrel: locator stability contract
// (Prerequisite 2), `{{...}}` template interpolation, `assert` evaluation over
// the shared predicate vocabulary, typed flow schema validation, YAML parser,
// recorder-trace bridge, and TS/MCP flow compilers.

export {
  classifySelectorStability,
  defaultMissPolicy,
  evaluateLocatorContract,
  evaluateLocatorMatch,
  normalizeFlowLocator,
  type FlowLocatorInput,
  type FlowLocatorSpec,
  type LocatorContractOptions,
  type LocatorContractReport,
  type LocatorContractSummary,
  type LocatorDiagnostic,
  type LocatorDiagnosticCode,
  type LocatorDurability,
  type LocatorMatchOutcome,
  type LocatorMissPolicy,
  type NormalizedFlowLocator,
} from "./stability.js";

export {
  FlowInterpolationError,
  MAX_TEMPLATE_PLACEHOLDERS,
  SECRET_ALIAS_RE,
  findSecretPlaceholders,
  isValidSecretAlias,
  matchesInputType,
  parseTemplateSegments,
  resolveFlowInputs,
  resolveTemplate,
  scanTemplate,
  secretInputNames,
  validateTemplate,
  type FlowInputScalar,
  type FlowInputSpec,
  type FlowInputType,
  type FlowInterpolationErrorCode,
  type InputResolutionError,
  type ResolveInputsResult,
  type ResolveTemplateOptions,
  type SecretPlaceholderScanResult,
  type TemplateIssue,
  type TemplateScanResult,
  type TemplateSegment,
  type ValidateTemplateOptions,
} from "./interpolation.js";

export {
  MAX_PREDICATE_DEPTH,
  evaluateFlowAssert,
  validateAssertExpect,
  type AssertValidationIssue,
  type EvaluateFlowAssertOptions,
  type FlowAssertExpect,
  type FlowAssertOutcome,
} from "./assert.js";

export {
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_STEP_RETRIES,
  FLOW_FAILURE_MODES,
  MAX_RETRY_DELAY_MS,
  MAX_STEP_RETRIES,
  flowUsesNonAbortFailureModes,
  isFlowFailureMode,
  resolveStepFailurePolicy,
  sleepWithAbort,
  type FailurePolicyIssue,
  type FlowFailureMode,
  type FlowStepFailurePolicyFields,
  type FlowStepPolicyInput,
  type ResolvedStepFailurePolicy,
} from "./failure-policy.js";

export {
  FLOW_ACTION_TYPES,
  FLOW_OUTPUT_TYPES,
  FLOW_READ_TYPES,
  MAX_FLOW_INPUTS,
  MAX_FLOW_LOCATORS,
  MAX_FLOW_OUTPUTS,
  MAX_FLOW_STEPS,
  validateFlow,
  type FlowActionStep,
  type FlowActionType,
  type FlowAnnotation,
  type FlowAssertStep,
  type FlowDocument,
  type FlowOutputSpec,
  type FlowOutputType,
  type FlowReadStep,
  type FlowReadType,
  type FlowStep,
  type FlowValidationIssue,
  type FlowValidationResult,
  type NormalizedFlowDocument,
} from "./schema.js";

export {
  flowFromRecordedTrace,
  type RecordedTraceBridgeOptions,
  type RecordedTraceBridgeResult,
} from "./recorder-bridge.js";

export {
  DEFAULT_FLOW_STALE_DAYS,
  assessFlowStaleness,
  describeInvalidRecordedAgainst,
  formatIsoDate,
  isValidRecordedAgainst,
  parseRecordedAgainst,
  type FlowStalenessAssessment,
  type FlowStalenessOptions,
  type FlowStalenessStatus,
} from "./staleness.js";

export {
  MAX_YAML_BYTES,
  MAX_YAML_DEPTH,
  MAX_YAML_NODES,
  YamlParseError,
  parseFlowDocument,
  parseFlowYaml,
} from "./yaml.js";

export {
  DENIED_IDENTIFIERS,
  FlowCompileError,
  deriveFlowCapabilities,
  type CompileCommonOptions,
  type FlowCompileErrorCode,
} from "./compile-shared.js";

export { compileFlowToTs, type CompileTsOptions, type CompileTsResult } from "./compile-ts.js";

export {
  buildMcpFlowDescriptor,
  compileFlowToMcp,
  type CompileMcpOptions,
  type CompileMcpResult,
  type McpFlowDescriptor,
  type McpFlowInputProperty,
  type McpFlowInputSchema,
  type McpFlowOutputBinding,
  type McpJsonSchemaType,
  type McpStepFailurePolicySummary,
} from "./compile-mcp.js";

export {
  compileFlow,
  type CompileFlowOptions,
  type CompileFlowResult,
  type CompileTarget,
} from "./compile.js";

export {
  FlowAssertionError,
  FlowRunError,
  planFlowRun,
  runFlow,
  type FlowDryRunPlan,
  type FlowDryRunStep,
  type FlowElementBag,
  type FlowLocatorTarget,
  type FlowPlanOptions,
  type FlowRunErrorCode,
  type FlowRunErrorDetails,
  type FlowRunOptions,
  type FlowRunResult,
  type FlowStepErrorRecord,
  type FlowStepExecutor,
} from "./runner.js";
