import type { CaptureArtifact, CaptureGeometry } from "./artifacts.ts";
import { z } from "zod";

const boundedString = z.string().min(1).max(512);
export const targetSchema = z.object({
  schemaVersion: z.literal(1),
  bundleId: boundedString,
  pid: z.number().int().positive(),
  processStart: boundedString,
  windowId: z.number().int().nonnegative(),
}).strict();
export const selectorSchema = z.object({
  role: boundedString,
  identifier: boundedString.optional(),
  title: boundedString.optional(),
}).strict().refine((value) => value.identifier !== undefined || value.title !== undefined, "An identifier or title is required");
const targeted = { target: targetSchema, observationId: boundedString };
const dimensions = z.number().finite().positive().max(32_768);
export const observeSchema = z.object({
  app: boundedString.optional(),
  target: targetSchema.optional(),
  capture: z.literal("window").optional(),
  maxNodes: z.number().int().min(1).max(500).default(200),
  maxDepth: z.number().int().min(1).max(20).default(8),
}).strict().refine((request) => !request.capture || request.target !== undefined, "Window capture requires an explicit target");
const pointSchema = z.object({ x: z.number().finite().nonnegative().max(32_768), y: z.number().finite().nonnegative().max(32_768) }).strict();
const pointerTarget = {
  ...targeted,
  coordinateSpace: z.literal("window-logical"),
  expectedBounds: z.object({ x: z.number().finite(), y: z.number().finite(), width: dimensions, height: dimensions }).strict(),
  point: pointSchema,
};
export const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), ...pointerTarget }).strict(),
  z.object({ type: z.literal("scroll"), ...pointerTarget, deltaX: z.number().int().min(-1000).max(1000), deltaY: z.number().int().min(-1000).max(1000) }).strict(),
  z.object({ type: z.literal("drag"), ...pointerTarget, to: pointSchema, durationMs: z.number().int().min(100).max(2000) }).strict(),
  z.object({ type: z.literal("launch"), bundleId: boundedString }).strict(),
  z.object({ type: z.literal("activate"), ...targeted }).strict(),
  z.object({ type: z.literal("moveWindow"), ...targeted, x: z.number().finite().min(-65_536).max(65_536), y: z.number().finite().min(-65_536).max(65_536) }).strict(),
  z.object({ type: z.literal("resizeWindow"), ...targeted, width: dimensions, height: dimensions }).strict(),
  z.object({ type: z.literal("press"), ...targeted, selector: selectorSchema }).strict(),
  z.object({ type: z.literal("focus"), ...targeted, selector: selectorSchema }).strict(),
  z.object({ type: z.literal("typeText"), ...targeted, selector: selectorSchema, text: z.string().min(1).max(4_096) }).strict(),
  z.object({ type: z.literal("key"), ...targeted, key: z.enum(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]), modifiers: z.array(z.enum(["Command", "Control", "Option", "Shift"])).max(4).refine((values) => new Set(values).size === values.length, "Duplicate modifiers").default([]) }).strict(),
  z.object({ type: z.literal("wait"), durationMs: z.number().int().min(1).max(5_000) }).strict(),
]);
export const actSchema = z.object({
  actions: z.array(actionSchema).min(1).max(20),
  after: observeSchema.optional(),
}).strict().refine((request) => request.actions.reduce((sum, action) => sum + (action.type === "wait" ? action.durationMs : 0), 0) <= 10_000, "Total waits exceed ten seconds");

export type Target = z.infer<typeof targetSchema>;
export type ObserveRequest = z.infer<typeof observeSchema>;
export type DesktopAction = z.infer<typeof actionSchema>;
export type ActRequest = z.infer<typeof actSchema>;
export type ErrorCode = "validation" | "disabled" | "capability" | "permission" | "target" | "busy" | "execution";
export const EXIT_CODES: Record<ErrorCode, number> = { validation: 2, disabled: 3, capability: 3, permission: 3, target: 4, busy: 5, execution: 6 };
export class DesktopError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); }
}
export interface Bounds { x: number; y: number; width: number; height: number }
export interface Observation {
  observationId: string;
  windows: Array<{ target: Target; title?: string; bounds?: Bounds; onScreen?: boolean }>;
  displays?: Array<{ id: number; logicalBounds: Bounds; pixelWidth: number; pixelHeight: number; coordinateSpace: "desktop-logical-top-left" }>;
  foreground?: { pid: number; bundleId: string };
  elements?: Array<{ role?: string; identifier?: string; title?: string; bounds?: Bounds; enabled?: boolean; focused?: boolean; actions?: string[] }>;
  capture?: CaptureGeometry;
  captureError?: boolean;
  artifact?: CaptureArtifact;
  truncated: boolean;
  unavailable: string[];
}
export interface ActionResult {
  status: "succeeded" | "failed" | "unknown";
  code?: ErrorCode;
}
export interface DoctorResult {
  platform: string;
  backend: string | null;
  permissions: { accessibility: "granted" | "denied" | "unknown"; screenRecording: "granted" | "denied" | "unknown" };
  capabilities: string[];
  limitations: string[];
}
