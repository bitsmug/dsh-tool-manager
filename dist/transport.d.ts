import type { ToolRuntimeLike } from "./dsh.js";
/** What one preset's tools cost the model, priced in the text the model reads. */
export interface TokenModel {
    /** The text this model counts is the rendered PTC SDK, not JSON schemas. */
    transport: "ptc";
    /** Resident tokens for the whole visible roster, transport call included. */
    totalTokens: number;
    /**
     * Tokens one tool adds to a request while the rest of the roster stays
     * resident: its own member block in the rendered SDK text. Measured against
     * the leave-one-out figure it agrees to within two tokens per tool, and the
     * difference between the two sums lands in the caller's constant.
     */
    marginal(name: string): number | undefined;
}
/**
 * Price a preset's tools the way its transport puts them in front of the model.
 *
 * @param runtime - the Host tools service.
 * @param scope - a preset scope key from `acquireScope`.
 * @returns the PTC text model, or `undefined` for a native (JSON tool-calling)
 * preset or a Host that exposes neither definitions nor an SDK renderer.
 */
export declare function measurePresetTokens(runtime: ToolRuntimeLike, scope: unknown): TokenModel | undefined;
//# sourceMappingURL=transport.d.ts.map