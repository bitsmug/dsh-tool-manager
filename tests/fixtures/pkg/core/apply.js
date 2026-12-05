// Second hop of the graph fixture: apply() delegates registration.
import { registerTools } from "./tools.js";

export function apply(ctx) {
  registerTools(ctx);
}
