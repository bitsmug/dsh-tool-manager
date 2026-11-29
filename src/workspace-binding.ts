import { realpath } from "node:fs/promises";
import type { AgentLike, ContextLike } from "./dsh.js";
import type { WorkspacePolicyProvider } from "./runtime.js";
import type { PresetToolPolicy } from "./types.js";
import { WorkspacePolicyStore } from "./workspace-policy.js";

interface WorkspaceLike { path: string; sessionIds: readonly string[] }
interface WorkspaceRegistryLike { list(): WorkspaceLike[] }
interface SessionQueryLike {
  traceSession(id: string): Promise<{ ancestors: readonly { header: { id: string } }[]; complete: boolean }>;
}

/** Bind each Agent to its actual registered workspace, not the UI selection. */
export class WorkspacePolicyBinding implements WorkspacePolicyProvider {
  private readonly bindings = new Map<AgentLike, string>();
  private readonly versions = new WeakMap<AgentLike, number>();
  private readonly lineage = new Map<string, readonly string[]>();
  private disposed = false;
  constructor(
    private readonly ctx: ContextLike,
    private readonly store: WorkspacePolicyStore,
    private readonly warn: (message: string) => void,
  ) {}

  workspaceOf(agent: AgentLike): string | undefined { return this.bindings.get(agent); }

  policy(agent: AgentLike, presetId: string | undefined, base: PresetToolPolicy): PresetToolPolicy {
    return this.store.policyFor(this.bindings.get(agent), presetId, base);
  }

  async prepare(agent: AgentLike): Promise<boolean> {
    if (this.disposed) return false;
    const version = this.versions.get(agent) ?? 0;
    const registry = this.ctx.get<WorkspaceRegistryLike>("workspaceRegistry");
    if (!registry || typeof registry.list !== "function") return false;
    const header = agent.session?.header;
    const id = header?.id ?? agent.id;
    if (!id) return false;
    const owner = (sessionId: string) => registry.list().find((item) => item.sessionIds.includes(sessionId));
    let root: string | undefined;
    try {
      let workspace = owner(id);
      if (!workspace && header?.origin === "subagent") {
        let ancestors = this.lineage.get(id);
        if (!ancestors) {
          const query = this.ctx.get<SessionQueryLike>("sessionQuery");
          if (!query) return false;
          const trace = await query.traceSession(id);
          if (this.disposed || (this.versions.get(agent) ?? 0) !== version) return false;
          ancestors = trace.ancestors.map((item) => item.header.id);
          if (trace.complete) this.lineage.set(id, ancestors);
          else if (!ancestors.some((ancestor) => owner(ancestor))) return false;
        }
        workspace = ancestors.map(owner).find(Boolean);
        // Inherited membership is useful only when this Session actually uses
        // the same directory; never use an ancestor's workspace as a fence.
        if (workspace && (!header.cwd || await realpath(header.cwd) !== workspace.path)) workspace = undefined;
      }
      if (workspace && typeof workspace.path === "string") root = workspace.path;
    } catch (error) {
      this.warn(`tool-manager: workspace lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (this.disposed || (this.versions.get(agent) ?? 0) !== version) return false;
    const previous = this.bindings.get(agent);
    if (root !== previous) {
      if (root) this.bindings.set(agent, root); else this.bindings.delete(agent);
      if (previous && ![...this.bindings.values()].includes(previous)) this.store.release(previous);
    }
    if (root) await this.store.prepare(root);
    return !this.disposed && (this.versions.get(agent) ?? 0) === version && previous !== root;
  }

  release(agent: AgentLike): void {
    this.versions.set(agent, (this.versions.get(agent) ?? 0) + 1);
    const root = this.bindings.get(agent);
    this.bindings.delete(agent);
    if (root && ![...this.bindings.values()].includes(root)) this.store.release(root);
    if (agent.id) this.lineage.delete(agent.id);
  }

  dispose(): void {
    this.disposed = true;
    this.bindings.clear();
    this.lineage.clear();
    this.store.dispose();
  }
}
