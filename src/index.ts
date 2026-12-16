/** Still compiler library API. (The Durable Object adapter lives in runtime/do.ts.) */

export { tokenize, LexError, type Token, type TokenType } from "./lexer.js";
export { parse, Parser, ParseError } from "./parser.js";
export { analyze, formatDiagnostics, hasErrors, type Diagnostic } from "./checker.js";
export {
  compile,
  costReportFor,
  formatCostReport,
  toActorConfig,
  bindingName,
  type CompileOptions,
  type CompiledProgram,
  type CostReport,
  type ActorCost,
} from "./compiler.js";
export {
  Engine,
  SerialChain,
  MemoryStore,
  WriteBatcher,
  Slicer,
  BudgetExceeded,
  type Store,
  type Notification,
  type HandleResult,
} from "./runtime/engine.js";
export { parseDueText } from "./runtime/parseDue.js";
export { createSliceImpl, type SliceImpl, type SliceImplFactory, type SliceCtx } from "./runtime/slice.js";
export { StillBindings } from "./runtime/bindings.js";
export { collectStreamText, linesFromStream } from "./runtime/stream.js";
export { phiAccrual, phiThresholdMs, phiThresholds, meanStd, normalCdf, normInv } from "./runtime/phi.js";
export { chunkItems, runSliceChunks, type StepDo } from "./runtime/workflowSlice.js";
export { BlobKvStore, type KvLike } from "./runtime/blobstore.js";
export { areaStatus, AreaTracker, type AreaMember, type AreaStatus } from "./runtime/area.js";
export { aiParseDue, estimateNeuronsDefault, type AiParseDeps } from "./runtime/ai.js";
export { isAuthorized, contentLengthOk, timingSafeEqual, extractBearerToken, MAX_EVENT_BYTES } from "./runtime/security.js";
export type {
  Program,
  ActorDecl,
  Budget,
  StateDecl,
  StateType,
  OnDecl,
  Action,
  Expr,
  ExpectDecl,
  IntervalExpect,
  DeadlineExpect,
  ActorConfig,
  RuntimeAction,
  RuntimeExpectation,
} from "./ast.js";
